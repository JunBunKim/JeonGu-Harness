// oxlint-disable effecttsgo/node-builtin-import -- Vite bundles this config helper before workspace dependencies can resolve.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

const TEST_FILE = /\.(test|spec|story)\.[cm]?[jt]sx?$/;

/**
 * Repo-relative paths of the test files a `vitest run` command line names, or undefined
 * unless every filter is an existing test file. Configs use it to set up only the
 * projects that own those files; undefined keeps every project.
 */
export async function cliTestFiles(argv = process.argv, cwd = process.cwd()) {
  const vitest = argv.findIndex((arg) => /[\\/]vitest(\.mjs)?$/.test(arg));
  if (vitest === -1 || argv[vitest + 1] !== "run") return undefined;
  // Loaded only for test runs so dev servers and builds skip it.
  const { parseCLI } = await import("vite-plus/test/node");
  const { filter, options } = parseCLI(["vitest", ...argv.slice(vitest + 1)]);
  if (options.root !== undefined || filter.length === 0) return undefined;
  const repoRoot = NodePath.resolve(import.meta.dirname, "../..");
  const files: string[] = [];
  for (const arg of filter) {
    const file = NodePath.resolve(cwd, arg.replace(/:\d+$/, ""));
    if (!TEST_FILE.test(file)) return undefined;
    files.push(file);
  }
  // Bound outstanding filesystem requests even when the entire suite is passed by name.
  for (let index = 0; index < files.length; index += 16) {
    const batch = files.slice(index, index + 16);
    const stats = await Promise.all(batch.map((file) => NodeFSP.stat(file).catch(() => undefined)));
    if (stats.some((info) => !info?.isFile())) return undefined;
  }
  return files.map((file) => NodePath.relative(repoRoot, file).replaceAll("\\", "/"));
}

/** The server test files a `vitest run` command line selects, when it selects several and no test name. */
export async function severalServerTests(argv = process.argv, cwd = process.cwd()) {
  const vitest = argv.findIndex((arg) => /[\\/]vitest(\.mjs)?$/.test(arg));
  if (vitest === -1 || (argv[vitest + 1] !== "run" && !argv.includes("--run"))) return undefined;
  const { parseCLI } = await import("vite-plus/test/node");
  const { filter, options } = parseCLI(["vitest", ...argv.slice(vitest + 1)]);
  if (filter.length === 0 || options.testNamePattern !== undefined) return undefined;
  const repoRoot = NodePath.resolve(import.meta.dirname, "../..");
  const listed = NodeChildProcess.execFileSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "apps/server"],
    { cwd: repoRoot, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  ).split("\0");
  const tests = new Set(listed.filter((file) => TEST_FILE.test(file)));
  // A path selects itself, a folder its tests, and any other text every path that contains it.
  const selects = filter.map((arg) => {
    const text = arg.replace(/:\d+$/, "").replaceAll("\\", "/").replace(/^\.\//, "");
    const path = NodePath.relative(repoRoot, NodePath.resolve(cwd, text)).replaceAll("\\", "/");
    return tests.has(path)
      ? (file: string) => file === path
      : (file: string) => file.startsWith(`${path}/`) || file.includes(text);
  });
  const selected = [...tests].filter((file) => selects.some((select) => select(file)));
  return selected.length > 1 ? selected : undefined;
}
