// oxlint-disable effecttsgo/node-builtin-import -- the fixtures need junctions and the host's PATH delimiter.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import {
  assertNoNestedReposOrSubmodules,
  isInside,
  resolveSafeGitExecutable,
  scrubPathForUntrusted,
  validateUntrustedRepoPath,
  WindowsPathProbe,
} from "./untrustedPath.ts";

const windowsWith = (drive: number | null, attributes: number | null = 0x10) =>
  Layer.mergeAll(
    Layer.succeed(HostProcess.Platform, "win32"),
    Layer.succeed(WindowsPathProbe, { driveType: () => drive, fileAttributes: () => attributes }),
  );

const refusalOf = <A, E extends { readonly reason: string }>(effect: Effect.Effect<A, E>) =>
  Effect.map(Effect.flip(effect), (error) => error.reason);

const makeTempFolder = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "untrusted-path-" }));
});

const makeFolder = (...segments: ReadonlyArray<string>) => {
  const folder = NodePath.join(...segments);
  return Effect.promise(() => NodeFSP.mkdir(folder, { recursive: true }).then(() => folder));
};

const link = (target: string, path: string) =>
  Effect.promise(() => NodeFSP.symlink(target, path, "junction"));

describe("untrustedPath", () => {
  it.effect("tells folders apart by case, as a case-sensitive volume does", () =>
    Effect.gen(function* () {
      for (const [platform, root, sibling, below] of [
        ["win32", "C:\\b\\worktrees", "C:\\b\\Worktrees\\x", "C:\\b\\worktrees\\x"],
        ["darwin", "/b/worktrees", "/b/Worktrees/x", "/b/worktrees/x"],
        ["darwin", "/b/worktrees", "/b/worktrees-old", "/b/worktrees"],
        ["win32", "C:\\", "D:\\x", "C:\\x"],
      ] as const) {
        const inside = (folder: string) =>
          Effect.provideService(isInside(root, folder), HostProcess.Platform, platform);
        expect(yield* inside(sibling), sibling).toBe(false);
        expect(yield* inside(below), below).toBe(true);
      }
    }),
  );

  it.effect("refuses Windows paths by their spelling", () =>
    Effect.gen(function* () {
      const cases = {
        " ": "empty",
        "C:\\a\0b": "control-character",
        "C:\\a\r\nb": "control-character",
        "\\\\server\\share": "unc-or-device",
        "//server/share": "unc-or-device",
        "\\\\?\\C:\\repo": "unc-or-device",
        "C:repo": "drive-relative",
        "\\repo": "drive-relative",
        "C:\\repo:stream": "alternate-data-stream",
        "C:\\repo.\\src": "trailing-dot-or-space",
        "C:\\repo \\src": "trailing-dot-or-space",
        "C:\\NUL": "reserved-name",
        "C:\\com1.txt\\src": "reserved-name",
      };
      const reasons = yield* Effect.forEach(Object.keys(cases), (path) =>
        refusalOf(validateUntrustedRepoPath(path)),
      );
      expect(reasons).toEqual(Object.values(cases));
    }).pipe(Effect.provide(windowsWith(3))),
  );

  it.effect("refuses remote or unknown drives, reparse points and unknown attributes", () =>
    Effect.gen(function* () {
      const refusal = (driveType: number | null, attributes?: number | null) =>
        refusalOf(validateUntrustedRepoPath("Z:\\repo")).pipe(
          Effect.provide(windowsWith(driveType, attributes)),
        );
      expect(yield* refusal(4)).toBe("network-drive");
      expect(yield* refusal(null)).toBe("indeterminate");
      expect(yield* refusal(0)).toBe("indeterminate");
      expect(yield* refusal(3, 0x410)).toBe("reparse-point");
      expect(yield* refusal(3, null)).toBe("indeterminate");
    }),
  );

  it.effect("accepts a real local folder but not through a link", () =>
    Effect.gen(function* () {
      const root = yield* makeTempFolder;
      const repo = yield* makeFolder(root, "real", "repo");
      expect(yield* validateUntrustedRepoPath(repo)).toBe(repo);
      if (yield* HostProcess.isWindows) {
        const onRemovable = validateUntrustedRepoPath(repo).pipe(Effect.provide(windowsWith(2)));
        expect(yield* onRemovable).toBe(repo);
      }
      expect(yield* validateUntrustedRepoPath(`${repo}/..`)).toBe(NodePath.join(root, "real"));
      const linked = NodePath.join(root, "link");
      yield* link(NodePath.join(root, "real"), linked);
      expect(yield* refusalOf(validateUntrustedRepoPath(`${linked}/repo`))).toBe("reparse-point");
      expect(yield* refusalOf(validateUntrustedRepoPath(`${linked}/..`))).toBe("reparse-point");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses nested repositories and checked-out submodules", () =>
    Effect.gen(function* () {
      const root = yield* makeTempFolder;
      yield* makeFolder(root, "outside", ".git");
      yield* makeFolder(root, "repo", ".git", "evil");
      const source = yield* makeFolder(root, "repo", "src", "deep");
      const repo = yield* validateUntrustedRepoPath(NodePath.join(root, "repo"));
      yield* link(NodePath.join(root, "outside"), NodePath.join(source, "linked"));
      yield* assertNoNestedReposOrSubmodules(repo);

      const refusalWith = Effect.fnUntraced(function* (
        entry: string,
        make: () => Promise<unknown>,
      ) {
        yield* Effect.promise(make);
        const reason = yield* refusalOf(assertNoNestedReposOrSubmodules(repo));
        yield* Effect.promise(() => NodeFSP.rm(entry, { recursive: true }));
        return reason;
      });
      const nested = NodePath.join(source, ".git");
      const hidden = NodePath.join(repo, ".git", "evil", ".git");
      const submodule = () => NodeFSP.writeFile(nested, "gitdir: ../../.git/modules/deep");
      expect(yield* refusalWith(nested, () => NodeFSP.mkdir(nested))).toBe("nested-repository");
      expect(yield* refusalWith(nested, submodule)).toBe("nested-repository");
      expect(yield* refusalWith(hidden, () => NodeFSP.mkdir(hidden))).toBe("nested-repository");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("resolves git only from safe PATH folders outside the repository", () =>
    Effect.gen(function* () {
      const root = yield* makeTempFolder;
      const windowsHost = yield* HostProcess.isWindows;
      const gitName = windowsHost ? "git.exe" : "git";
      const makeBin = Effect.fnUntraced(function* (...segments: ReadonlyArray<string>) {
        const bin = yield* makeFolder(root, ...segments);
        const file = NodePath.join(bin, gitName);
        yield* Effect.promise(() => NodeFSP.writeFile(file, "", { mode: 0o755 }));
        return bin;
      });
      const inRepo = yield* makeBin("repo", "bin");
      const safe = yield* makeBin("safe");
      // Shares the repository's name as a prefix without being inside it.
      const sibling = yield* makeFolder(root, "repo-tools");
      const linked = NodePath.join(root, "linked");
      yield* link(safe, linked);
      const repo = yield* validateUntrustedRepoPath(NodePath.join(root, "repo"));

      const unsafe = ["", ".", "bin", linked, `${linked}/..`, repo, inRepo, `${root}/missing`];
      if (windowsHost) unsafe.push(inRepo.toUpperCase(), "\\Windows", "\\\\server\\share");
      const join = (entries: ReadonlyArray<string>) => entries.join(NodePath.delimiter);
      const path = join([...unsafe, sibling, safe]);
      expect(yield* scrubPathForUntrusted(path, repo)).toBe(join([sibling, safe]));
      expect(yield* resolveSafeGitExecutable(path, repo)).toBe(NodePath.join(safe, gitName));
      const withoutGit = resolveSafeGitExecutable(join([...unsafe, sibling]), repo);
      expect(yield* refusalOf(withoutGit)).toBe("git-not-found");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
