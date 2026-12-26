// oxlint-disable effecttsgo/node-builtin-import -- link-safe temp copies of a project with a draft laid over them.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isSafeRelativeSourcePath } from "@t3tools/shared/safeRelativePath";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as ProcessRunner from "../processRunner.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { canonRel, hashFileStreaming } from "./workflowReview.ts";
import { getFsErrorCode } from "./workflowRoomLog.ts";
import { stagingFsInternals } from "./workflowStagingFs.ts";

const fs = NodeFS.promises;
const { lstatOrNull } = stagingFsInternals;
const COPY = "project";
const OUTPUT_TAIL_CHARS = 4_000;

export const DEFAULT_BOT_DRAFT_CHECK_LIMITS = { maxFiles: 5_000, maxBytes: 500 * 1024 * 1024 };

type Mode = "scoped_copy" | "git_worktree" | "direct_draft";
type Outcome = "passed" | "failed" | "did_not_finish" | "check_files_changed" | "refused";

/** `path` is relative to the staging folder and `targetPath` to the project. */
interface BotDraftItem {
  readonly path: string;
  readonly targetPath: string;
}

export interface BotDraftCheckInput {
  readonly projectRoot: string;
  readonly stagingDir: string;
  readonly items: ReadonlyArray<BotDraftItem>;
  readonly allowedWriteRoots: ReadonlyArray<string>;
  readonly check: {
    readonly mode: Mode;
    readonly command: string;
    readonly args: ReadonlyArray<string>;
    readonly roots?: ReadonlyArray<string> | undefined;
  };
  readonly checkFiles: ReadonlyArray<{ readonly path: string; readonly sha256: string }>;
  /** Absolute, or relative to the project. */
  readonly nestedProjectRoots: ReadonlyArray<string>;
  readonly limits?: { readonly maxFiles: number; readonly maxBytes: number } | undefined;
  readonly timeout?: Duration.Input | undefined;
}

export interface BotDraftCheckResult {
  readonly outcome: Outcome;
  readonly mode: Mode;
  readonly exitCode: number | null;
  readonly detail: string;
  /** Empty when the draft was refused before it could be read. */
  readonly draftDigest: string;
}

/** What people are told. A pass says which command passed where, never that the draft is proven. */
export const botDraftCheckLabel = (outcome: Outcome | "out_of_date", mode: Mode): string => {
  switch (outcome) {
    case "passed":
      return `Command passed (${{ scoped_copy: "scoped copy", git_worktree: "git worktree", direct_draft: "draft path" }[mode]})`;
    case "failed":
      return "Command failed";
    case "did_not_finish":
      return "Didn't finish";
    case "check_files_changed":
      return "Didn't run: check files changed";
    case "refused":
      return "Didn't run";
    case "out_of_date":
      return "Out of date";
  }
};

class BotDraftCheckStop extends Schema.TaggedError<BotDraftCheckStop>()("BotDraftCheckStop", {
  outcome: Schema.Literals(["did_not_finish", "check_files_changed", "refused"]),
  reason: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message() {
    return this.reason;
  }
}
const isStop = Schema.is(BotDraftCheckStop);
const refuse = (reason: string) => new BotDraftCheckStop({ outcome: "refused", reason });
const unfinished = (reason: string, cause?: unknown) =>
  new BotDraftCheckStop({ outcome: "did_not_finish", reason, cause });

/** Never interrupted midway, so cleanup cannot race a file that is still being written. */
const io = <A>(run: () => Promise<A>) =>
  Effect.uninterruptible(
    Effect.tryPromise({
      try: run,
      catch: (cause) =>
        isStop(cause)
          ? cause
          : unfinished(
              `A file could not be read or copied (${getFsErrorCode(cause) ?? "unknown"}).`,
              cause,
            ),
    }),
  );

// Case never tells two paths apart here: Windows and macOS would write both to one file.
const keyOf = (path: string) => path.normalize("NFC").toLowerCase();
const within = (key: string, root: string) =>
  root === "." || key === root || key.startsWith(`${root}/`);
const isProtected = (key: string, nested: ReadonlyArray<string>) =>
  key.split("/").includes(".git") ||
  [".jeongu", "team", ...nested].some((folder) => within(key, folder));

const realFolder = async (path: string, what: string) => {
  const real = NodePath.isAbsolute(path) ? await fs.realpath(path).catch(() => null) : null;
  if (real === null || !(await fs.stat(real)).isDirectory()) throw refuse(`${what} is missing.`);
  return real;
};

/** Refuses a path that leaves `root`, crosses a link, or reaches a folder by another name. */
const plainPath = async (root: string, raw: string, what: string) => {
  const rel = isSafeRelativeSourcePath(raw) ? canonRel(raw) : "";
  const parts = rel === "." ? [] : rel.split("/");
  // Windows drops a trailing dot or space and reads `:` as a stream, so those name other files.
  if (rel === "" || parts.some((part) => /[. ]$|:/u.test(part)))
    throw refuse(`${what} is not a plain path inside its folder: ${raw}`);
  let stat = await lstatOrNull(root);
  let existing = root;
  for (const part of parts) {
    if (!stat?.isDirectory()) throw refuse(`${what} is not inside a folder: ${rel}`);
    stat = await lstatOrNull(NodePath.join(existing, part));
    if (stat === null) break;
    if (stat.isSymbolicLink()) throw refuse(`${what} goes through a link: ${rel}`);
    existing = NodePath.join(existing, part);
  }
  // A Windows short name such as `GIT~1` only shows its real name here.
  if (keyOf(await fs.realpath(existing)) !== keyOf(existing))
    throw refuse(`${what} uses another name for an existing folder: ${rel}`);
  return { rel, key: keyOf(rel), stat };
};

const hashDraft = async (stagingDir: string, items: ReadonlyArray<BotDraftItem>) => {
  if (items.length === 0) throw refuse("The draft has no files.");
  if ((await lstatOrNull(stagingDir))?.isSymbolicLink())
    throw refuse("The draft folder is a link.");
  const staging = await realFolder(stagingDir, "The draft folder");
  const files: Array<BotDraftItem & { readonly sha256: string }> = [];
  for (const item of items) {
    const { rel, stat } = await plainPath(staging, item.path, "Draft file");
    if (!stat?.isFile()) throw refuse(`Draft file is missing: ${rel}`);
    const sha256 = await hashFileStreaming(NodePath.join(staging, rel));
    files.push({ path: rel, targetPath: canonRel(item.targetPath), sha256 });
  }
  const rows = files.map((file) => JSON.stringify([file.targetPath, file.path, file.sha256]));
  const digest = NodeCrypto.createHash("sha256")
    .update(["bot-draft-v1", ...rows.toSorted()].join("\n"))
    .digest("hex");
  return { staging, files, digest };
};

/** One digest over the draft's bytes and destinations, whatever order the items come in. */
export const computeDraftDigest = Effect.fn("botDraftCheck.computeDraftDigest")(
  (stagingDir: string, items: ReadonlyArray<BotDraftItem>) =>
    io(() => hashDraft(stagingDir, items)).pipe(Effect.map(({ digest }) => digest)),
);

const planCheck = async (input: BotDraftCheckInput) => {
  if (input.check.command.trim() === "") throw refuse("There is no check command.");
  const root = await realFolder(input.projectRoot, "The project folder");
  const relTo = (from: string, path: string) =>
    NodePath.relative(from, path).replaceAll("\\", "/") || ".";
  const isInner = (rel: string) => !/^\.\.?(\/|$)/u.test(rel) && !NodePath.isAbsolute(rel);

  const nested: Array<string> = [];
  for (const folder of input.nestedProjectRoots) {
    const absolute = NodePath.resolve(input.projectRoot, folder);
    const real = await fs.realpath(absolute).catch(() => null);
    const rels = [relTo(input.projectRoot, absolute), ...(real ? [relTo(root, real)] : [])];
    nested.push(...rels.filter(isInner).map(keyOf));
  }
  const stagingRel = relTo(input.projectRoot, input.stagingDir);
  if (isInner(stagingRel)) await plainPath(root, stagingRel, "The draft folder");

  const bounded = async (raw: string, what: string) => {
    const path = await plainPath(root, raw, what);
    if (isProtected(path.key, nested)) throw refuse(`${what} is in a protected folder: ${raw}`);
    return path;
  };
  const checkFiles: Array<string> = [];
  for (const file of input.checkFiles)
    checkFiles.push((await bounded(file.path, "Check file")).key);
  const roots: Array<string> = [];
  for (const raw of input.check.roots ?? ["."]) {
    const { rel, stat } = await bounded(raw, "Copy folder");
    if (stat === null) throw refuse(`Copy folder is missing: ${rel}`);
    roots.push(rel);
  }
  const writeRoots: Array<string> = [];
  for (const raw of input.allowedWriteRoots)
    writeRoots.push((await plainPath(root, raw, "Write folder")).key);

  const targets: Array<string> = [];
  for (const { targetPath } of input.items) {
    const { key, stat } = await bounded(targetPath, "Draft target");
    if (stat !== null && !stat.isFile()) throw refuse(`Draft target is a folder: ${targetPath}`);
    if (!writeRoots.some((folder) => within(key, folder)))
      throw refuse(`Draft target is outside the bot's write folders: ${targetPath}`);
    if (checkFiles.some((file) => within(key, file) || within(file, key)))
      throw refuse(`Draft target is a check file: ${targetPath}`);
    if (targets.some((other) => within(key, other) || within(other, key)))
      throw refuse(`Two draft files have the same target: ${targetPath}`);
    targets.push(key);
  }
  return { root, nested, roots, draft: await hashDraft(input.stagingDir, input.items) };
};
type Plan = Awaited<ReturnType<typeof planCheck>>;

const copyRoots = Effect.fn("botDraftCheck.copyRoots")(function* (
  { root, nested, roots }: Plan,
  copy: string,
  limits: { readonly maxFiles: number; readonly maxBytes: number },
) {
  const isWindows = (yield* HostProcess.Platform) === "win32";
  const pending = [...roots];
  const seen = new Set<string>();
  let [files, bytes] = [0, 0];
  for (let rel = pending.pop(); rel !== undefined; rel = pending.pop()) {
    // Elsewhere two names that differ only in case can be two files, and both must be copied.
    const name = isWindows ? rel.toLowerCase() : rel;
    if (seen.has(name) || isProtected(keyOf(rel), nested)) continue;
    seen.add(name);
    const [from, to] = [NodePath.join(root, rel), NodePath.join(copy, rel)];
    const stat = yield* io(() => lstatOrNull(from));
    if (stat?.isDirectory()) {
      const names = yield* io(async () => {
        await fs.mkdir(to, { recursive: true });
        return fs.readdir(from);
      });
      for (const child of names) pending.push(rel === "." ? child : `${rel}/${child}`);
    } else if (stat?.isFile()) {
      files += 1;
      bytes += stat.size;
      if (files > limits.maxFiles || bytes > limits.maxBytes)
        return yield* refuse(
          `The project copy is over the limit of ${limits.maxFiles} files or ${Math.ceil(limits.maxBytes / 1024 / 1024)} MB. List only the folders the check needs as copy folders, or change the check mode to git_worktree or direct_draft.`,
        );
      yield* io(async () => {
        await fs.mkdir(NodePath.dirname(to), { recursive: true });
        await fs.copyFile(from, to);
      });
    }
  }
});

const git = Effect.fnUntraced(function* (cwd: string, args: ReadonlyArray<string>) {
  const runner = yield* ProcessRunner.ProcessRunner;
  const [env, platform] = [yield* HostProcess.Environment, yield* HostProcess.Platform];
  // Hooks and submodules are off: a checkout here must not run or write anything in the project.
  const settings = [
    "core.hooksPath=/dev/null",
    "submodule.recurse=false",
    "core.longpaths=true",
    "core.quotePath=false",
  ];
  return yield* runner
    .run({
      command: "git",
      args: [
        "--no-optional-locks",
        ...VcsProcess.WORKSPACE_GIT_HARDENED_CONFIG_ARGS,
        ...settings.flatMap((setting) => ["-c", setting]),
        ...args,
      ],
      cwd,
      env: {
        ...VcsProcess.unsetInheritedRepositoryEnv(env, platform),
        ...VcsProcess.serverGitConfigEnv(env, platform),
      },
      timeout: "10 minutes",
      outputMode: "truncate",
    })
    .pipe(Effect.mapError((cause) => unfinished("Git did not finish.", cause)));
});

const addWorktree = Effect.fn("botDraftCheck.addWorktree")(function* (root: string, copy: string) {
  const prefix = yield* git(root, ["rev-parse", "--show-prefix"]);
  if (prefix.code !== 0) return yield* refuse("The project is not a Git repository.");
  const status = yield* git(root, ["status", "--porcelain", "--untracked-files=no"]);
  if (status.code !== 0) return yield* unfinished("Git could not read the project's status.");
  const dirty = status.stdout.split(/\r?\n/u).filter((line) => line !== "");
  if (dirty.length > 0)
    return yield* refuse(
      `The project has uncommitted changes, so a Git copy would not match it. Commit them or change the check mode: ${dirty.slice(0, 5).join(", ")}`,
    );
  const added = yield* git(root, ["worktree", "add", "--detach", copy]);
  if (added.code !== 0) return yield* unfinished("Git could not make a temporary worktree.");
  // The project can be a folder inside its repository.
  return yield* io(() =>
    realFolder(
      NodePath.join(copy, prefix.stdout.replace(/\r?\n$/u, "")),
      "The project folder in Git",
    ),
  );
});

/** Deletes the files itself first, so Git never meets a link the check may have made in there. */
const cleanUp = Effect.fn("botDraftCheck.cleanUp")(
  function* (temp: string, root: string, mode: Mode) {
    const copy = NodePath.join(temp, COPY);
    const made = yield* io(() => lstatOrNull(copy));
    yield* io(() => fs.rm(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
    if (mode !== "git_worktree" || made === null) return;
    // Forced twice, because an interrupted `worktree add` leaves its record locked.
    const removed = yield* git(root, ["worktree", "remove", "--force", "--force", copy]);
    if (removed.code !== 0)
      return yield* unfinished("Git kept its record of the temporary worktree.");
  },
  (effect, temp) =>
    effect.pipe(
      Effect.catchTags({
        BotDraftCheckStop: (stop) =>
          Effect.logWarning("Bot draft check could not clean up after itself", { temp, stop }),
      }),
    ),
);

const runPlan = Effect.fnUntraced(function* (input: BotDraftCheckInput, plan: Plan, temp: string) {
  const runner = yield* ProcessRunner.ProcessRunner;
  const [hostEnv, platform] = [yield* HostProcess.Environment, yield* HostProcess.Platform];
  const { check } = input;
  const { root, draft } = plan;
  const copy = NodePath.join(temp, COPY);
  const direct = check.mode === "direct_draft";
  if (check.mode === "scoped_copy")
    yield* copyRoots(plan, copy, input.limits ?? DEFAULT_BOT_DRAFT_CHECK_LIMITS);
  const cwd = direct ? root : check.mode === "git_worktree" ? yield* addWorktree(root, copy) : copy;

  const place = async (path: string, write: (to: string) => Promise<void>) => {
    await fs.mkdir(cwd, { recursive: true });
    const { rel } = await plainPath(cwd, path, "Copied file");
    const to = NodePath.join(cwd, rel);
    await fs.mkdir(NodePath.dirname(to), { recursive: true });
    await fs.rm(to, { force: true });
    await write(to);
  };
  const isDraftIntact = async () => {
    for (const file of direct ? [] : draft.files) {
      const { rel, stat } = await plainPath(cwd, file.targetPath, "Copied file");
      if (!stat?.isFile() || (await hashFileStreaming(NodePath.join(cwd, rel))) !== file.sha256)
        return false;
    }
    return (await hashDraft(draft.staging, input.items)).digest === draft.digest;
  };

  const manifest = NodePath.join(temp, "manifest.json");
  if (direct) yield* io(() => fs.writeFile(manifest, JSON.stringify(draft.files)));
  else
    for (const file of draft.files)
      yield* io(() =>
        place(file.targetPath, (to) => fs.copyFile(NodePath.join(draft.staging, file.path), to)),
      );
  if (!(yield* io(isDraftIntact)))
    return yield* unfinished("The draft changed while it was being prepared.");

  // One read is both compared and copied, so a later swap in the project cannot reach a copy.
  const changed: Array<string> = [];
  for (const file of input.checkFiles)
    yield* io(async () => {
      const { rel, stat } = await plainPath(root, file.path, "Check file");
      const bytes = stat?.isFile() ? await fs.readFile(NodePath.join(root, rel)) : null;
      const sha256 = bytes && NodeCrypto.createHash("sha256").update(bytes).digest("hex");
      if (bytes === null || sha256 !== file.sha256.toLowerCase()) changed.push(rel);
      else if (!direct) await place(rel, (to) => fs.writeFile(to, bytes, { mode: stat!.mode }));
    });
  if (changed.length > 0)
    return yield* new BotDraftCheckStop({
      outcome: "check_files_changed",
      reason: `These check files are missing or changed since they were accepted: ${changed.join(", ")}`,
    });

  const output = yield* runner
    .run({
      // A relative program path would otherwise be looked up from the server's own folder.
      command: /[\\/]/u.test(check.command) ? NodePath.resolve(cwd, check.command) : check.command,
      args: check.args,
      cwd,
      shell: false,
      env: {
        ...VcsProcess.unsetInheritedRepositoryEnv(hostEnv, platform),
        ...(direct ? { JEONGU_DRAFT_DIR: draft.staging, JEONGU_DRAFT_MANIFEST: manifest } : {}),
      },
      timeout: input.timeout ?? "2 minutes",
      timeoutBehavior: "timedOutResult",
      outputMode: "truncate",
    })
    .pipe(
      Effect.mapError((cause) =>
        unfinished(
          cause._tag === "ProcessSpawnError"
            ? "The check command could not start."
            : "The check command was stopped before it finished.",
          cause,
        ),
      ),
    );
  if (output.timedOut || output.code === null)
    return yield* unfinished("The check command ran out of time.");

  const intact = yield* io(() =>
    isDraftIntact().catch((cause) => (isStop(cause) ? false : Promise.reject(cause))),
  );
  const exitCode = Number(output.code);
  const summary = intact
    ? `The check command ended with exit code ${exitCode}.`
    : "The draft files changed while the check was running.";
  const printed = `${output.stdout}\n${output.stderr}`.trim().slice(-OUTPUT_TAIL_CHARS);
  return {
    outcome: intact && exitCode === 0 ? ("passed" as const) : ("failed" as const),
    mode: check.mode,
    exitCode,
    detail: printed === "" ? summary : `${summary}\n${printed}`,
    draftDigest: draft.digest,
  };
});

/**
 * Runs the team's check command against a draft and reports only what the command said. The command
 * is not sandboxed: it runs with this server's own access to the computer.
 */
export const runBotDraftCheck = Effect.fn("botDraftCheck.run")(function* (
  input: BotDraftCheckInput,
): Effect.fn.Return<BotDraftCheckResult, never, ProcessRunner.ProcessRunner> {
  const { mode } = input.check;
  const stopped = (draftDigest: string) => (stop: BotDraftCheckStop) =>
    Effect.succeed({
      outcome: stop.outcome,
      mode,
      exitCode: null,
      detail: stop.reason,
      draftDigest,
    });
  return yield* io(() => planCheck(input)).pipe(
    Effect.flatMap((plan) =>
      Effect.acquireUseRelease(
        io(async () =>
          fs.realpath(await fs.mkdtemp(NodePath.join(NodeOS.tmpdir(), "jeongu-bot-check-"))),
        ),
        (temp) => runPlan(input, plan, temp),
        (temp) => cleanUp(temp, plan.root, mode),
      ).pipe(Effect.catchTags({ BotDraftCheckStop: stopped(plan.draft.digest) })),
    ),
    Effect.catchTags({ BotDraftCheckStop: stopped("") }),
  );
});
