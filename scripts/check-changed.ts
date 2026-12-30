// oxlint-disable effecttsgo/node-builtin-import -- hashes inputs with node:crypto and sizes the budget with node:os.
// Runs CI's fast checks for this branch's changes: format of the
// changed files, knip, generated GraphQL operations, i18n catalogs, lint and type check of the
// affected packages and their dependents, the test files beside the changed files, and
// the cross-file checks those miss (agent context budget, React Compiler
// coverage of the changed client files).
// A change to what gets installed also gets the unused-patch install check below.
// CI still runs the full test suites and the jobs listed in the summary.
//
//   vp run check:changed                  compare against the closest merge base with any remote main,
//                                         or with local main too when there is no origin remote
//   vp run check:changed <ref>            compare against the merge base with <ref>
//   vp run check:changed --compact        only print failing/timed-out step output plus summary
//   vp run check:changed --format         format changed files before running checks (opt-in)
//   vp run check:changed --no-tests       skip the sibling test files, keep every static check
//   vp run check:changed --concurrency 1  run the steps one at a time
//
// Uncommitted and untracked files count. Affected packages come from
// .github/scripts/ci-changes.cjs, the same mapping CI uses to gate its jobs.
// The steps run side by side within a budget derived from the machine's cores
// and available memory, and each prints its output when it finishes. A step
// running past the timeout is killed with its process group and reported as
// TIMEOUT. A rerun on exactly the files of the last passing run prints that
// run's summary.
//
// On Windows the check step runs in batches, and the summary names knip as not
// run instead of failing on it. The tests in known-failures.windows.json run by
// themselves there, and each must fail with its listed error.
import * as NodeCrypto from "node:crypto";
import * as NodeOS from "node:os";
import * as NodeUtil from "node:util";

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import { directoryCandidateNames } from "@t3tools/shared/directoryEntries";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { decide, readWorkspace } from "../.github/scripts/ci-changes.cjs";
import {
  findAllowlistAdditions,
  LEGACY_MOCK_SOUP_ALLOWLIST_CEILING,
  LEGACY_WEB_TIMER_ALLOWLIST_CEILING,
} from "../oxlint-plugin-t3code/allowlistMonotonic.ts";
import { vitePlusCommand } from "./check-changed-command.ts";
import { testReportHeader } from "./lib/cached-tests.ts";
import { KNOWN_FAILURES_PATH, readKnownFailures } from "./lib/known-failures.ts";
import { enterWorkload } from "./lib/windows-workload.ts";
import { INSTALL_FIELD } from "./readiness.ts";

const ALLOWLIST_PATH = "oxlint-plugin-t3code/legacy-mock-soup-allowlist.json";
const WEB_TIMER_ALLOWLIST_PATH = "oxlint-plugin-t3code/legacy-web-timer-allowlist.json";
const decodeAllowlistJson = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);

const GiB = 1024 ** 3;

// A typecheck or test step can take several cores and gigabytes of memory, so
// allow one step per two cores and per 6 GiB of available memory.
export const defaultConcurrency = (cores: number, availableBytes: number) =>
  Math.max(1, Math.min(Math.floor(cores / 2), Math.floor(availableBytes / (6 * GiB))));

// JeonGu caps an agent's processes on Windows at 8 GB each (apps/server/src/process/windowsJob.ts),
// and one Oxlint process over apps/web needs more. Its React Compiler rules take 7.4 GB on
// ChatView.tsx by itself, so a component file this large shares its process with no other file.
const CHECK_BATCH_FILES = 300;
const LARGE_COMPONENT_BYTES = 200_000;

export type Outcome = "pass" | "FAIL" | "TIMEOUT";

// Matches ANSI CSI sequences so diagnostic detection works when FORCE_COLOR=1.
const ANSI_ESCAPE = /\u001b\[[0-9;]*m/g;
const PRIMARY_DIAGNOSTIC_LINE = /(?:^|\s)(?:FAIL\b|[×✕✗✖]\s|error\s+TS\d+:)/;
const FALLBACK_DIAGNOSTIC_LINE =
  /(?:^|\s)(?:Error:|AssertionError|SyntaxError|TypeError|ReferenceError|ERR_[A-Z0-9_]+|error:)/;
// Where Vitest or `node --test` names a failed test or file, or the file of a stray error or crash.
const NAMED_FAILURE_LINE =
  /^\s*(?:FAIL\b|✖\s)|^test at |error originated in|while running test file/;

export const compactStepOutput = (output: string, maxLines = 40): string => {
  const raw = output.trimEnd().split(/\r?\n/);
  let first = 0;
  while (first < raw.length && raw[first]!.trim() === "") first += 1;
  const lines = raw.slice(first);
  const report = lines.lastIndexOf(testReportHeader);
  if (report >= 0) {
    const before = compactStepOutput(lines.slice(0, report).join("\n"), maxLines);
    return [...(before ? [before] : []), ...lines.slice(report)].join("\n");
  }
  if (lines.length <= maxLines) return lines.join("\n");
  const withNames = (kept: ReadonlyArray<string>) => {
    const cut = lines.filter(
      (line) => NAMED_FAILURE_LINE.test(line.replace(ANSI_ESCAPE, "")) && !kept.includes(line),
    );
    if (cut.length > 0) cut.unshift("Failures in the omitted lines:");
    return [...kept, ...cut].join("\n");
  };
  let firstDiag = -1;
  for (let index = 0; index < lines.length; index++) {
    const rawLine = lines[index]!;
    const line = rawLine.includes("\u001b[") ? rawLine.replace(ANSI_ESCAPE, "") : rawLine;
    if (PRIMARY_DIAGNOSTIC_LINE.test(line)) {
      firstDiag = index;
      break;
    }
    if (firstDiag < 0 && FALLBACK_DIAGNOSTIC_LINE.test(line)) firstDiag = index;
  }
  if (firstDiag >= 0) {
    const start = Math.min(Math.max(0, firstDiag - 2), Math.max(0, lines.length - maxLines));
    const end = Math.min(lines.length, start + maxLines);
    const out: Array<string> = [];
    if (start > 0) out.push(`... (${start} earlier lines omitted)`);
    out.push(...lines.slice(start, end));
    if (end < lines.length) {
      out.push(
        `... (${lines.length - end} more lines omitted; rerun without --compact for full output)`,
      );
    }
    return withNames(out);
  }
  const head = Math.floor(maxLines / 2);
  const tail = maxLines - head;
  return withNames([
    ...lines.slice(0, head),
    `... (${lines.length - maxLines} lines omitted; rerun without --compact for full output)`,
    ...lines.slice(lines.length - tail),
  ]);
};

// Vitest exits 0 when -t matches nothing and every case is skipped.
const ranNoTests = (output: string) => {
  const totals = /^\s*Tests\s+(.*)$/m.exec(output.replace(ANSI_ESCAPE, ""))?.[1] ?? "";
  return /\d+ skipped/.test(totals) && !/\d+ passed/.test(totals);
};

export interface Step<R> {
  readonly name: string;
  readonly run: Effect.Effect<{ readonly ok: boolean; readonly output: string }, never, R>;
  // Budget slots the step holds: one per worker it runs in parallel.
  readonly weight?: number;
  // Vitest runs started together race to rebuild node_modules/.vitest-cache (ENOTEMPTY).
  readonly serial?: boolean;
  // Named when the step does not pass and prints no test report of its own, as after a crash.
  readonly testFiles?: ReadonlyArray<string>;
}

// Interrupting a step at its timeout closes the scopes of the processes it
// spawned, which kills each one's process group.
export const runSteps = Effect.fn("checkChanged.runSteps")(function* <R>(
  steps: ReadonlyArray<Step<R>>,
  options: {
    readonly concurrency: number;
    readonly timeoutSeconds: number;
    readonly compact?: boolean;
  },
) {
  const budget = yield* Semaphore.make(options.concurrency);
  // Steps claim budget one at a time, in order: Semaphore lets a light request
  // take free slots ahead of a waiting heavier one, which would delay typecheck.
  const admission = yield* Semaphore.make(1);
  const serial = yield* Semaphore.make(1);
  return yield* Effect.forEach(
    steps,
    (step) => {
      const timed = Effect.gen(function* () {
        const started = yield* Clock.currentTimeMillis;
        const result = yield* Effect.timeoutOption(step.run, `${options.timeoutSeconds} seconds`);
        const seconds = ((yield* Clock.currentTimeMillis) - started) / 1000;
        const outcome: Outcome = Option.match(result, {
          onNone: () => "TIMEOUT",
          onSome: ({ ok }) => (ok ? "pass" : "FAIL"),
        });
        const time =
          outcome === "TIMEOUT"
            ? `killed after ${options.timeoutSeconds}s`
            : `${seconds.toFixed(1)}s`;
        if (!options.compact || outcome !== "pass") {
          yield* Console.log(`\n> vp ${step.name}  ${outcome}  ${time}`);
          const output = Option.getOrUndefined(result)?.output.trimEnd() ?? "";
          if (output) {
            yield* Console.log(options.compact ? compactStepOutput(output) : output);
          }
          if (
            outcome !== "pass" &&
            step.testFiles &&
            !output.split(/\r?\n/).includes(testReportHeader)
          ) {
            yield* Console.log(["This step was given:", ...step.testFiles].join("\n  "));
          }
        }
        return { name: step.name, outcome, time };
      });
      const slots = Math.min(step.weight ?? 1, options.concurrency);
      const limited = Effect.acquireUseRelease(
        admission.withPermit(budget.take(slots)),
        () => timed,
        () => budget.release(slots),
      );
      return step.serial ? serial.withPermit(limited) : limited;
    },
    { concurrency: "unbounded" },
  );
});

const CacheEntry = Schema.fromJsonString(
  Schema.Struct({ key: Schema.String, summary: Schema.Array(Schema.String) }),
);
const decodeCacheEntry = Schema.decodeEffect(CacheEntry);
const encodeCacheEntry = Schema.encodeEffect(CacheEntry);

const decodeManifest = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
// What pnpm reads from a manifest beyond the fields it records for an install.
const PNPM_FIELDS = new Set(["packageManager", "pnpm", "overrides", "resolutions"]);

const collectBytes = (stream: Stream.Stream<Uint8Array, PlatformError.PlatformError>) =>
  Stream.runCollect(stream).pipe(Effect.map((chunks) => Buffer.concat(chunks)));

// Fails on a nonzero exit: an empty file list from a broken index would
// otherwise pass as "no changes". quotePath=false keeps non-ASCII paths as real
// paths instead of quoted escapes.
export const git = Effect.fn("checkChanged.git")(function* (
  cwd: string,
  args: ReadonlyArray<string>,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make("git", ["-c", "core.quotePath=false", ...args], { cwd }),
      );
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [collectBytes(handle.stdout), collectBytes(handle.stderr), handle.exitCode],
        { concurrency: "unbounded" },
      );
      if (exitCode !== 0) {
        return yield* Effect.fail(
          `check:changed: git ${args.join(" ")} exited with ${exitCode}: ${stderr.toString().trim()}`,
        );
      }
      return stdout;
    }),
  );
});
export const gitLines = (cwd: string, args: ReadonlyArray<string>) =>
  git(cwd, args).pipe(Effect.map((stdout) => stdout.toString().split("\n").filter(Boolean)));

const gitPaths = (cwd: string, command: "diff" | "ls-files", args: ReadonlyArray<string>) =>
  git(cwd, [command, "-z", ...args]).pipe(
    Effect.map((stdout) => stdout.toString().split("\0").filter(Boolean)),
  );

// Ignored files that checks read: generated sources, declarations, and env files.
const generatedInput = /(^|\/)\.(generated|astro)\//;
const declarationInput = /\.d\.ts$/;
const envInput = /(^|\/)\.env[^/]*$/;
const checkInput = new RegExp(
  `${generatedInput.source}|${declarationInput.source}|${envInput.source}`,
);
const inNodeModules = /(^|\/)node_modules\//;

const INPUT_CATEGORY_LABELS = {
  tracked: "tracked files",
  untracked: "untracked files",
  generated: "generated files",
  declarations: "declarations",
  env: "env files",
  install: "install metadata",
} as const;

type InputCategory = keyof typeof INPUT_CATEGORY_LABELS;
type FileDigests = Readonly<Record<string, string>>;
type InputCategoryDigests = Readonly<Record<InputCategory, FileDigests>>;

const classifyIgnoredInput = (file: string) => {
  if (file.endsWith("/")) return "untracked" as const;
  if (generatedInput.test(file)) return "generated" as const;
  if (declarationInput.test(file)) return "declarations" as const;
  return "env" as const;
};

const changedInputs = (before: InputCategoryDigests, after: InputCategoryDigests) =>
  (Object.keys(INPUT_CATEGORY_LABELS) as ReadonlyArray<InputCategory>).flatMap((category) => {
    const files = Object.keys({ ...before[category], ...after[category] }).filter(
      (file) => before[category][file] !== after[category][file],
    );
    return files.length > 0 ? [{ label: INPUT_CATEGORY_LABELS[category], files }] : [];
  });

// Pathspecs don't stop git from walking an ignored directory, and on Windows it follows pnpm's
// junctions in node_modules until MAX_PATH. `--directory` lists one without entering it.
export const ignoredCheckInputs = Effect.fn("checkChanged.ignoredCheckInputs")(function* (
  root: string,
) {
  const list = (args: ReadonlyArray<string>) => gitPaths(root, "ls-files", args);
  const ignored = ["--others", "--ignored", "--exclude-standard"];
  // `--directory` hides a directory where the index has a file; `-k` lists those.
  const [listed, replaced] = yield* Effect.all(
    [list([...ignored, "--directory"]), list(["-k", "--directory"])],
    { concurrency: 2 },
  );
  const entries = [...new Set([...listed, ...replaced])].sort();
  // git lists an untracked directory whose contents are all ignored together with them;
  // listing it again would walk its node_modules.
  const directories = entries.filter(
    (entry, index) =>
      entry.endsWith("/") && !inNodeModules.test(entry) && !entries[index + 1]?.startsWith(entry),
  );
  const files = entries.filter((entry) => !entry.endsWith("/"));
  // Calls fit Windows' 32,767-character command line: 16 covers `:(literal)`, quotes, a space.
  // `.git/` matches nothing; it stops git starting its walk inside a nested repository.
  const longest = directories.reduce((max, dir) => Math.max(max, dir.length), 0);
  const size = Math.max(1, Math.floor(30_000 / (longest + 16)));
  for (let start = 0; start < directories.length; start += size) {
    const batch = directories.slice(start, start + size).map((dir) => `:(literal)${dir}`);
    files.push(...(yield* list([...ignored, "--", ":(literal).git/", ...batch])));
  }
  // A nested repository is listed by its directory, as the old pathspecs listed it.
  return files
    .filter((file) => !inNodeModules.test(file) && (file.endsWith("/") || checkInput.test(file)))
    .sort();
});

export const comparisonBase = Effect.fn("checkChanged.comparisonBase")(function* (
  root: string,
  explicitRef: Option.Option<string>,
) {
  const candidates: Array<{ ref: string; rev: string }> = [];
  if (Option.isSome(explicitRef)) {
    candidates.push({ ref: explicitRef.value, rev: explicitRef.value });
  } else {
    const remotes = yield* gitLines(root, ["remote"]);
    for (const name of remotes) {
      candidates.push({ ref: name + "/main", rev: "refs/remotes/" + name + "/main" });
    }
    // Without origin, no remote carries this repository's own main.
    if (!remotes.includes("origin")) candidates.push({ ref: "main", rev: "refs/heads/main" });
  }
  let closest: { ref: string; base: string; ahead: number } | undefined;
  for (const { ref, rev } of candidates) {
    const base = yield* git(root, ["merge-base", "HEAD", rev]).pipe(
      Effect.map((stdout) => stdout.toString().trim()),
      Effect.orElseSucceed(() => undefined),
    );
    if (!base) continue;
    const ahead = Number((yield* git(root, ["rev-list", "--count", base + "..HEAD"])).toString());
    if (!closest || ahead < closest.ahead) closest = { ref, base, ahead };
    // A zero distance is optimal; later ties never replace the first candidate.
    if (ahead === 0) break;
  }
  if (!closest) {
    const tried = candidates.map(({ ref }) => ref).join(", ");
    return yield* Effect.fail(
      "check:changed: no merge base with " + tried + ". Run git fetch or pass a ref.",
    );
  }
  return closest;
});

// CI's lint and knip also read Astro components' frontmatter.
const CODE = /\.(?:[cm]?[jt]sx?|astro)$/;
const TEST = /\.(?:test|spec|story)\.[cm]?[jt]sx?$/;
// CI runs the .github/scripts tests with `node --test`; vitest passes a failing node:test file.
const NODE_TEST = /^\.github\/scripts\//;
export const splitTests = (tests: Iterable<string>, platform: NodeJS.Platform) => {
  const paths =
    platform === "win32" ? Array.from(tests, (file) => file.replaceAll("\\", "/")) : tests;
  const all = [...new Set(paths)];
  return {
    vitestTests: all.filter((file) => !NODE_TEST.test(file)),
    nodeTests: all.filter((file) => NODE_TEST.test(file)),
  };
};
const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// A flag wins over its environment variable; either must be a positive integer.
const override = Effect.fn("checkChanged.override")(function* (
  flagName: string,
  flag: Option.Option<number>,
  envName: string,
) {
  const [name, value] = Option.isSome(flag)
    ? [`--${flagName}`, flag]
    : [envName, yield* Config.option(Config.Int(envName))];
  if (Option.isSome(value) && value.value < 1) {
    return yield* Effect.fail(`check:changed: ${name} must be a positive integer.`);
  }
  return value;
});

// Tests that read a doc; a changed doc has no test beside it to select them.
export const docReaderTests = (files: ReadonlyArray<string>) =>
  files.includes("docs/user/t3-connect-troubleshooting.md")
    ? ["apps/server/src/cloud/ConnectReachability.test.ts"]
    : [];

const checkChanged = Effect.fn("checkChanged")(function* (input: {
  readonly ref: Option.Option<string>;
  readonly concurrency: Option.Option<number>;
  readonly timeout: Option.Option<number>;
  readonly compact: boolean;
  readonly format: boolean;
  readonly noTests: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const root = yield* path.fromFileUrl(new URL("..", import.meta.url));
  const inRoot = (file: string) => path.join(root, file);

  // macOS counts its file cache as used, so available memory there would
  // starve a large Mac. Elsewhere availableMemory() honors a cgroup limit.
  const platform = yield* HostProcess.Platform;
  const architecture = yield* HostProcess.Architecture;
  const ci = Option.getOrElse(yield* Config.option(Config.String("CI")), () => "");
  const managed = platform === "win32" && !ci;
  const requestedConcurrency = Option.getOrElse(
    yield* override("concurrency", input.concurrency, "CHECK_CHANGED_CONCURRENCY"),
    () =>
      defaultConcurrency(
        NodeOS.availableParallelism(),
        platform === "darwin" ? NodeOS.totalmem() : process.availableMemory(),
      ),
  );
  const timeoutSeconds = Option.getOrElse(
    yield* override("timeout", input.timeout, "CHECK_CHANGED_TIMEOUT"),
    () => 900,
  );

  const budget = managed
    ? yield* Effect.tryPromise({
        try: (signal) => enterWorkload("check", signal),
        catch: (cause) =>
          cause instanceof Error ? cause.message : "Could not start Windows checks.",
      })
    : undefined;
  const concurrency = managed ? 1 : requestedConcurrency;
  const { ref, base } = yield* comparisonBase(root, input.ref);
  // --no-renames lists a rename as its old and new path, as CI does.
  const changedFiles = gitPaths(root, "diff", ["--name-only", "--no-renames", base, "--"]);
  const untrackedFiles = gitPaths(root, "ls-files", ["--others", "--exclude-standard"]);
  const listChangedFiles = Effect.gen(function* () {
    return [...new Set([...(yield* changedFiles), ...(yield* untrackedFiles)])].sort();
  });
  let files = yield* listChangedFiles;

  if (files.length === 0) {
    yield* Console.log(`check:changed: no changes since ${base.slice(0, 12)} (${ref}).`);
    return true;
  }
  yield* Console.log(`check:changed: ${files.length} files since ${base.slice(0, 12)} (${ref})`);

  // Ignored generated sources, declarations, env files, and install state affect check results.
  // Hash each category separately so a post-run mismatch names which kind of input changed.
  // Set T3_ALLOW_UPSTREAM_ALLOWLIST_REFRESH=1 for upstream Nightly imports that refresh the web-timer allowlist.
  const allowUpstreamAllowlistRefresh =
    Option.getOrElse(
      yield* Config.option(Config.String("T3_ALLOW_UPSTREAM_ALLOWLIST_REFRESH")),
      () => "",
    ) === "1";
  const hashFiles = Effect.fn("checkChanged.hashFiles")(function* (
    fileList: ReadonlyArray<string>,
    gitRecords: ReadonlyArray<string> = [],
  ) {
    const digests: Record<string, string> = {};
    for (const [index, file] of fileList.entries()) {
      const hash = NodeCrypto.createHash("sha256").update(`${gitRecords[index] ?? ""}\0`);
      // Untracked nested repositories are listed as directories.
      const info = yield* Effect.option(fs.stat(inRoot(file)));
      if (Option.isSome(info) && info.value.type === "File") {
        const bytes = yield* fs.readFile(inRoot(file));
        hash.update(`${bytes.length}\0`).update(bytes);
      }
      digests[file] = hash.digest("hex");
    }
    return digests;
  });
  const inputSnapshot = Effect.gen(function* () {
    const flags = ["--no-renames", "--no-ext-diff", "--no-textconv", base, "--"];
    const raw = yield* git(root, ["diff", "--raw", "-z", "--no-abbrev", ...flags]);
    // `-z` output is "<meta>\0<path>\0" per file, so splitting leaves one trailing "".
    const records = raw.toString().split("\0");
    const trailing = records.pop();
    const paths = records.filter((_, i) => i % 2);
    const gitRecords = records.filter((_, i) => i % 2 === 0);
    const regular =
      /^:(?:100644|100755|000000) (?:100644|100755|000000) [a-f0-9]+ [a-f0-9]+ [AMD]$/;
    // Links, submodules, unmerged records and non-UTF8 paths still need the full patch.
    const needsPatch =
      trailing !== "" ||
      records.length % 2 !== 0 ||
      records.some((value, i) => (i % 2 ? value.includes("\uFFFD") : !regular.test(value)));
    const tracked = needsPatch
      ? {
          ...(yield* hashFiles(yield* changedFiles)),
          "(git diff)": NodeCrypto.hash("sha256", yield* git(root, ["diff", "--binary", ...flags])),
        }
      : yield* hashFiles(paths, gitRecords);
    const ignored = yield* ignoredCheckInputs(root);
    // Git lists a nested repository by its folder alone.
    const untracked = [...(yield* untrackedFiles)];
    for (const folder of untracked.filter((file) => file.endsWith("/"))) {
      const nested = ["--cached", "--others", "--exclude-standard"];
      const listed = yield* Effect.option(gitPaths(inRoot(folder), "ls-files", nested));
      untracked.push(...Option.getOrElse(listed, () => []).map((file) => `${folder}${file}`));
    }
    const byCategory = {
      untracked,
      generated: [] as Array<string>,
      declarations: [] as Array<string>,
      env: [] as Array<string>,
    };
    for (const file of ignored) {
      byCategory[classifyIgnoredInput(file)].push(file);
    }
    const categories: InputCategoryDigests = {
      tracked,
      untracked: yield* hashFiles(byCategory.untracked),
      generated: yield* hashFiles(byCategory.generated),
      declarations: yield* hashFiles(byCategory.declarations),
      env: yield* hashFiles(byCategory.env),
      install: yield* hashFiles(["node_modules/.modules.yaml", "node_modules/.pnpm/lock.yaml"]),
    };
    const keyHash = NodeCrypto.createHash("sha256");
    // CI changes test behavior (vite.config.ts rejects .only under CI).
    keyHash.update(
      `${process.version}\0${platform}\0${architecture}\0${base}\0${ci}\0${allowUpstreamAllowlistRefresh ? "1" : ""}\0${input.noTests ? "no-tests" : ""}\0`,
    );
    for (const category of Object.keys(INPUT_CATEGORY_LABELS) as ReadonlyArray<InputCategory>) {
      keyHash.update(`${category}\0`);
      for (const [file, digest] of Object.entries(categories[category])) {
        keyHash.update(`${file}\0${digest}\0`);
      }
    }
    return { key: keyHash.digest("hex"), categories };
  });
  let snapshot = yield* inputSnapshot;
  const cachePath = inRoot("node_modules/.cache/check-changed.json");
  // A missing or unreadable cache is a miss, never a failure.
  const cached = yield* fs
    .readFileString(cachePath)
    .pipe(Effect.flatMap(decodeCacheEntry), Effect.option);
  if (Option.isSome(cached) && cached.value.key === snapshot.key) {
    yield* Console.log("Nothing changed since the last passing run.\n");
    for (const line of cached.value.summary) yield* Console.log(line);
    yield* Console.log("  cache: hit");
    return true;
  }
  // Listed again after the snapshot, so a file added in between is either checked or seen as a change.
  files = yield* listChangedFiles;

  // Output is piped, so keep the colors a terminal would get.
  const env = process.stdout.isTTY ? { FORCE_COLOR: "1" } : {};
  const vp = (args: ReadonlyArray<string>, cwd = root) =>
    Effect.scoped(
      Effect.gen(function* () {
        const runArgs = yield* Effect.try({
          try: () => budget?.stage(args) ?? args,
          catch: (cause) => ({
            message:
              cause instanceof Error ? cause.message : "Unavailable Windows workload budget.",
          }),
        });
        const [command, commandArgs] = vitePlusCommand(runArgs, platform);
        const handle = yield* spawner.spawn(
          ChildProcess.make(command, commandArgs, {
            cwd,
            env,
            extendEnv: true,
            forceKillAfter: "5 seconds",
          }),
        );
        // Collect stdout and stderr separately so pipe scheduling cannot move stderr
        // diagnostics ahead of a stdout FAIL line (where --compact would trim them)
        // or splice chunks mid-line across streams.
        const [stdout, stderr, exitCode] = yield* Effect.all(
          [
            Stream.mkString(Stream.decodeText(handle.stdout)),
            Stream.mkString(Stream.decodeText(handle.stderr)),
            handle.exitCode,
          ],
          { concurrency: "unbounded" },
        );
        const output =
          stdout && stderr
            ? `${stdout}${stdout.endsWith("\n") ? "" : "\n"}${stderr}`
            : stdout || stderr;
        return { ok: exitCode === 0, output };
      }),
    ).pipe(Effect.catch((error) => Effect.succeed({ ok: false, output: error.message })));
  const command = (name: string, args: ReadonlyArray<string>) => ({ name, run: vp(args) });
  const testStep = (
    name: string,
    args: ReadonlyArray<string>,
    testFiles: ReadonlyArray<string>,
  ): Step<never> => ({ ...command(name, args), serial: true, testFiles });

  // Format changed files before taking the cache baseline and building the check plan so any
  // concurrent edit during formatting is still checked by every step before caching.
  let preResults: Array<{
    readonly name: string;
    readonly outcome: Outcome;
    readonly time: string;
  }> = [];
  if (input.format) {
    const initialPresent = yield* Effect.filter(files, (file) => fs.exists(inRoot(file)));
    if (initialPresent.length > 0) {
      const formatted = yield* runSteps(
        [command("format", ["fmt", "--no-error-on-unmatched-pattern", ...initialPresent])],
        { concurrency: 1, timeoutSeconds, compact: input.compact },
      );
      if (formatted.every((result) => result.outcome === "pass")) {
        snapshot = yield* inputSnapshot;
        files = yield* listChangedFiles;
        if (files.length === 0) {
          yield* Console.log(`check:changed: no changes since ${base.slice(0, 12)} (${ref}).`);
          return true;
        }
      } else {
        preResults = [...formatted];
      }
    }
  }

  const present = yield* Effect.filter(files, (file) => fs.exists(inRoot(file)));
  const code = present.filter((file) => CODE.test(file));
  const knownFailures =
    platform === "win32" && !input.noTests && (yield* fs.exists(inRoot(KNOWN_FAILURES_PATH)))
      ? yield* readKnownFailures(yield* fs.readFileString(inRoot(KNOWN_FAILURES_PATH)))
      : undefined;
  const packages = readWorkspace();
  const { affected, outputs } = decide(files, packages, false);

  // Changed test files, and the test files beside a changed source file
  // (foo.ts -> foo.test.ts, foo.browser.test.tsx). Vitest's import-graph
  // `related` reaches most of a package: one leaf server file pulled in 252 of
  // 406 server test files and took 7 minutes. CI runs the rest.
  const tests = new Set(code.filter((file) => TEST.test(file)));
  const listings = new Map<string, ReadonlyArray<string>>();
  const presentCode = new Set(code);
  const deletedSources = files.filter(
    (file) => CODE.test(file) && !TEST.test(file) && !presentCode.has(file),
  );
  for (const file of [...code, ...deletedSources]) {
    const dir = path.dirname(file);
    if (!presentCode.has(file) && !listings.has(dir)) {
      // A removed source can have a surviving sibling test, but the parent
      // may have been deleted or replaced by a non-directory in the same diff.
      const absoluteDir = inRoot(dir);
      if (!(yield* fs.exists(absoluteDir))) continue;
      if ((yield* fs.stat(absoluteDir)).type !== "Directory") continue;
    }
    const prefix = `${path.basename(file).replace(CODE, "")}.`;
    const entries = listings.get(dir) ?? (yield* fs.readDirectory(inRoot(dir)));
    listings.set(dir, entries);
    for (const entry of entries) {
      if (entry.startsWith(prefix) && TEST.test(entry)) {
        tests.add(path.join(dir, entry));
      }
    }
  }
  for (const test of docReaderTests(files)) tests.add(test);
  // It reads files other than the ones beside it, so no changed file selects it.
  if (affected.includes("t3")) tests.add("apps/server/src/provider/AgentContextBudget.test.ts");
  const { vitestTests, nodeTests } = splitTests(tests, platform);
  const isListed = (file: string) => knownFailures?.some((entry) => entry.file === file) ?? false;
  const unlistedTests = vitestTests.filter((file) => !isListed(file));
  const serverTests = unlistedTests.filter((file) => file.startsWith("apps/server/"));
  const otherTests = unlistedTests.filter((file) => !file.startsWith("apps/server/"));
  // Without --allowOnly=false, a leftover `.only` switches off the tests beside it in both runs.
  const run = "test run --allowOnly=false --reporter=default --reporter=./scripts/lib/";
  const testRun = (reporter: string, ...args: ReadonlyArray<string>) =>
    `${run}${reporter}.ts`.split(" ").concat(args);
  const listNotes: Array<string> = [];
  // The two runs of a file use opposite patterns, so every test is in exactly one of them. The
  // first must pass like any other. Only the second one's reporter knows the list.
  const listedSteps = vitestTests.filter(isListed).flatMap((file): Array<Step<never>> => {
    const names = (knownFailures ?? []).filter((entry) => entry.file === file);
    const listed = `(?:${names.map(({ test }) => escapeRegExp(test)).join("|")})$`;
    const known = testStep(
      `known failures (${file})`,
      testRun("known-failures-reporter", file, "-t", `^${listed}`),
      [file],
    );
    const noted = Effect.map(known.run, (result) => {
      listNotes.push(...(result.output.match(/^Known failure.*/gm) ?? []));
      return result;
    });
    return [
      testStep(
        `test (${file} without its known failures)`,
        testRun("picked-files-reporter", file, "-t", `^(?!${listed})`),
        [file],
      ),
      { ...known, run: noted },
    ];
  });

  // React Compiler coverage compiles every client source file, so run only the
  // changed files' cases, in one extra step: a -t filter in the main test step
  // would drop every other test. An app is skipped when the main step already
  // runs its coverage file unfiltered (never under --no-tests). File filters mirror each coverage test.
  const compilerApps = [
    {
      test: "apps/web/src/reactCompilerCoverage.test.ts",
      root: "apps/web/src/",
      // Test names keep the repo-relative path.
      name: (file: string) => file,
      compiled: (file: string) =>
        /\.tsx?$/.test(file) && !/\.(test|browser)\.tsx?$/.test(file) && !file.endsWith(".gen.ts"),
      // Web has only per-file cases.
      always: [],
    },
    {
      test: "apps/mobile/src/reactCompilerCoverage.test.ts",
      root: "apps/mobile/src/",
      name: (file: string) => file.slice("apps/mobile/".length),
      compiled: (file: string) => /\.tsx?$/.test(file) && !/\.(test\.tsx?|d\.ts)$/.test(file),
      // The Metro, cache, and stale-allowlist cases check more than one file, deletions included.
      always: ["^(?!.*compiles )"],
    },
  ].flatMap(({ test, root: appRoot, name, compiled, always }) => {
    const changed = files.filter((file) => file.startsWith(appRoot) && compiled(file));
    if (changed.length === 0 || (!input.noTests && tests.has(test))) return [];
    const names = changed
      .filter((file) => present.includes(file))
      .map((file) => `compiles ${escapeRegExp(name(file))}$`);
    const pattern = [...names, ...always];
    return pattern.length > 0 ? [{ test, names, pattern }] : [];
  });

  // knip:check cannot be scoped to a package. Any code change can leave a file,
  // export, or dependency unused (removing the last import of a helper does), so
  // it runs whenever code or a manifest changes. It reparses only what changed
  // since its last run in this checkout.
  const runKnip = files.some(
    (file) => CODE.test(file) || path.basename(file) === "package.json" || file === "knip.jsonc",
  );

  // A version bump can leave a patch unused, causing pnpm to reject the install
  // with ERR_PNPM_UNUSED_PATCH. Check it here as Release Smoke does in CI.
  const changesInstall = Effect.fnUntraced(function* (manifest: string) {
    const before = yield* git(root, ["show", `${base}:${manifest}`]).pipe(
      Effect.flatMap((stdout) => decodeManifest(stdout.toString())),
      Effect.option,
    );
    const after = yield* fs
      .readFileString(inRoot(manifest))
      .pipe(Effect.flatMap(decodeManifest), Effect.option);
    if (Option.isNone(before) || Option.isNone(after)) return true;
    return Object.keys({ ...before.value, ...after.value }).some(
      (key) =>
        (INSTALL_FIELD.test(key) || PNPM_FIELDS.has(key)) &&
        !NodeUtil.isDeepStrictEqual(before.value[key], after.value[key]),
    );
  });
  const manifests = files.filter((file) => path.basename(file) === "package.json");
  const installFiles = yield* Effect.filter(manifests, changesInstall);
  const runPatchCheck = files.some(
    (file) =>
      installFiles.includes(file) ||
      file === "pnpm-workspace.yaml" ||
      file === "pnpm-lock.yaml" ||
      file === ".pnpmfile.cjs" ||
      file.startsWith("patches/") ||
      file.startsWith("apps/mobile/deps/") ||
      file.startsWith("apps/web/deps/"),
  );

  // Resolve without the lockfile in a temp copy to preserve the working tree and lockfile.
  // Copy mobile modules too: they are file: dependencies, not workspace packages.
  // Cached registry metadata limits this to patches stranded by local changes, not registry drift.
  const checkPatches = Effect.scoped(
    Effect.gen(function* () {
      const dotGit = yield* Effect.option(fs.stat(inRoot(".git")));
      if (platform === "win32" && !ci && Option.isSome(dotGit) && dotGit.value.type === "File") {
        return {
          ok: false,
          output:
            "Unused-patch check is disabled in linked Windows worktrees outside CI because it runs vp install --lockfile-only. Run check:changed from an ordinary checkout or CI.",
        };
      }
      const temp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-patch-check-" });
      const copy = Effect.fnUntraced(function* (relative: string) {
        const dest = path.join(temp, relative);
        yield* fs.makeDirectory(path.dirname(dest), { recursive: true });
        yield* fs.copy(inRoot(relative), dest);
      });
      yield* copy("package.json");
      yield* copy("pnpm-workspace.yaml");
      for (const pkg of packages) yield* copy(`${pkg.dir}/package.json`);
      const modulesDir = "apps/mobile/modules";
      if (yield* fs.exists(inRoot(modulesDir))) {
        for (const entry of directoryCandidateNames(
          yield* fs.readDirectoryEntries(inRoot(modulesDir)),
        )) {
          const manifest = `${modulesDir}/${entry}/package.json`;
          if (yield* fs.exists(inRoot(manifest))) yield* copy(manifest);
        }
      }
      for (const extra of ["apps/mobile/deps", "apps/web/deps", "patches", ".pnpmfile.cjs"]) {
        if (yield* fs.exists(inRoot(extra))) yield* copy(extra);
      }
      const result = yield* vp(["install", "--lockfile-only", "--ignore-scripts"], temp);
      if (result.ok || !result.output.includes("ERR_PNPM_UNUSED_PATCH")) return result;
      return {
        ok: false,
        output:
          `${result.output}\nUnused dependency patches: remove each patch named above from ` +
          "patchedDependencies in pnpm-workspace.yaml and from patches/, " +
          "update it to the version the install resolves, " +
          "or pin the dependency that pulls it in to the patched version.",
      };
    }),
  ).pipe(Effect.catch((error) => Effect.succeed({ ok: false, output: error.message })));

  // CI's Lint job checks that generated GraphQL operations match their sources.
  const graphql = [
    "apps/server",
    "packages/issue-tracker-linear",
    "packages/source-control-github",
  ].filter((dir) => files.some((file) => file.startsWith(`${dir}/`)));
  // CI's Lint job checks the GT catalogs, which gt generates from these apps and the
  // packages they depend on.
  const i18nApps = [
    { dir: "apps/web", sources: ["@t3tools/web"] },
    // Nitro's strings live in mobile's catalogs: apps/mobile/gt.config.json scans its source.
    { dir: "apps/mobile", sources: ["@t3tools/mobile", "@t3tools/mobile-nitro"] },
    { dir: "apps/desktop", sources: ["@t3tools/desktop"] },
  ].flatMap(({ dir, sources }) => (sources.some((name) => affected.includes(name)) ? [dir] : []));
  // The affected packages include dependents, so a change is checked against its callers too.
  // A change that affects every package checks the whole workspace, root files included.
  const affectedDirs = packages.filter((pkg) => affected.includes(pkg.name)).map((pkg) => pkg.dir);
  const checkPaths =
    affectedDirs.length === packages.length
      ? []
      : [
          ...affectedDirs,
          ...code.filter((file) => !affectedDirs.some((dir) => file.startsWith(`${dir}/`))),
        ];
  const checkArgs = ["check", "--no-fmt", "--no-error-on-unmatched-pattern"];
  const checkInBatches = Effect.gen(function* () {
    const listed = yield* gitPaths(root, "ls-files", [
      "--cached",
      "--others",
      "--exclude-standard",
    ]);
    const targets = listed.filter(
      (file) =>
        CODE.test(file) &&
        !file.startsWith(".repos/") &&
        (checkPaths.length === 0 ||
          checkPaths.some((checked) => file === checked || file.startsWith(`${checked}/`))),
    );
    const large = yield* Effect.filter(
      targets.filter((file) => file.endsWith(".tsx")),
      (file) =>
        fs.stat(inRoot(file)).pipe(
          Effect.map((info) => info.size > LARGE_COMPONENT_BYTES),
          Effect.orElseSucceed(() => false),
        ),
      { concurrency: 16 },
    );
    const rest = targets.filter((file) => !large.includes(file));
    const batches = [...large.map((file) => [file]), ...Arr.chunksOf(rest, CHECK_BATCH_FILES)];
    const results = yield* Effect.forEach(batches, (batch, index) =>
      // The .cmd shim behind `vp exec effect-tsgo` cuts off at 8,191 characters.
      vp(
        ["exec", "node", "node_modules/@effect/tsgo/dist/effect-tsgo.cjs", "vp"].concat(
          checkArgs,
          batch,
        ),
      ).pipe(
        Effect.map(({ ok, output }) => ({
          ok,
          output: `batch ${index + 1}/${batches.length}: ${batch.length === 1 ? batch[0] : `${batch.length} files`}\n${output}`,
        })),
      ),
    );
    return {
      ok: results.every((result) => result.ok),
      output: results.map((result) => result.output).join("\n"),
    };
  }).pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    Effect.catch((error) => Effect.succeed({ ok: false, output: String(error) })),
  );
  const compilerFiles = compilerApps.reduce((count, app) => count + app.names.length, 0);

  const checkAllowlistMonotonic = Effect.fnUntraced(
    function* (allowlistPath: string, ceiling: number, allowRefresh = false) {
      const currentRaw = yield* fs.readFileString(inRoot(allowlistPath));
      const current = decodeAllowlistJson(currentRaw);
      if (new Set(current).size !== current.length) {
        return { ok: false, output: `${allowlistPath} contains duplicate entries.` };
      }
      if (!allowRefresh && current.length > ceiling) {
        return {
          ok: false,
          output: `${allowlistPath} exceeds frozen ceiling ${ceiling} (${current.length}). Only removals are permitted.`,
        };
      }
      if (!allowRefresh) {
        const baseRaw = yield* git(root, ["show", `${base}:${allowlistPath}`]).pipe(
          Effect.map((stdout) => stdout.toString("utf8")),
          Effect.orElseSucceed(() => undefined),
        );
        if (baseRaw !== undefined) {
          const added = findAllowlistAdditions(decodeAllowlistJson(baseRaw), current);
          if (added.length > 0) {
            return {
              ok: false,
              output: `${allowlistPath} is monotonic-downward only; remove added entries:\n${added.join("\n")}`,
            };
          }
        }
      }
      return {
        ok: true,
        output: `${allowlistPath}: ${current.length} entries (${allowRefresh ? "upstream refresh allowed" : "monotonic ok"}).`,
      };
    },
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    Effect.catch((error) => Effect.succeed({ ok: false, output: String(error) })),
  );

  const steps: Array<Step<never>> = [
    ...(files.includes(ALLOWLIST_PATH)
      ? [
          {
            name: "mock-soup allowlist",
            run: checkAllowlistMonotonic(ALLOWLIST_PATH, LEGACY_MOCK_SOUP_ALLOWLIST_CEILING),
          },
        ]
      : []),
    ...(files.includes(WEB_TIMER_ALLOWLIST_PATH)
      ? [
          {
            name: "web-timer allowlist",
            run: checkAllowlistMonotonic(
              WEB_TIMER_ALLOWLIST_PATH,
              LEGACY_WEB_TIMER_ALLOWLIST_CEILING,
              allowUpstreamAllowlistRefresh,
            ),
          },
        ]
      : []),
    ...(runPatchCheck ? [{ name: "unused patches", run: checkPatches }] : []),
    ...(preResults.length === 0 && present.length > 0
      ? [command("format", ["fmt", "--check", "--no-error-on-unmatched-pattern", ...present])]
      : []),
    ...(code.length > 0 || affected.length > 0
      ? [
          {
            // Lint rules, type errors and the Effect rules, which only this build of Oxlint has.
            name: "check",
            run:
              platform === "win32"
                ? checkInBatches
                : vp(["exec", "effect-tsgo", "vp", ...checkArgs, ...checkPaths]),
            weight: concurrency,
          },
        ]
      : []),
    ...(runKnip && platform !== "win32" ? [command("knip", ["run", "knip:check"])] : []),
    ...(files.some(
      (file) => file.startsWith("apps/server/src/") || file === "scripts/check-jeongu-wiring.ts",
    )
      ? [command("JeonGu wiring", ["run", "check:jeongu-wiring"])]
      : []),
    ...graphql.map((dir) =>
      command(`graphql (${dir})`, ["run", "--filter", `./${dir}`, "generate", "--check"]),
    ),
    ...(affected.includes("@t3tools/shared") || files.includes("scripts/generate-html-render.ts")
      ? [command("HTML preview assets", ["run", "html-render:generate", "--check"])]
      : []),
    ...(i18nApps.length > 0 ? [command("i18n", ["run", "i18n:check", ...i18nApps])] : []),
    ...(affected.includes("@t3tools/marketing")
      ? [command("astro check", ["run", "--filter", "@t3tools/marketing", "typecheck"])]
      : []),
    // Repeats only the server test files that failed or whose inputs changed since they passed here.
    ...(!input.noTests && serverTests.length > 0
      ? [
          testStep(
            `server test (${serverTests.length} files)`,
            ["run", "test:cached", ...serverTests],
            serverTests,
          ),
        ]
      : []),
    // From the repo root, the root vite.config.ts hands each file to its package's config.
    ...(!input.noTests && otherTests.length > 0
      ? [
          testStep(
            `test (${otherTests.length} files)`,
            knownFailures
              ? testRun("picked-files-reporter", ...otherTests)
              : ["test", "run", "--passWithNoTests", ...otherTests],
            otherTests,
          ),
        ]
      : []),
    ...listedSteps,
    ...(!input.noTests && nodeTests.length > 0
      ? [
          {
            ...command(`node --test (${nodeTests.length} files)`, [
              "exec",
              "node",
              "--test",
              "--test-timeout=60000",
              ...nodeTests,
            ]),
            testFiles: nodeTests,
          },
        ]
      : []),
    ...(compilerApps.length > 0
      ? [
          {
            name: `react compiler (${compilerFiles} files)`,
            run: vp([
              "test",
              "run",
              ...compilerApps.map((app) => app.test),
              "-t",
              compilerApps.flatMap((app) => app.pattern).join("|"),
            ]).pipe(
              Effect.map((result) =>
                result.ok && compilerFiles > 0 && ranNoTests(result.output)
                  ? {
                      ok: false,
                      output:
                        `${result.output.trimEnd()}\nFAIL react compiler: the -t filter matched 0 tests, so none of the ${compilerFiles} changed files was compiled. ` +
                        'Test titles must use "/" path separators: normalize readdirSync paths with .split(NodePath.sep).join("/") in the coverage test.',
                    }
                  : result,
              ),
            ),
            serial: true,
          },
        ]
      : []),
  ];

  const results = [
    ...preResults,
    ...(yield* runSteps(steps, { concurrency, timeoutSeconds, compact: input.compact })),
  ];

  const summary = ["check:changed summary"];
  for (const result of results) {
    summary.push(`  ${result.outcome}  ${result.name}  ${result.time}`);
  }
  if (results.some((result) => result.outcome === "TIMEOUT")) {
    summary.push(
      `  TIMEOUT: ran past ${timeoutSeconds}s and was killed; this is not a check failure. ` +
        (concurrency === 1 ? "Raise --timeout." : "Raise --timeout or lower --concurrency."),
    );
  }
  const ciOnly = Object.entries({
    "full test suites": outputs.test || outputs.test_web || outputs.test_server,
    build: outputs.build,
    rust: outputs.rust,
    "mobile native lint": outputs.mobile_native,
    "release smoke": outputs.release_smoke,
  }).flatMap(([job, runs]) => (runs ? [job] : []));
  if (ciOnly.length > 0) summary.push(`  CI also runs: ${ciOnly.join(", ")}`);
  if (input.noTests) {
    summary.push('  tests skipped (--no-tests): run focused vp test run <file> -t "<name>"');
  }
  for (const note of listNotes) summary.push(`  ${note}`);
  if (!runPatchCheck)
    summary.push("  unused patch check skipped: nothing that decides what gets installed changed");
  if (!runKnip) summary.push("  knip skipped: no code or manifest changed");
  if (platform === "win32") {
    if (runKnip) summary.push("  knip (unused code): not run here, needs more than 8 GB");
  }
  yield* Console.log(`\n${summary.join("\n")}`);

  const passed = results.every((result) => result.outcome === "pass");
  const after = yield* inputSnapshot;
  const changed = changedInputs(snapshot.categories, after.categories);
  if (changed.length > 0) {
    // The astro check step creates these in a new checkout, and Git ignores them.
    const createdByAstro = (file: string) =>
      affected.includes("@t3tools/marketing") &&
      file.startsWith("apps/marketing/.astro/") &&
      !Object.values(snapshot.categories).some((before) => file in before);
    const edited = changed.some(({ files }) => files.some((file) => !createdByAstro(file)));
    const names = changed.map(({ label, files }) => `${label} (${files.join(", ")})`).join(", ");
    yield* Console.log(
      `  ${edited ? "FAIL: this result covers no single version" : "pass not cached"}: ${names} changed during the run`,
    );
    return passed && !edited;
  }
  if (!passed) return false;
  // Write then rename, so a concurrent run never reads half a file.
  const temp = `${cachePath}.${process.pid}`;
  const cachedOk = yield* Effect.gen(function* () {
    yield* fs.makeDirectory(path.dirname(cachePath), { recursive: true });
    yield* fs.writeFileString(temp, yield* encodeCacheEntry({ key: snapshot.key, summary }));
    yield* fs.rename(temp, cachePath);
    return true;
  }).pipe(
    Effect.catch((error) =>
      Console.warn(`  pass not cached: ${error.message}`).pipe(Effect.as(false)),
    ),
  );
  if (cachedOk) yield* Console.log("  cache: updated");
  return true;
});

export const checkChangedCommand = Command.make(
  "check-changed",
  {
    ref: Argument.String("ref").pipe(
      Argument.withDescription("Compare against the merge base with this ref."),
      Argument.optional,
    ),
    concurrency: Flag.Int("concurrency").pipe(
      Flag.withDescription(
        "Budget of parallel steps and typecheck workers (also CHECK_CHANGED_CONCURRENCY). Local Windows runs use one step. Elsewhere the default is one per two cores and per 6 GiB of available memory.",
      ),
      Flag.optional,
    ),
    timeout: Flag.Int("timeout").pipe(
      Flag.withDescription(
        "Seconds before a step is killed; also CHECK_CHANGED_TIMEOUT. Defaults to 900.",
      ),
      Flag.optional,
    ),
    compact: Flag.Boolean("compact").pipe(
      Flag.withDescription(
        "Print step output only for failing or timed-out steps, plus the summary and cache status.",
      ),
      Flag.withDefault(false),
    ),
    format: Flag.Boolean("format").pipe(
      Flag.withDescription(
        "Format changed files before running checks (opt-in; default is read-only).",
      ),
      Flag.withDefault(false),
    ),
    noTests: Flag.Boolean("no-tests").pipe(
      Flag.withDescription(
        "Skip the changed files' sibling tests and run every static check, React Compiler coverage included.",
      ),
      Flag.withDefault(false),
    ),
  },
  (input) =>
    checkChanged(input).pipe(
      Effect.catch((message) => Console.error(message).pipe(Effect.as(false))),
      // exitCode, not a failed exit: runMain calls process.exit() on failure, and
      // piped stdout is asynchronous on macOS, so it would cut off step output.
      Effect.flatMap((ok) =>
        Effect.sync(() => {
          if (!ok) process.exitCode = 1;
        }),
      ),
    ),
).pipe(Command.withDescription("Run CI's fast checks for this branch's changes."));

if (import.meta.main) {
  Command.run(checkChangedCommand, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
