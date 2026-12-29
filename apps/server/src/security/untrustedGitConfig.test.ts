// oxlint-disable effecttsgo/node-builtin-import -- the fixtures need junctions and real files outside any service.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { it } from "../testUtils/overlappingIt.ts";
import { auditUntrustedRepo, validateManagedWorktree } from "./untrustedGitConfig.ts";
import { UntrustedRepoPath } from "./untrustedPath.ts";

const write = (path: string, content: string | Uint8Array) =>
  Effect.promise(async () => {
    await NodeFSP.mkdir(NodePath.dirname(path), { recursive: true });
    await NodeFSP.writeFile(path, content);
  });

const makeFixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "untrusted-git-" }));
  const { PATH: rawPath = "" } = yield* HostProcess.Environment;
  const repo = NodePath.join(root, "repo");
  const git = NodePath.join(repo, ".git");
  yield* write(NodePath.join(git, "config"), "");
  const audit = (rawRepoPath = repo) =>
    auditUntrustedRepo({ rawRepoPath, rawPath, isolationDir: NodePath.join(root, "isolation") });
  const refusal = (rawRepoPath?: string) => Effect.flip(audit(rawRepoPath));
  /** Refusal after replacing `.git/config`. */
  const refusalOf = (config: string | Uint8Array) =>
    write(NodePath.join(git, "config"), config).pipe(Effect.andThen(refusal()));
  return { root, repo, git, audit, refusal, refusalOf };
});

/** The value Git ends up with for each overridden key: the last pair wins. */
const effectiveConfig = (env: Record<string, string>) =>
  Object.fromEntries(
    Array.from({ length: Number(env.GIT_CONFIG_COUNT) }, (_, index) => [
      env[`GIT_CONFIG_KEY_${index}`],
      env[`GIT_CONFIG_VALUE_${index}`],
    ]),
  );

/** Runs Git with only the given environment and returns its exit code. */
const runGit = Effect.fnUntraced(function* (
  { gitExecutable, path }: { readonly gitExecutable: string; readonly path: string },
  cwd: string,
  args: ReadonlyArray<string>,
  env: Record<string, string>,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const { SystemRoot = "" } = yield* HostProcess.Environment;
  const options = { cwd, env: { PATH: path, SystemRoot, ...env }, extendEnv: false };
  return yield* spawner.exitCode(ChildProcess.make(gitExecutable, args, options));
});

type Spawner = ChildProcessSpawner.ChildProcessSpawner["Service"];

/** Wraps the real spawner for every Git command `effect` runs. */
const interceptGit =
  (
    intercept: (
      command: ChildProcess.StandardCommand,
      spawner: Spawner,
    ) => ReturnType<Spawner["spawn"]>,
  ) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      return yield* effect.pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.ChildProcessSpawner.of({
            ...spawner,
            spawn: (command) =>
              command._tag === "StandardCommand"
                ? intercept(command, spawner)
                : spawner.spawn(command),
          }),
        ),
      );
    });

/** Runs `actions[n]` once the nth config file has been read, just before Git lists it. */
const duringListings = (...actions: ReadonlyArray<Effect.Effect<void>>) => {
  let listed = 0;
  return interceptGit((command, spawner) =>
    (command.args.includes("--list") ? (actions[listed++] ?? Effect.void) : Effect.void).pipe(
      Effect.andThen(spawner.spawn(command)),
    ),
  );
};

const EXECUTABLE = {
  diff: ["external"],
  core: ["pager", "editor", "sshCommand", "askPass", "alternateRefsCommand", "gitProxy"],
  sequence: ["editor"],
  gpg: ["program"],
  'gpg "ssh"': ["program", "defaultKeyCommand"],
  'gpg "x509"': ["program"],
  'diff "a.b"': ["command", "textconv"],
  'merge "x"': ["driver"],
  'remote "x"': ["uploadpack", "receivepack"],
};

describe("untrustedGitConfig", () => {
  it.effect("creates nothing through a linked isolation folder", () =>
    Effect.gen(function* () {
      const { root, refusal } = yield* makeFixture;
      const elsewhere = NodePath.join(root, "elsewhere");
      yield* Effect.promise(async () => {
        await NodeFSP.mkdir(elsewhere);
        await NodeFSP.symlink(elsewhere, NodePath.join(root, "isolation"), "junction");
      });
      expect((yield* refusal()).reason).toBe("reparse-point");
      expect(yield* Effect.promise(() => NodeFSP.readdir(elsewhere))).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("accepts only worktrees of the audited repository", () =>
    Effect.gen(function* () {
      const { root, repo, audit } = yield* makeFixture;
      const git = yield* audit();
      const { SystemRoot = "" } = yield* HostProcess.Environment;
      const identity = ["-c", "user.name=a", "-c", "user.email=a@example.test"];
      const run = (cwd: string, ...args: ReadonlyArray<string>) =>
        runGit(git, cwd, [...identity, ...args], { SystemRoot }).pipe(
          Effect.tap((code) => Effect.sync(() => expect(code, args.join(" ")).toBe(0))),
        );
      const worktrees = NodePath.join(root, "worktrees");
      const at = (...names: ReadonlyArray<string>) => NodePath.join(worktrees, ...names);
      const other = NodePath.join(root, "other");
      for (const folder of [other, at("empty"), at("standalone"), at("copied")]) {
        yield* Effect.promise(() => NodeFSP.mkdir(folder, { recursive: true }));
      }
      for (const source of [repo, other]) {
        yield* run(source, "init", "--quiet");
        yield* run(source, "commit", "--quiet", "--allow-empty", "-m", "initial");
      }
      yield* run(repo, "worktree", "add", "--quiet", at("repo", "own"));
      yield* run(repo, "worktree", "add", "--quiet", NodePath.join(root, "outside"));
      yield* run(other, "worktree", "add", "--quiet", at("foreign"));
      yield* run(at("standalone"), "init", "--quiet");
      const pointer = yield* Effect.promise(() => NodeFSP.readFile(at("repo", "own", ".git")));
      yield* write(at("copied", ".git"), pointer);

      const validate = (audited: string, folder: string) =>
        validateManagedWorktree(worktrees, UntrustedRepoPath.make(audited), folder);
      expect(yield* validate(repo, at("repo", "own"))).toBe(at("repo", "own"));
      // The audited checkout can be a linked worktree itself.
      const outside = NodePath.join(root, "outside");
      expect(yield* validate(outside, at("repo", "own"))).toBe(at("repo", "own"));
      for (const folder of ["empty", "standalone", "foreign", "copied", "repo"].map((n) => at(n))) {
        expect((yield* Effect.flip(validate(repo, folder))).reason, folder).toBe("not-managed");
      }
      expect((yield* Effect.flip(validate(repo, outside))).reason).toBe("not-managed");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses settings that run programs, in every file Git may read", () =>
    Effect.gen(function* () {
      const { root, git, refusal, refusalOf } = yield* makeFixture;
      const refused: Array<string | undefined> = [];
      for (const [section, keys] of Object.entries(EXECUTABLE)) {
        for (const key of keys) {
          const error = yield* refusalOf(`[${section}]\n\t${key} = evil\n`);
          expect(error.reason).toBe("executable-config");
          refused.push("key" in error ? error.key : undefined);
        }
      }
      expect(new Set(refused).size).toBe(17);
      for (const alias of ['[alias]\nx = " !evil"', '[alias "x"]\ncommand = !evil'])
        expect((yield* refusalOf(alias)).reason).toBe("executable-config");

      yield* write(NodePath.join(root, "outer.cfg"), "[include]\npath = nested/inner.cfg");
      yield* write(NodePath.join(root, "nested", "inner.cfg"), "[diff]\nexternal = evil");
      for (const include of ["[include]", '[includeIf "onbranch:never"]'])
        expect((yield* refusalOf(`${include}\npath = ../../outer.cfg`)).reason).toBe(
          "executable-config",
        );
      yield* write(NodePath.join(git, "config"), "");
      yield* write(NodePath.join(git, "config.worktree"), "[diff]\nexternal = evil");
      expect((yield* refusal()).reason).toBe("executable-config");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses Git files and includes it cannot fully check", () =>
    Effect.gen(function* () {
      const { root, git, refusalOf, refusal } = yield* makeFixture;
      const link = (target: string, path: string) =>
        Effect.promise(() => NodeFSP.symlink(target, path, "junction"));
      const missing = (yield* HostProcess.isWindows) ? "indeterminate" : "unreadable";
      yield* write(NodePath.join(root, "real", "folder", "x"), "");
      yield* write(NodePath.join(root, "real", "evil.cfg"), "");
      yield* write(NodePath.join(root, "evil.cfg"), "");
      yield* link(NodePath.join(root, "real", "folder"), NodePath.join(root, "junction"));
      yield* write(NodePath.join(git, "loop.cfg"), "[include]\npath = config");
      for (let depth = 0; depth <= 10; depth++)
        yield* write(NodePath.join(git, `deep${depth}`), `[include]\npath = deep${depth + 1}`);

      const includes = {
        "": "unsupported-include",
        "~/x.cfg": "unsupported-include",
        "%(prefix)/x.cfg": "unsupported-include",
        "missing.cfg": missing,
        "loop.cfg": "cyclic-include",
        deep0: "include-too-deep",
        "../../junction/x": "reparse-point",
        "../../junction/../evil.cfg": "reparse-point",
      };
      const reasons: Record<string, string> = {};
      for (const path of Object.keys(includes))
        reasons[path] = (yield* refusalOf(`[include]\npath = "${path}"`)).reason;
      expect(reasons).toEqual(includes);

      expect((yield* refusalOf("[a]\nb = \0")).reason).toBe("not-text");
      expect((yield* refusalOf(Uint8Array.of(0x23, 0xff))).reason).toBe("not-text");
      expect((yield* refusalOf("#".repeat(1024 * 1024 + 1))).reason).toBe("too-large");
      expect((yield* refusalOf("[broken")).reason).toBe("git-rejected");

      const linked = NodePath.join(root, "linked");
      yield* write(NodePath.join(linked, "x"), "");
      yield* link(git, NodePath.join(linked, ".git"));
      expect((yield* refusal(linked)).reason).toBe("reparse-point");
      // Git reads the second space as part of the name, so ` decoy` is the folder it would open.
      const pointer = NodePath.join(root, "pointer");
      yield* write(NodePath.join(pointer, "decoy", "config"), "");
      yield* write(NodePath.join(pointer, " decoy", "config"), "[diff]\nexternal = evil");
      yield* write(NodePath.join(pointer, ".git"), "gitdir:  decoy\n");
      expect((yield* refusal(pointer)).reason).toBe("executable-config");
      yield* write(NodePath.join(pointer, ".git"), "gitdir: decoy\nextra\n");
      expect((yield* refusal(pointer)).reason).toBe("malformed-pointer");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("limits include depth on every path to a file, whichever is followed first", () =>
    Effect.gen(function* () {
      const { git, audit, refusalOf } = yield* makeFixture;
      const include = (name: string) => `[include]\npath = ${name}\n`;
      for (let depth = 1; depth < 9; depth++)
        yield* write(NodePath.join(git, `a${depth}`), include(`a${depth + 1}`));
      yield* write(NodePath.join(git, "a9"), include("shared"));
      yield* write(NodePath.join(git, "shared"), include("last"));
      yield* write(NodePath.join(git, "last"), "");
      // `a1` puts `last` at depth 11, while `shared` alone puts it at depth 2.
      for (const config of [include("a1") + include("shared"), include("shared") + include("a1")])
        expect((yield* refusalOf(config)).reason).toBe("include-too-deep");
      yield* write(NodePath.join(git, "config"), include("shared") + include("a2"));
      yield* audit();
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses Git files that change after they were checked", () =>
    Effect.gen(function* () {
      const { root, git, audit } = yield* makeFixture;
      yield* write(NodePath.join(root, "last.cfg"), "[a]\nb = c");
      const benign = "[include]\npath = ../../last.cfg";
      const evil = "[diff]\nexternal = evil";
      const pointed = NodePath.join(root, "pointed");
      yield* write(NodePath.join(pointed, ".git"), "gitdir: safe\n");
      yield* write(NodePath.join(pointed, "safe", "config"), benign);
      yield* write(NodePath.join(pointed, "evil", "config"), evil);
      yield* write(NodePath.join(root, "common", "config"), evil);

      /** Audits while `path` is rewritten during the listing of the included file. */
      const refusalWhenWriting = (path: string, content: string, repo?: string) =>
        audit(repo).pipe(
          duringListings(Effect.void, write(path, content)),
          Effect.flip,
          Effect.map((error) => error.reason),
        );
      const config = NodePath.join(git, "config");
      yield* write(config, benign);
      expect(yield* refusalWhenWriting(config, evil)).toBe("changed");
      yield* write(config, benign);
      const pointer = NodePath.join(pointed, ".git");
      expect(yield* refusalWhenWriting(pointer, "gitdir: evil\n", pointed)).toBe("changed");
      const commonDir = NodePath.join(git, "commondir");
      expect(yield* refusalWhenWriting(commonDir, "../../common\n")).toBe("changed");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("judges the bytes it read, not what the file holds while Git runs", () =>
    Effect.gen(function* () {
      const { root, git, audit } = yield* makeFixture;
      const config = NodePath.join(git, "config");
      const benign = "[include]\npath = ../../last.cfg\n";
      const evil = `${benign}[core]\neditor = evil\n`;
      yield* write(NodePath.join(root, "last.cfg"), "[a]\nb = c");
      yield* write(config, evil);
      // The file is harmless only while Git lists it, and is back before the final check.
      const error = yield* audit().pipe(
        duringListings(write(config, benign), write(config, evil)),
        Effect.flip,
      );
      expect(error).toMatchObject({ reason: "executable-config", key: "core.editor" });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses a Git that ignores GIT_CONFIG_COUNT", () =>
    Effect.gen(function* () {
      const { root, audit } = yield* makeFixture;
      // Git before 2.31 does not know the variable.
      const withOldGit = interceptGit(({ command, args, options }, spawner) => {
        const { GIT_CONFIG_COUNT: _count, ...env } = options.env ?? {};
        return spawner.spawn(ChildProcess.make(command, args, { ...options, env }));
      });
      const plain = NodePath.join(root, "plain");
      yield* write(NodePath.join(plain, "x"), "");
      for (const folder of [undefined, plain]) {
        yield* audit(folder);
        const error = yield* audit(folder).pipe(withOldGit, Effect.flip);
        expect(error.reason).toBe("unsupported-git");
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps Git out of a repository around the audited folder", () =>
    Effect.gen(function* () {
      const { root, repo, git, audit } = yield* makeFixture;
      const marker = NodePath.join(root, "marker").replaceAll("\\", "/");
      const inner = NodePath.join(repo, "inner");
      yield* write(NodePath.join(inner, "deep", "a.txt"), "aaa");
      const audited = yield* audit(inner);
      const inside = (args: ReadonlyArray<string>, env: Record<string, string>, cwd = inner) =>
        runGit(audited, cwd, args, env);
      expect(yield* inside(["init", "-q", repo], audited.gitEnv, root)).toBe(0);
      yield* write(
        NodePath.join(git, "config"),
        `[core]\nrepositoryFormatVersion = 0\n[filter "evil"]\nclean = "echo filter >> '${marker}'; cat"\n`,
      );
      yield* write(NodePath.join(repo, ".gitattributes"), "*.txt filter=evil\n");
      const ran = Effect.promise(() => NodeFSP.readFile(marker, "utf8").catch(() => ""));

      for (const cwd of [inner, NodePath.join(inner, "deep")])
        expect(yield* inside(["add", "."], audited.gitEnv, cwd)).toBe(128);
      expect(yield* ran).toBe("");
      // Without the ceiling, the same environment finds the outer repository and runs its filter.
      const { GIT_CEILING_DIRECTORIES: _ceiling, ...open } = audited.gitEnv;
      expect(yield* inside(["add", "."], open)).toBe(0);
      expect(yield* ran).toContain("filter");

      if (yield* HostProcess.isWindows) {
        // Git splits the ceiling list at `;`, which Windows allows in folder names.
        const split = NodePath.join(root, "a;b", "repo");
        yield* write(NodePath.join(split, "x"), "");
        expect((yield* Effect.flip(audit(split))).reason).toBe("unsupported-location");
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("lets real Git work without running the repository's programs", () =>
    Effect.gen(function* () {
      const { root, repo, git, audit } = yield* makeFixture;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const outside = NodePath.join(root, "plain");
      yield* write(NodePath.join(outside, "notes.txt"), "");
      const plain = yield* audit(outside);
      expect(effectiveConfig(plain.gitEnv)).toMatchObject({
        "core.fsmonitor": "false",
        "protocol.ext.allow": "never",
        "protocol.git.allow": "never",
        "submodule.recurse": "false",
        "fetch.recursesubmodules": "false",
        "credential.helper": "",
        "safe.bareRepository": "explicit",
      });

      const run = (cwd: string, args: ReadonlyArray<string>, env: Record<string, string>) =>
        runGit(plain, cwd, args, env).pipe(Effect.map((exitCode) => expect(exitCode).toBe(0)));
      const trusting = {
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: plain.gitEnv.GIT_CONFIG_GLOBAL!,
      };
      const marker = NodePath.join(root, "marker").replaceAll("\\", "/");
      const ran = Effect.promise(() => NodeFSP.readFile(marker, "utf8").catch(() => ""));
      const hooks = NodePath.join(root, "hooks").replaceAll("\\", "/");
      const hook = NodePath.join(hooks, "pre-commit");
      yield* write(hook, `#!/bin/sh\necho hooksPath >> '${marker}'\n`);
      yield* Effect.promise(() => NodeFSP.chmod(hook, 0o755));
      yield* run(repo, ["init", "-q"], trusting);
      yield* write(
        NodePath.join(git, "config"),
        `[core]
  repositoryFormatVersion = 0
  hooksPath = ${hooks}
  fsmonitor = "echo fsmonitor >> '${marker}'; false"
[user]
  name = t
  email = t@example.com
[alias]
  st = status
[filter "evil"]
  clean = "echo filter >> '${marker}'; tr a b"
  required = true
[hook "evil"]
  event = pre-commit
  command = "echo hook >> '${marker}'"
[credential "https://example.com"]
  helper = "!echo credential >> '${marker}'"
`,
      );
      yield* write(NodePath.join(repo, ".gitattributes"), "*.txt filter=evil\n");
      yield* write(NodePath.join(repo, "a.txt"), "aaa");
      const { gitEnv } = yield* audit();
      expect(effectiveConfig(gitEnv)).toMatchObject({
        "filter.evil.clean": "",
        "filter.evil.smudge": "",
        "filter.evil.process": "",
        "filter.evil.required": "false",
        "hook.evil.event": "",
        "hook.evil.command": "",
        "credential.https://example.com.helper": "",
      });
      yield* run(repo, ["add", "."], gitEnv);
      yield* run(repo, ["commit", "-qm", "safe"], gitEnv);
      const show = ChildProcess.make(plain.gitExecutable, ["show", "HEAD:a.txt"], {
        cwd: repo,
        env: gitEnv,
        extendEnv: true,
      });
      expect(yield* spawner.string(show)).toBe("aaa");
      expect(yield* ran).toBe("");

      const worktree = NodePath.join(root, "worktree");
      yield* run(repo, ["worktree", "add", "-q", worktree], gitEnv);
      expect(effectiveConfig((yield* audit(worktree)).gitEnv)).toEqual(effectiveConfig(gitEnv));
      expect(yield* ran).toBe("");

      // The same repository does run them for a Git without these overrides.
      yield* write(NodePath.join(repo, "a.txt"), "aaaa");
      yield* run(repo, ["add", "."], trusting);
      yield* run(repo, ["commit", "-qm", "unsafe"], trusting);
      for (const program of ["fsmonitor", "filter", "hooksPath"])
        expect(yield* ran).toContain(program);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
