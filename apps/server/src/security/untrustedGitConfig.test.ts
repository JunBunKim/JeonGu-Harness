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
import { auditUntrustedRepo } from "./untrustedGitConfig.ts";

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

/** The `GIT_CONFIG_*` pairs in the order Git applies them. */
const overridesIn = (env: Record<string, string>) =>
  Array.from({ length: Number(env.GIT_CONFIG_COUNT) }, (_, index) => [
    env[`GIT_CONFIG_KEY_${index}`],
    env[`GIT_CONFIG_VALUE_${index}`],
  ]);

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

  it.effect("refuses a config that changes after it was checked", () =>
    Effect.gen(function* () {
      const { git, audit } = yield* makeFixture;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const config = NodePath.join(git, "config");
      yield* write(config, "[include]\npath = last.cfg");
      const last = NodePath.join(git, "last.cfg");
      yield* write(last, "[a]\nb = c");
      const changing = ChildProcessSpawner.ChildProcessSpawner.of({
        ...spawner,
        spawn: (command) =>
          (command._tag === "StandardCommand" && command.args.includes(last)
            ? write(config, "[diff]\nexternal = evil")
            : Effect.void
          ).pipe(Effect.andThen(spawner.spawn(command))),
      });
      const error = yield* audit().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, changing),
        Effect.flip,
      );
      expect(error).toMatchObject({ reason: "changed", path: config });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "lets real Git work in a repository and its worktree without running its programs",
    () =>
      Effect.gen(function* () {
        const { root, repo, git, audit } = yield* makeFixture;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const { SystemRoot = "" } = yield* HostProcess.Environment;
        const outside = NodePath.join(root, "plain");
        yield* write(NodePath.join(outside, "notes.txt"), "");
        const plain = yield* audit(outside);
        expect(overridesIn(plain.gitEnv)).toHaveLength(8);

        const run = (cwd: string, args: ReadonlyArray<string>, env: Record<string, string>) =>
          spawner.string(
            ChildProcess.make(plain.gitExecutable, args, {
              cwd,
              env: { PATH: plain.path, SystemRoot, ...env },
              extendEnv: false,
            }),
          );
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
        expect(overridesIn(gitEnv).slice(8)).toEqual([
          ["filter.evil.clean", ""],
          ["filter.evil.smudge", ""],
          ["filter.evil.process", ""],
          ["filter.evil.required", "false"],
          ["hook.evil.event", ""],
          ["hook.evil.command", ""],
          ["credential.https://example.com.helper", ""],
        ]);
        yield* run(repo, ["add", "."], gitEnv);
        yield* run(repo, ["commit", "-qm", "safe"], gitEnv);
        expect(yield* run(repo, ["show", "HEAD:a.txt"], gitEnv)).toBe("aaa");
        expect(yield* ran).toBe("");

        const worktree = NodePath.join(root, "worktree");
        yield* run(repo, ["worktree", "add", "-q", worktree], gitEnv);
        expect((yield* audit(worktree)).gitEnv).toEqual(gitEnv);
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
