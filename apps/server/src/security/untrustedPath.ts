// oxlint-disable effecttsgo/node-builtin-import -- these checks need lstat, which FileSystem does not expose, and path rules for the injected platform.
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const REFUSALS = {
  empty: "the path is empty",
  "control-character": "the path contains control characters",
  "unc-or-device": "UNC, network and device paths are not allowed",
  "drive-relative": "the path depends on the current drive or its current folder",
  "alternate-data-stream": "the path contains a colon or an alternate data stream",
  "trailing-dot-or-space": "a path segment ends with a dot or a space",
  "reserved-name": "the path uses a reserved Windows device name",
  "invalid-character": "the path contains characters Windows does not allow",
  "network-drive": "the path is on a mapped network drive",
  "reparse-point": "the path goes through a symlink, junction or reparse point",
  indeterminate: "Windows could not report the drive type or file attributes",
  "wrong-type": "the path is not the expected kind of file or folder",
  "nested-repository": "the folder contains a nested repository or checked-out submodule",
  "git-not-found": "no safe git executable is on the scrubbed PATH",
  unreadable: "the path could not be read",
} as const;
type Refusal = keyof typeof REFUSALS;

export class UntrustedPathError extends Schema.TaggedError<UntrustedPathError>()(
  "UntrustedPathError",
  {
    reason: Schema.Literals(Object.keys(REFUSALS) as ReadonlyArray<Refusal>),
    path: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Refused ${JSON.stringify(this.path)}: ${REFUSALS[this.reason]}.`;
  }
}

/** A canonical local folder that passed `validateUntrustedRepoPath`. */
export const UntrustedRepoPath = Schema.String.pipe(Schema.brand("UntrustedRepoPath"));
export type UntrustedRepoPath = typeof UntrustedRepoPath.Type;

// GetDriveTypeW: 0 is DRIVE_UNKNOWN.
const DRIVE_NO_ROOT_DIR = 1;
const DRIVE_REMOTE = 4;
const INVALID_FILE_ATTRIBUTES = 0xffffffff;
const FILE_ATTRIBUTE_REPARSE_POINT = 0x400;
const KERNEL32 = "t3-untrusted-path-kernel32";

// A single-executable server resolves packages on disk only through `require`.
const requireForFfi = NodeModule.createRequire(import.meta.url);

/** Win32 lookups; null means the answer is unknown, which every caller refuses. */
export interface WindowsPathProbe {
  readonly driveType: (root: string) => number | null;
  readonly fileAttributes: (path: string) => number | null;
}

const queryKernel32 = (funcName: string, path: string): number | null => {
  try {
    const { DataType, load, open } = requireForFfi("ffi-rs") as typeof import("ffi-rs");
    open({ library: KERNEL32, path: "kernel32.dll" });
    const value = load({
      library: KERNEL32,
      funcName,
      retType: DataType.U32,
      paramsType: [DataType.U8Array],
      paramsValue: [Buffer.from(`${path}\0`, "utf16le")],
    }) as number;
    return value >>> 0;
  } catch {
    return null;
  }
};

export const WindowsPathProbe = Context.Reference<WindowsPathProbe>(
  "t3/security/untrustedPath/WindowsPathProbe",
  {
    defaultValue: () => ({
      driveType: (root) => queryKernel32("GetDriveTypeW", root),
      fileAttributes: (path) => {
        // The namespaced form is not cut at MAX_PATH and keeps the name exactly as given.
        const value = queryKernel32("GetFileAttributesW", NodePath.win32.toNamespacedPath(path));
        return value === INVALID_FILE_ATTRIBUTES ? null : value;
      },
    }),
  },
);

const refuse = (reason: Refusal, path: string) => new UntrustedPathError({ reason, path });

export const readDisk = <A>(path: string, read: () => Promise<A>) =>
  Effect.tryPromise({
    try: read,
    catch: (cause) => new UntrustedPathError({ reason: "unreadable", path, cause }),
  });

const RESERVED_NAME = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[1-9¹²³]) *(?:\.|$)/iu;

const lexicalRefusal = (path: string, windows: boolean): Refusal | null => {
  if (/\p{Cc}/u.test(path)) return "control-character";
  if (path.trim() === "") return "empty";
  if (/^\s*[\\/]{2}/u.test(path)) return "unc-or-device";
  const afterDrive = path.replace(/^[a-z]:/iu, "");
  const rooted = /^[\\/]/u.test(afterDrive);
  if (afterDrive === path ? windows && rooted : !rooted) return "drive-relative";
  if (afterDrive.includes(":")) return "alternate-data-stream";
  for (const segment of afterDrive.split(/[\\/]/u)) {
    if (segment === "." || segment === "..") continue;
    if (/[. ]$/u.test(segment)) return "trailing-dot-or-space";
    if (windows && RESERVED_NAME.test(segment)) return "reserved-name";
    if (windows && /[*?"<>|]/u.test(segment)) return "invalid-character";
  }
  return null;
};

const hostPath = (windows: boolean) => (windows ? NodePath.win32 : NodePath.posix);

const refuseReparsePoint = Effect.fnUntraced(function* (path: string) {
  // Node's lstat reports cloud placeholders and volume mount points as ordinary folders, so
  // Windows is asked for the attribute itself.
  const attributes = (yield* HostProcess.isWindows)
    ? (yield* WindowsPathProbe).fileAttributes(path)
    : (yield* readDisk(path, () => NodeFSP.lstat(path))).isSymbolicLink()
      ? FILE_ATTRIBUTE_REPARSE_POINT
      : 0;
  if (attributes === null) return yield* refuse("indeterminate", path);
  if ((attributes & FILE_ATTRIBUTE_REPARSE_POINT) !== 0)
    return yield* refuse("reparse-point", path);
});

/** Checks every component from the root down and returns the canonical spelling of the path. */
export const inspectLocalPath = Effect.fnUntraced(function* (
  raw: string,
  expected: "folder" | "file",
) {
  const windows = yield* HostProcess.isWindows;
  const probe = yield* WindowsPathProbe;
  const path = hostPath(windows);
  // Every folder the raw path visits is checked: collapsing `link/..` first would hide the link.
  const unresolved = path.isAbsolute(raw) ? raw : `${path.resolve()}${path.sep}${raw}`;
  let absolute = path.parse(unresolved).root;
  const visited = [absolute];
  for (const segment of unresolved.slice(absolute.length).split(windows ? /[\\/]/u : "/")) {
    if (segment === "" || segment === ".") continue;
    absolute = segment === ".." ? path.dirname(absolute) : path.join(absolute, segment);
    visited.push(absolute);
  }
  const localRefusal = (candidate: string): Refusal | null => {
    const refusal = lexicalRefusal(candidate, windows);
    if (refusal !== null || !windows) return refusal;
    const driveType = probe.driveType(path.parse(candidate).root);
    if (driveType === DRIVE_REMOTE) return "network-drive";
    return driveType === null || driveType <= DRIVE_NO_ROOT_DIR ? "indeterminate" : null;
  };
  const refusal = lexicalRefusal(raw, windows) ?? localRefusal(absolute);
  if (refusal !== null) return yield* refuse(refusal, raw);

  yield* Effect.forEach(visited, refuseReparsePoint, { discard: true });
  const info = yield* readDisk(raw, () => NodeFSP.lstat(absolute));
  const matches = expected === "folder" ? info.isDirectory() : info.isFile();
  if (!matches) return yield* refuse("wrong-type", raw);
  // Short 8.3 names and `subst` drives are aliases without a reparse point.
  const canonical = yield* readDisk(raw, () => NodeFSP.realpath(absolute));
  const canonicalRefusal = localRefusal(canonical);
  return canonicalRefusal === null ? canonical : yield* refuse(canonicalRefusal, raw);
});

/**
 * Whether `folder` is `root` or below it. Both are canonical, so they are compared as written:
 * `path.win32.relative` ignores case, which a case-sensitive volume does not.
 */
export const isInside = Effect.fnUntraced(function* (root: string, folder: string) {
  const { sep } = hostPath(yield* HostProcess.isWindows);
  return folder === root || folder.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
});

/**
 * Whether a canonical folder may be on PATH: outside the repository, whose files would otherwise
 * run as commands, and still one entry once PATH is split.
 */
export const mayBeOnPath = Effect.fnUntraced(function* (
  folder: string,
  repoRoot: UntrustedRepoPath,
) {
  const platform = yield* HostProcess.Platform;
  // Ignoring case can only leave out more folders here.
  const fold = (value: string) => (platform === "linux" ? value : value.toLowerCase());
  if (folder.includes(hostPath(platform === "win32").delimiter)) return false;
  return !(yield* isInside(fold(repoRoot), fold(folder)));
});

/**
 * Checks a folder that may not exist yet: its spelling first, then every part already on disk.
 * Only reads, and returns the canonical path the folder will have.
 */
export const inspectPlannedFolder = Effect.fn("untrustedPath.inspectPlannedFolder")(function* (
  raw: string,
) {
  const windows = yield* HostProcess.isWindows;
  const path = hostPath(windows);
  const refusal = lexicalRefusal(raw, windows);
  if (refusal !== null) return yield* refuse(refusal, raw);
  const { root } = path.parse(raw);
  let existing = yield* inspectLocalPath(root, "folder");
  const segments = raw.slice(root.length).split(path.sep).filter(Boolean);
  for (const [index, segment] of segments.entries()) {
    const next = path.join(existing, segment);
    const present = yield* readDisk(next, () =>
      NodeFSP.lstat(next).then(
        () => true,
        (cause: NodeJS.ErrnoException) => {
          if (cause.code === "ENOENT") return false;
          throw cause;
        },
      ),
    );
    if (!present) return path.join(existing, ...segments.slice(index));
    existing = yield* inspectLocalPath(next, "folder");
  }
  return existing;
});

/** Accepts only an existing folder on a local drive with no link anywhere in its ancestry. */
export const validateUntrustedRepoPath = Effect.fn("untrustedPath.validateRepoPath")(function* (
  raw: string,
) {
  return UntrustedRepoPath.make(yield* inspectLocalPath(raw, "folder"));
});

/**
 * Refuses a `.git` entry of any kind below the root's own. The root's `.git` is walked too: a
 * `.gitmodules` path may name a repository hidden inside it. Links are never followed.
 */
export const assertNoNestedReposOrSubmodules = Effect.fn("untrustedPath.assertNoNestedRepos")(
  function* (repoRoot: UntrustedRepoPath) {
    // Untraced: it runs once per folder inside this operation's span.
    const scanFolder = Effect.fnUntraced(function* (folder: string) {
      const entries = yield* readDisk(folder, () =>
        NodeFSP.readdir(folder, { withFileTypes: true }),
      );
      const children: Array<string> = [];
      for (const entry of entries) {
        const child = NodePath.join(folder, entry.name);
        // HFS+ ignores format characters in names, and Windows and macOS ignore case.
        const name = entry.name.replace(/\p{Cf}/gu, "").toLowerCase();
        if (name === ".git" && folder !== repoRoot)
          return yield* refuse("nested-repository", child);
        if (entry.isFile()) continue;
        if (!(yield* readDisk(child, () => NodeFSP.lstat(child))).isDirectory()) continue;
        yield* refuseReparsePoint(child);
        children.push(child);
      }
      return children;
    });
    let pending: ReadonlyArray<string> = [repoRoot];
    while (pending.length > 0) {
      pending = (yield* Effect.forEach(pending, scanFolder, { concurrency: 8 })).flat();
    }
  },
);

/** Keeps only the PATH folders that pass every path check and are outside the repository. */
export const scrubPathForUntrusted = Effect.fn("untrustedPath.scrubPath")(function* (
  rawPath: string,
  repoRoot: UntrustedRepoPath,
) {
  const windows = yield* HostProcess.isWindows;
  const path = hostPath(windows);
  const entries = rawPath
    .split(path.delimiter)
    .filter((entry) => (windows ? /^[a-z]:[\\/]/iu.test(entry) : path.isAbsolute(entry)));
  const folders = yield* Effect.forEach(entries, (entry) =>
    inspectLocalPath(entry, "folder").pipe(
      Effect.flatMap((folder) =>
        Effect.map(mayBeOnPath(folder, repoRoot), (allowed) => (allowed ? folder : null)),
      ),
      Effect.orElseSucceed(() => null),
    ),
  );
  return folders.filter((folder) => folder !== null).join(path.delimiter);
});

/** The first `name` in a scrubbed PATH that is a program and not a link, or null. */
export const findSafeExecutable = Effect.fn("untrustedPath.findExecutable")(function* (
  scrubbedPath: string,
  name: string,
) {
  const windows = yield* HostProcess.isWindows;
  const path = hostPath(windows);
  for (const folder of scrubbedPath.split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(folder, windows ? `${name}.exe` : name);
    const executable = yield* inspectLocalPath(candidate, "file").pipe(
      Effect.tap((file) => readDisk(file, () => NodeFSP.access(file, NodeFSP.constants.X_OK))),
      Effect.orElseSucceed(() => null),
    );
    if (executable !== null) return executable;
  }
  return null;
});

/** Finds `git` on the scrubbed PATH, skipping links, and fails when no safe one exists. */
export const resolveSafeGitExecutable = Effect.fn("untrustedPath.resolveGit")(function* (
  rawPath: string,
  repoRoot: UntrustedRepoPath,
) {
  const executable = yield* findSafeExecutable(
    yield* scrubPathForUntrusted(rawPath, repoRoot),
    "git",
  );
  return executable ?? (yield* refuse("git-not-found", "git"));
});
