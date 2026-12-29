// oxlint-disable effecttsgo/node-builtin-import -- these checks need lstat and raw bytes, which FileSystem does not expose together.
import * as NodeBuffer from "node:buffer";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  assertNoNestedReposOrSubmodules,
  inspectLocalPath,
  inspectPlannedFolder,
  isInside,
  readDisk,
  resolveSafeGitExecutable,
  scrubPathForUntrusted,
  type UntrustedPathError,
  type UntrustedRepoPath,
  validateUntrustedRepoPath,
} from "./untrustedPath.ts";

const MAX_CONFIG_BYTES = 1024 * 1024;
const MAX_POINTER_BYTES = 4096;
const MAX_INCLUDE_DEPTH = 10;
// Git repeats the section name for every key, so a small file can list as a huge one.
const MAX_LISTING_BYTES = 8 * MAX_CONFIG_BYTES;

const REFUSALS = {
  "malformed-pointer": "the Git folder pointer is malformed",
  "too-large": "the Git file is too large",
  "not-text": "the Git file contains NUL bytes or invalid UTF-8",
  changed: "the Git file changed while it was inspected",
  "git-rejected": "git could not list the config file",
  "unsupported-git": "this git ignores the settings that keep a repository from running programs",
  "unsupported-include": "the config includes a path that cannot be checked",
  "cyclic-include": "the config includes itself",
  "include-too-deep": "the config includes are nested too deeply",
  "executable-config": "the config runs a program that cannot be switched off",
  "unsupported-location": "a folder above it has a name that Git's search limit cannot hold",
  "not-managed": "the folder is not a worktree this session made of the checked repository",
  "isolation-not-empty": "the Git isolation folder is not empty",
} as const;
type Refusal = keyof typeof REFUSALS;

export class UntrustedGitConfigError extends Schema.TaggedError<UntrustedGitConfigError>()(
  "UntrustedGitConfigError",
  {
    reason: Schema.Literals(Object.keys(REFUSALS) as ReadonlyArray<Refusal>),
    path: Schema.String,
    /** The refused setting, with `*` in place of the name the repository chose. */
    key: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    const key = this.key === undefined ? "" : ` (${this.key})`;
    return `Refused ${JSON.stringify(this.path)}: ${REFUSALS[this.reason]}${key}.`;
  }
}

const refuse = (reason: Refusal, path: string, key?: string) =>
  new UntrustedGitConfigError({ reason, path, key });

interface GitConfigEntry {
  readonly file: string;
  readonly section: string;
  readonly subsection: string | null;
  readonly key: string;
  readonly value: string;
}

/** `path.join` would collapse `link/..` and hide the link from `inspectLocalPath`. */
const joinUncollapsed = (folder: string, target: string) =>
  NodePath.isAbsolute(target) ? target : `${folder}${NodePath.sep}${target}`;

const lstatIfPresent = (path: string) =>
  readDisk(path, () =>
    NodeFSP.lstat(path).catch((cause: NodeJS.ErrnoException) => {
      if (cause.code === "ENOENT") return null;
      throw cause;
    }),
  );

const readStableFile = Effect.fnUntraced(function* (raw: string, maxBytes: number) {
  const path = yield* inspectLocalPath(raw, "file");
  const before = yield* readDisk(path, () => NodeFSP.lstat(path));
  if (before.size > maxBytes) return yield* refuse("too-large", path);
  const bytes = yield* readDisk(path, () => NodeFSP.readFile(path));
  const after = yield* readDisk(path, () => NodeFSP.lstat(path));
  const stable =
    before.size === after.size && before.mtimeMs === after.mtimeMs && bytes.length === after.size;
  if (!stable) return yield* refuse("changed", path);
  if (bytes.includes(0) || !NodeBuffer.isUtf8(bytes)) return yield* refuse("not-text", path);
  return { path, bytes };
});

/** Takes the target exactly as Git does: trimming it would inspect a different folder. */
const followPointer = Effect.fnUntraced(function* (
  file: string,
  prefix: string,
  expected: "folder" | "file" = "folder",
) {
  const { path, bytes } = yield* readStableFile(file, MAX_POINTER_BYTES);
  const text = bytes.toString("utf8");
  const line = text.replace(/\r?\n$/u, "");
  const target = line.slice(prefix.length);
  if (!line.startsWith(prefix) || target === "" || /[\r\n]/u.test(target))
    return yield* refuse("malformed-pointer", path);
  const raw = joinUncollapsed(NodePath.dirname(path), target);
  return { target: yield* inspectLocalPath(raw, expected), text };
});

/** The Git folder a checkout uses and the one it shares with other worktrees; null without one. */
const resolveGitFolders = Effect.fnUntraced(function* (root: UntrustedRepoPath) {
  const dotGit = NodePath.join(root, ".git");
  const info = yield* lstatIfPresent(dotGit);
  if (info === null) return null;
  const linked = !info.isDirectory();
  const git = linked
    ? yield* followPointer(dotGit, "gitdir: ")
    : { target: yield* inspectLocalPath(dotGit, "folder"), text: "" };
  const pointer = NodePath.join(git.target, "commondir");
  const common = (yield* lstatIfPresent(pointer))
    ? yield* followPointer(pointer, "")
    : { target: git.target, text: "" };
  return { linked, git, common };
});

/**
 * Accepts only a linked worktree of the audited repository inside this server's own worktrees
 * folder. Each side must name the other, so neither a copied pointer nor a planted folder passes.
 */
export const validateManagedWorktree = Effect.fn("untrustedGitConfig.validateManagedWorktree")(
  function* (worktreesDir: string, auditedRepo: UntrustedRepoPath, raw: string) {
    const worktree = yield* validateUntrustedRepoPath(raw);
    const root = yield* validateUntrustedRepoPath(worktreesDir);
    if (worktree === root || !(yield* isInside(root, worktree)))
      return yield* refuse("not-managed", raw);
    const own = yield* resolveGitFolders(worktree);
    const audited = yield* resolveGitFolders(auditedRepo);
    if (
      own === null ||
      audited === null ||
      !own.linked ||
      own.common.target !== audited.common.target ||
      NodePath.dirname(own.git.target) !== NodePath.join(audited.common.target, "worktrees")
    )
      return yield* refuse("not-managed", raw);
    const back = yield* followPointer(NodePath.join(own.git.target, "gitdir"), "", "file");
    if (back.target !== NodePath.join(worktree, ".git")) return yield* refuse("not-managed", raw);
    return worktree;
  },
);

const folderIdentity = (path: string) =>
  readDisk(path, () => NodeFSP.lstat(path, { bigint: true })).pipe(
    Effect.map(({ dev, ino }) => `${dev}:${ino}`),
  );

/** Finds the config files Git starts from. `state` changes when any step would resolve anew. */
const resolveUntrustedGitConfigRoots = Effect.fn("untrustedGitConfig.resolveRoots")(function* (
  repoRoot: UntrustedRepoPath,
) {
  const folders = yield* resolveGitFolders(repoRoot);
  if (folders === null) return { roots: [], state: "" };
  const { git, common } = folders;
  const roots: Array<string> = [];
  for (const folder of new Set([common.target, git.target])) {
    for (const name of ["config", "config.worktree"]) {
      const root = NodePath.join(folder, name);
      if (yield* lstatIfPresent(root)) roots.push(root);
    }
  }
  const identities = yield* Effect.forEach([git.target, common.target], folderIdentity);
  // Pointer files are never empty, and neither they nor paths may contain NUL.
  const steps = [git.text, git.target, common.text, common.target, ...identities, ...roots];
  return { roots, state: steps.join("\0") };
});

interface SafeGit {
  readonly executable: string;
  readonly path: string;
}

/** Runs `git config` outside every repository. Untraced: the calling operation has the span. */
const runGitConfig = Effect.fnUntraced(function* (
  git: SafeGit,
  args: ReadonlyArray<string>,
  input: { readonly stdin?: Uint8Array; readonly env?: Record<string, string> },
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const windows = yield* HostProcess.isWindows;
  const { SystemRoot = "C:\\Windows" } = yield* HostProcess.Environment;
  // Git for Windows cannot open Node's `os.devNull` spelling, `\\.\nul`.
  const nullDevice = windows ? "nul" : "/dev/null";
  const command = ChildProcess.make(git.executable, ["config", ...args], {
    cwd: NodeOS.tmpdir(),
    env: {
      PATH: git.path,
      ...(windows ? { SystemRoot } : {}),
      // Stops Git from reading a repository in or around the temporary folder.
      GIT_DIR: nullDevice,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: nullDevice,
      GIT_TERMINAL_PROMPT: "0",
      GIT_PAGER: "cat",
      ...input.env,
    },
    extendEnv: false,
    stdin: input.stdin === undefined ? "ignore" : Stream.make(input.stdin),
    stderr: "ignore",
  });
  const [output, exitCode] = yield* spawner.spawn(command).pipe(
    Effect.flatMap((child) =>
      Effect.all(
        [
          collectUint8StreamText({ stream: child.stdout, maxBytes: MAX_LISTING_BYTES }),
          child.exitCode,
        ],
        { concurrency: "unbounded" },
      ),
    ),
    Effect.scoped,
    Effect.timeout("15 seconds"),
  );
  return exitCode === 0 && !output.truncated && !output.invalidUtf8 ? output.text : null;
});

/** Git before 2.31 ignores `GIT_CONFIG_COUNT`, which would drop every override without a word. */
const assertGitHonorsConfigEnv = Effect.fn("untrustedGitConfig.assertGitHonorsConfigEnv")(
  function* (git: SafeGit) {
    const value = yield* runGitConfig(git, ["--no-includes", "--get", "t3.envprobe"], {
      env: {
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "t3.envprobe",
        GIT_CONFIG_VALUE_0: "ok",
      },
    }).pipe(
      Effect.mapError(
        (cause) =>
          new UntrustedGitConfigError({ reason: "unsupported-git", path: git.executable, cause }),
      ),
    );
    if (value?.trim() !== "ok") return yield* refuse("unsupported-git", git.executable);
  },
);

/** Git parses the bytes already read: given the path, it could read different ones. */
const listConfigFile = Effect.fn("untrustedGitConfig.listConfigFile")(function* (
  file: string,
  bytes: Uint8Array,
  git: SafeGit,
) {
  const args = ["--file", "-", "--no-includes", "--list", "--null"];
  const listing = yield* runGitConfig(git, args, { stdin: bytes }).pipe(
    Effect.mapError(
      (cause) => new UntrustedGitConfigError({ reason: "git-rejected", path: file, cause }),
    ),
  );
  if (listing === null) return yield* refuse("git-rejected", file);

  const entries: Array<GitConfigEntry> = [];
  for (const record of listing.split("\0").filter(Boolean)) {
    // A key without `=` has no value line and means true.
    const [, name = "", value = "true"] = /^([^\n]*)(?:\n([^]*))?$/u.exec(record) ?? [];
    const first = name.indexOf(".");
    const last = name.lastIndexOf(".");
    if (first <= 0 || last === name.length - 1) return yield* refuse("git-rejected", file);
    entries.push({
      file,
      section: name.slice(0, first).toLowerCase(),
      subsection: first === last ? null : name.slice(first + 1, last),
      key: name.slice(last + 1).toLowerCase(),
      value,
    });
  }
  return entries;
});

const isInclude = ({ section, subsection, key }: GitConfigEntry) =>
  key === "path" && section === (subsection === null ? "include" : "includeif");

const collectUntrustedGitConfigEntries = Effect.fn("untrustedGitConfig.collectEntries")(function* (
  repoRoot: UntrustedRepoPath,
  git: SafeGit,
) {
  const { roots, state } = yield* resolveUntrustedGitConfigRoots(repoRoot);
  const entries: Array<GitConfigEntry> = [];
  const inspected = new Map<string, { readonly bytes: Buffer; readonly includeDepth: number }>();

  /**
   * Returns how many levels of includes are below the file. Untraced: it runs once per include
   * inside this operation's span.
   */
  const inspect = Effect.fnUntraced(function* (
    raw: string,
    includedBy: ReadonlyArray<string>,
  ): Effect.fn.Return<
    number,
    UntrustedPathError | UntrustedGitConfigError,
    ChildProcessSpawner.ChildProcessSpawner
  > {
    const { path, bytes } = yield* readStableFile(raw, MAX_CONFIG_BYTES);
    if (includedBy.includes(path)) return yield* refuse("cyclic-include", path);
    const known = inspected.get(path);
    if (includedBy.length + (known?.includeDepth ?? 0) > MAX_INCLUDE_DEPTH)
      return yield* refuse("include-too-deep", path);
    if (known !== undefined) return known.includeDepth;
    let includeDepth = 0;
    for (const entry of yield* listConfigFile(path, bytes, git)) {
      entries.push(entry);
      if (!isInclude(entry)) continue;
      // Git expands `~` and `%(prefix)`, so the literal path would be the wrong file to check.
      if (entry.value === "" || /^(?:~|%\()/u.test(entry.value))
        return yield* refuse("unsupported-include", path);
      const target = joinUncollapsed(NodePath.dirname(path), entry.value);
      includeDepth = Math.max(includeDepth, 1 + (yield* inspect(target, [...includedBy, path])));
    }
    inspected.set(path, { bytes, includeDepth });
    return includeDepth;
  });
  for (const root of roots) yield* inspect(root, []);

  const current = yield* resolveUntrustedGitConfigRoots(repoRoot);
  if (current.state !== state) return yield* refuse("changed", NodePath.join(repoRoot, ".git"));
  for (const [path, before] of inspected) {
    const { bytes } = yield* readStableFile(path, MAX_CONFIG_BYTES);
    if (!bytes.equals(before.bytes)) return yield* refuse("changed", path);
  }
  return entries;
});

const EXECUTABLE_KEYS = new Set([
  "diff.external",
  "core.pager",
  "core.editor",
  "core.sshcommand",
  "core.askpass",
  "core.alternaterefscommand",
  "core.gitproxy",
  "sequence.editor",
  "gpg.program",
  "gpg.ssh.program",
  "gpg.ssh.defaultkeycommand",
  "gpg.x509.program",
  "diff.*.command",
  "diff.*.textconv",
  "merge.*.driver",
  "remote.*.uploadpack",
  "remote.*.receivepack",
]);

const NEUTRALIZED = [
  {
    section: "filter",
    keys: ["clean", "smudge", "process", "required"],
    overrides: { clean: "", smudge: "", process: "", required: "false" },
  },
  {
    section: "hook",
    keys: ["command", "event", "enabled"],
    overrides: { event: "", command: "" },
  },
  { section: "credential", keys: ["helper"], overrides: { helper: "" } },
] as const;

/** Refuses settings that run programs, or returns the overrides that switch them off. */
const classifyUntrustedGitConfigEntries = Effect.fnUntraced(function* (
  entries: ReadonlyArray<GitConfigEntry>,
) {
  for (const { file, section, subsection, key, value } of entries) {
    const names =
      subsection === null
        ? [`${section}.${key}`]
        : [`${section}.${subsection.toLowerCase()}.${key}`, `${section}.*.${key}`];
    const refused = names.find((name) => EXECUTABLE_KEYS.has(name));
    if (refused !== undefined) return yield* refuse("executable-config", file, refused);
    // Also covers the newer `alias.<name>.command` spelling.
    if (section === "alias" && value.trimStart().startsWith("!"))
      return yield* refuse("executable-config", file, "alias.*");
  }
  return NEUTRALIZED.flatMap(({ section, keys, overrides }) => {
    const names = entries.flatMap((entry) =>
      entry.section === section && keys.some((key) => key === entry.key)
        ? (entry.subsection ?? [])
        : [],
    );
    return [...new Set(names)]
      .toSorted()
      .flatMap((name) =>
        Object.entries(overrides).map(([key, value]) => [`${section}.${name}.${key}`, value]),
      );
  });
});

const prepareUntrustedGitIsolationDir = Effect.fn("untrustedGitConfig.prepareIsolationDir")(
  function* (isolationDir: string) {
    const rawHooks = NodePath.join(isolationDir, "git-empty-hooks");
    const rawConfig = NodePath.join(isolationDir, "git-empty-config");
    // Before creating anything: this also checks every folder above it.
    yield* inspectPlannedFolder(rawHooks);
    yield* readDisk(rawHooks, () => NodeFSP.mkdir(rawHooks, { recursive: true }));
    const hooksDir = yield* inspectLocalPath(rawHooks, "folder");
    if (!(yield* lstatIfPresent(rawConfig)))
      yield* readDisk(rawConfig, () => NodeFSP.writeFile(rawConfig, "", { flag: "wx" }));
    const globalConfig = yield* inspectLocalPath(rawConfig, "file");
    const hooks = yield* readDisk(hooksDir, () => NodeFSP.readdir(hooksDir));
    if (hooks.length > 0) return yield* refuse("isolation-not-empty", hooksDir);
    const { size } = yield* readDisk(globalConfig, () => NodeFSP.lstat(globalConfig));
    if (size > 0) return yield* refuse("isolation-not-empty", globalConfig);
    return { hooksDir, globalConfig };
  },
);

/**
 * Without its own `.git`, Git would search the folders above for a repository nobody audited.
 * Null at a drive or filesystem root, which has nothing above it.
 */
const resolveGitCeiling = Effect.fnUntraced(function* (repoRoot: UntrustedRepoPath) {
  const parent = NodePath.dirname(repoRoot);
  // Git splits the list at the delimiter and has no way to escape it.
  if (parent.includes(NodePath.delimiter)) return yield* refuse("unsupported-location", repoRoot);
  return parent === repoRoot ? null : parent;
});

const buildSafeGitEnv = (
  ceiling: string | null,
  isolation: { readonly hooksDir: string; readonly globalConfig: string },
  overrides: ReadonlyArray<ReadonlyArray<string>>,
): Record<string, string> => {
  const pairs = [
    ["core.fsmonitor", "false"],
    ["core.hooksPath", isolation.hooksDir],
    ["protocol.ext.allow", "never"],
    ["protocol.git.allow", "never"],
    ["submodule.recurse", "false"],
    ["fetch.recursesubmodules", "false"],
    ["credential.helper", ""],
    ["safe.bareRepository", "explicit"],
    ...overrides,
  ];
  return {
    GIT_CONFIG_GLOBAL: isolation.globalConfig,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ALLOW_PROTOCOL: "file:http:https:ssh",
    ...(ceiling === null ? {} : { GIT_CEILING_DIRECTORIES: ceiling }),
    GIT_CONFIG_COUNT: String(pairs.length),
    ...Object.fromEntries(
      pairs.flatMap(([key = "", value = ""], index) => [
        [`GIT_CONFIG_KEY_${index}`, key],
        [`GIT_CONFIG_VALUE_${index}`, value],
      ]),
    ),
  };
};

/**
 * The one check to run before opening an untrusted folder. `gitEnv` belongs in the environment of
 * every process that may run Git there, with `path` as its PATH and no inherited `GIT_*` values.
 */
export const auditUntrustedRepo = Effect.fn("untrustedGitConfig.auditRepo")(function* (input: {
  readonly rawRepoPath: string;
  readonly rawPath: string;
  readonly isolationDir: string;
}) {
  const repoRoot = yield* validateUntrustedRepoPath(input.rawRepoPath);
  const ceiling = yield* resolveGitCeiling(repoRoot);
  yield* assertNoNestedReposOrSubmodules(repoRoot);
  const path = yield* scrubPathForUntrusted(input.rawPath, repoRoot);
  const executable = yield* resolveSafeGitExecutable(path, repoRoot);
  yield* assertGitHonorsConfigEnv({ executable, path });
  const entries = yield* collectUntrustedGitConfigEntries(repoRoot, { executable, path });
  const overrides = yield* classifyUntrustedGitConfigEntries(entries);
  const isolation = yield* prepareUntrustedGitIsolationDir(input.isolationDir);
  const gitEnv = buildSafeGitEnv(ceiling, isolation, overrides);
  return { repoRoot, path, gitExecutable: executable, gitEnv };
});
