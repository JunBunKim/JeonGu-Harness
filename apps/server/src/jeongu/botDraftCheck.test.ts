// oxlint-disable effecttsgo/node-builtin-import -- real projects, links, Git repositories and processes prove the check never touches the project.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import { vi } from "vite-plus/test";

import * as ProcessRunner from "../processRunner.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import {
  type BotDraftCheckInput,
  botDraftCheckLabel,
  computeDraftDigest,
  runBotDraftCheck,
} from "./botDraftCheck.ts";

const { deepStrictEqual: eq, include } = assert;
const join = NodePath.join;
const sha = (bytes: string | Buffer) => NodeCrypto.createHash("sha256").update(bytes).digest("hex");
const RunnerLive = ProcessRunner.layer.pipe(Layer.provide(NodeServices.layer));
const isWindows = HostProcess.Platform.defaultValue() === "win32";
const MODES = ["scoped_copy", "git_worktree", "direct_draft"] as const;
const CHECK = "tools/확인 check.mjs";
const ITEM = { path: "새 글.txt", targetPath: "drafts/새 글.txt" };

/** Reads the draft where its mode puts it, then does what its first argument says. */
const CHECK_SOURCE = `
import * as fs from "node:fs";
const { JEONGU_DRAFT_DIR: dir, JEONGU_DRAFT_MANIFEST: manifest } = process.env;
const file = manifest
  ? dir + "/" + JSON.parse(fs.readFileSync(manifest, "utf8"))[0].path
  : ${JSON.stringify(ITEM.targetPath)};
const good = fs.readFileSync(file, "utf8") === "GOOD";
const [action, extra] = process.argv.slice(2);
if (action === "list") console.log(JSON.stringify(fs.readdirSync(".", { recursive: true }).map((p) => p.replaceAll("\\\\", "/")).sort()));
if (action === "edit") fs.writeFileSync(file, "GOOD, FIXED");
if (action === "link") fs.symlinkSync(extra, "into-project", "junction");
if (action === "hang") setInterval(() => {}, 1000);
else process.exitCode = good ? 0 : 7;
`;

const put = (root: string, files: Record<string, string>) => {
  for (const [path, text] of Object.entries(files)) {
    NodeFS.mkdirSync(NodePath.dirname(join(root, path)), { recursive: true });
    NodeFS.writeFileSync(join(root, path), text);
  }
};
const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.autocrlf=false", ...args],
    {
      cwd,
      encoding: "utf8",
      stdio: "pipe",
      env: {
        ...process.env,
        ...VcsProcess.unsetInheritedRepositoryEnv(process.env, HostProcess.Platform.defaultValue()),
      },
    },
  );
/** The check file stays uncommitted, so a Git copy has it only if the check puts it there. */
const commit = (root: string) => {
  git(root, "init", "-q");
  git(root, "add", "-A", "--", "drafts");
  git(root, "commit", "-qm", "start");
};
/** Every file, folder and link in the project, `.git` and the staged draft included. */
const snapshot = (root: string) =>
  NodeFS.readdirSync(root, { recursive: true, withFileTypes: true })
    .map((entry) => {
      const path = join(entry.parentPath, entry.name);
      return `${path} ${entry.isFile() ? sha(NodeFS.readFileSync(path)) : entry.isSymbolicLink() ? "link" : "folder"}`;
    })
    .toSorted();

/** A project with the given original and draft, whose temp folder must be empty after every check. */
const setup = Effect.fnUntraced(function* (original = "BROKEN", draft = "GOOD") {
  const base = yield* Effect.acquireRelease(
    Effect.sync(() =>
      NodeFS.realpathSync(NodeFS.mkdtempSync(join(NodeOS.tmpdir(), "bot check 봇-"))),
    ),
    (path) =>
      Effect.sync(() => {
        vi.unstubAllEnvs();
        NodeFS.rmSync(path, { recursive: true, force: true, maxRetries: 5 });
      }),
  );
  const [root, temp] = [join(base, "내 프로젝트"), join(base, "temp dir")];
  const stagingDir = join(root, ".jeongu/bot-staging/run-1");
  NodeFS.mkdirSync(temp);
  for (const name of ["TEMP", "TMP", "TMPDIR"]) vi.stubEnv(name, temp);
  put(root, { [CHECK]: CHECK_SOURCE, [ITEM.targetPath]: original, "team/settings.json": "{}" });
  put(stagingDir, { [ITEM.path]: draft });
  const input = (
    mode: BotDraftCheckInput["check"]["mode"],
    args: ReadonlyArray<string> = [],
    over: Partial<BotDraftCheckInput> = {},
  ): BotDraftCheckInput => ({
    projectRoot: root,
    stagingDir,
    items: [ITEM],
    allowedWriteRoots: ["drafts"],
    check: { mode, command: process.execPath, args: [CHECK, ...args] },
    checkFiles: [{ path: CHECK, sha256: sha(CHECK_SOURCE) }],
    nestedProjectRoots: [],
    ...over,
  });
  const run = Effect.fnUntraced(function* (value: BotDraftCheckInput) {
    const before = snapshot(root);
    const result = yield* runBotDraftCheck(value);
    eq(snapshot(root), before);
    eq(NodeFS.readdirSync(temp), []);
    return result;
  });
  return { base, root, temp, stagingDir, input, run };
});

it.live.each(MODES)("%s: judges the draft, not the original beside it", (mode) =>
  Effect.gen(function* () {
    for (const [original, draft, outcome, exitCode] of [
      ["GOOD", "BROKEN", "failed", 7],
      ["BROKEN", "GOOD", "passed", 0],
    ] as const) {
      const { root, stagingDir, input, run } = yield* setup(original, draft);
      commit(root);
      const result = yield* run(input(mode));
      eq([result.outcome, result.exitCode, result.mode], [outcome, exitCode, mode]);
      eq(result.draftDigest, yield* computeDraftDigest(stagingDir, [ITEM]));
    }
    // A check that rewrites the draft it was given never passes, even with exit code 0.
    const { root, stagingDir, input, run } = yield* setup();
    commit(root);
    const edited = yield* mode === "direct_draft"
      ? runBotDraftCheck(input(mode, ["edit"]))
      : run(input(mode, ["edit"]));
    eq([edited.outcome, edited.exitCode], ["failed", 0]);
    include(edited.detail, "draft files changed");

    put(stagingDir, { [ITEM.path]: "GOOD" });
    const link = yield* run(input(mode === "direct_draft" ? "scoped_copy" : mode, ["link", root]));
    eq(link.outcome, "passed");
    const slow = yield* run(input(mode, ["hang"], { timeout: "1 second" }));
    eq([slow.outcome, slow.exitCode], ["did_not_finish", null]);
    const missing = { mode, command: "jeongu-no-such-command", args: [] };
    eq((yield* run(input(mode, [], { check: missing }))).outcome, "did_not_finish");

    const spawned = yield* Deferred.make<void>();
    const real = yield* ProcessRunner.ProcessRunner;
    const fiber = yield* run(input(mode, ["hang"])).pipe(
      Effect.provideService(ProcessRunner.ProcessRunner, {
        run: (value) =>
          real.run(
            value.command === "git"
              ? value
              : { ...value, onSpawn: () => Deferred.doneUnsafe(spawned, Effect.void) },
          ),
      }),
      Effect.forkChild,
    );
    const before = snapshot(root);
    yield* Deferred.await(spawned);
    yield* Fiber.interrupt(fiber);
    eq(snapshot(root), before);
  }).pipe(Effect.scoped, Effect.provide(RunnerLive)),
);

it.live("scoped_copy: copies only what it may and stops at its limits", () =>
  Effect.gen(function* () {
    const { base, root, input, run } = yield* setup();
    put(base, { "elsewhere/check.mjs": "", "elsewhere/new.txt": "" });
    put(root, { "sub project/a.txt": "", "assets/big.txt": "x".repeat(2_000), ".git/config": "" });
    NodeFS.symlinkSync(join(base, "elsewhere"), join(root, "drafts/linked"), "junction");
    const nestedProjectRoots = [root, join(root, "sub project")];
    const listed = yield* run(input("scoped_copy", ["list"], { nestedProjectRoots }));
    eq(listed.outcome, "passed");
    eq(
      listed.detail.split("\n")[1],
      JSON.stringify(
        ["assets", "assets/big.txt", "drafts", ITEM.targetPath, "tools", CHECK].toSorted(),
      ),
    );

    for (const limits of [
      { maxFiles: 2, maxBytes: 1_000_000 },
      { maxFiles: 100, maxBytes: 1_999 },
    ]) {
      const over = yield* run(input("scoped_copy", [], { limits, nestedProjectRoots }));
      eq(over.outcome, "refused");
      include(over.detail, "git_worktree or direct_draft");
    }
    const narrow = input("scoped_copy", [], { limits: { maxFiles: 1, maxBytes: 1_999 } });
    const roots = ["drafts", isWindows ? "DRAFTS" : "drafts"];
    eq((yield* run({ ...narrow, check: { ...narrow.check, roots } })).outcome, "passed");
  }).pipe(Effect.scoped, Effect.provide(RunnerLive)),
);

it.live("git_worktree: refuses uncommitted changes and runs no project hook", () =>
  Effect.gen(function* () {
    const { base, root, input, run } = yield* setup();
    const plain = yield* run(input("git_worktree"));
    eq(plain.outcome, "refused");
    include(plain.detail, "not a Git repository");
    // The repository starts above the project, as in a monorepo.
    git(base, "init", "-q");
    git(base, "add", "-A", "--", "내 프로젝트/tools", "내 프로젝트/drafts");
    git(base, "commit", "-qm", "start");
    put(base, { ".git/hooks/post-checkout": "#!/bin/sh\necho ran > hook-ran.txt\nexit 1\n" });
    NodeFS.chmodSync(join(base, ".git/hooks/post-checkout"), 0o755);
    const gitBefore = snapshot(join(base, ".git"));
    eq((yield* run(input("git_worktree"))).outcome, "passed");
    eq(snapshot(join(base, ".git")), gitBefore);
    put(root, { [ITEM.targetPath]: "OWNER EDIT" });
    const dirty = yield* run(input("git_worktree"));
    eq(dirty.outcome, "refused");
    include(dirty.detail, "새 글.txt");
  }).pipe(Effect.scoped, Effect.provide(RunnerLive)),
);

it.live("refuses drafts and check inputs outside their bounds", () =>
  Effect.gen(function* () {
    const { base, root, input, run } = yield* setup();
    put(root, { "nested/a.txt": "", "drafts/check.txt": "", "src/team/a.txt": "" });
    put(base, { "elsewhere/x.txt": "" });
    NodeFS.symlinkSync(join(base, "elsewhere"), join(root, "drafts/linked"), "junction");
    const target = (targetPath: string, path = ITEM.path): Partial<BotDraftCheckInput> => ({
      items: [{ path, targetPath }],
      allowedWriteRoots: ["."],
      nestedProjectRoots: ["nested"],
      checkFiles: [{ path: "drafts/check.txt", sha256: sha("") }],
    });
    const checkFile = (path: string) => ({ checkFiles: [{ path, sha256: sha("") }] });
    const roots = (path: string) => ({ check: { ...input("scoped_copy").check, roots: [path] } });
    const cases: ReadonlyArray<readonly [Partial<BotDraftCheckInput>, string]> = [
      [{ allowedWriteRoots: ["assets"] }, "outside the bot's write folders"],
      [{ allowedWriteRoots: [] }, "outside the bot's write folders"],
      [target("../out.txt"), "not a plain path"],
      [target("team./settings.json"), "not a plain path"],
      [target("drafts/check.txt::$DATA"), "not a plain path"],
      [target("TEAM/settings.json"), "protected folder"],
      [target("src/.git/config"), "protected folder"],
      [target(".jeongu/x"), "protected folder"],
      [target("nested/a.txt"), "protected folder"],
      [target("Drafts/CHECK.txt"), "is a check file"],
      [target("drafts/linked/x.txt"), "goes through a link"],
      [target("drafts"), "is a folder"],
      [target("drafts/a.txt", "absent.txt"), "Draft file is missing"],
      [target("drafts/a.txt", "../../../drafts/check.txt"), "not a plain path"],
      [{ items: [] }, "no files"],
      [{ items: [ITEM, { ...ITEM, targetPath: ITEM.targetPath.toUpperCase() }] }, "same target"],
      [checkFile("drafts/linked/x.txt"), "goes through a link"],
      [checkFile("team/settings.json"), "protected folder"],
      [checkFile("../elsewhere/x.txt"), "not a plain path"],
      [roots("drafts/linked"), "goes through a link"],
      [roots(".jeongu"), "protected folder"],
      [roots("absent"), "Copy folder is missing"],
    ];
    for (const [over, reason] of cases) {
      const result = yield* run(input("scoped_copy", [], over));
      eq([result.outcome, result.exitCode], ["refused", null], JSON.stringify(over));
      include(result.detail, reason, JSON.stringify(over));
    }
    const allowed = yield* run(input("scoped_copy", [], { ...target(ITEM.targetPath) }));
    eq(allowed.outcome, "passed");
  }).pipe(Effect.scoped, Effect.provide(RunnerLive)),
);

it.live("copies the accepted check files, so swapping one at launch changes nothing", () =>
  Effect.gen(function* () {
    const { root, input, run } = yield* setup("GOOD", "BROKEN");
    commit(root);
    const real = yield* ProcessRunner.ProcessRunner;
    for (const mode of ["scoped_copy", "git_worktree"] as const) {
      const swapped = yield* runBotDraftCheck(input(mode)).pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, {
          run: (value) => {
            if (value.command !== "git") put(root, { [CHECK]: "process.exit(0)" });
            return real.run(value);
          },
        }),
      );
      eq([swapped.outcome, swapped.exitCode], ["failed", 7]);
      put(root, { [CHECK]: CHECK_SOURCE });
    }
    for (const mode of MODES) {
      const checkFiles = [
        { path: CHECK, sha256: sha("accepted earlier") },
        { path: "tools/gone.mjs", sha256: sha("") },
      ];
      const result = yield* run(input(mode, [], { checkFiles }));
      eq([result.outcome, result.exitCode], ["check_files_changed", null]);
      include(result.detail, `${CHECK}, tools/gone.mjs`);
    }
    eq(botDraftCheckLabel("check_files_changed", "scoped_copy"), "Didn't run: check files changed");
    eq(botDraftCheckLabel("passed", "direct_draft"), "Command passed (draft path)");
  }).pipe(Effect.scoped, Effect.provide(RunnerLive)),
);
