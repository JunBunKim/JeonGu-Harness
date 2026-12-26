import { trimAsciiWhitespace } from "@t3tools/contracts/baseSchemas";

export function parseRemoteNamesInGitOrder(stdout: string): ReadonlyArray<string> {
  const remoteNames: Array<string> = [];
  for (const line of stdout.split("\n")) {
    const remoteName = trimAsciiWhitespace(line);
    if (remoteName.length > 0) {
      remoteNames.push(remoteName);
    }
  }
  return remoteNames;
}

export function parseRemoteNames(stdout: string): ReadonlyArray<string> {
  return parseRemoteNamesInGitOrder(stdout).toSorted((a, b) => b.length - a.length);
}

export const READ_PUSH_URLS_ARGS = ["config", "-z", "--get-regexp", "^remote\\..*\\.pushurl$"];

const SWITCHED_OFF_PUSH_URLS = new Set(["disabled", "no_push", "no-push", "/dev/null"]);

/**
 * Remotes whose own push addresses are all switched off, from `git config -z` rows. Such a remote
 * is a read-only copy: a local branch is not its branch just because the names match.
 */
export function parseReadOnlyRemoteNames(config: string): ReadonlySet<string> {
  const readOnly = new Map<string, boolean>();
  for (const [, name = "", url = ""] of config.matchAll(
    /(?<=^|\0)remote\.([^\0\n]+)\.pushurl\n([^\0]*)/g,
  )) {
    const off = SWITCHED_OFF_PUSH_URLS.has(url.toLowerCase());
    readOnly.set(name, off && readOnly.get(name) !== false);
  }
  return new Set([...readOnly.keys()].filter((name) => readOnly.get(name)));
}

export function parseRemoteRefWithRemoteNames(
  ref: string,
  remoteNames: ReadonlyArray<string>,
): { remoteRef: string; remoteName: string; branchName: string } | null {
  const trimmedRef = trimAsciiWhitespace(ref);
  if (trimmedRef.length === 0) {
    return null;
  }

  for (const remoteName of remoteNames) {
    const remotePrefix = `${remoteName}/`;
    if (!trimmedRef.startsWith(remotePrefix)) {
      continue;
    }
    const branchName = trimmedRef.slice(remotePrefix.length);
    if (branchName.length === 0) {
      return null;
    }
    return {
      remoteRef: trimmedRef,
      remoteName,
      branchName,
    };
  }

  return null;
}

export function extractBranchNameFromRemoteRef(
  ref: string,
  options?: {
    remoteName?: string | null;
    remoteNames?: ReadonlyArray<string>;
  },
): string {
  const normalized = trimAsciiWhitespace(ref);
  if (normalized.length === 0) {
    return "";
  }

  if (normalized.startsWith("refs/remotes/")) {
    return extractBranchNameFromRemoteRef(normalized.slice("refs/remotes/".length), options);
  }

  const remoteNames = options?.remoteName ? [options.remoteName] : (options?.remoteNames ?? []);
  const parsedRemoteRef = parseRemoteRefWithRemoteNames(normalized, remoteNames);
  if (parsedRemoteRef) {
    return parsedRemoteRef.branchName;
  }

  const firstSlash = normalized.indexOf("/");
  if (firstSlash === -1) {
    return normalized;
  }
  return normalized.slice(firstSlash + 1);
}
