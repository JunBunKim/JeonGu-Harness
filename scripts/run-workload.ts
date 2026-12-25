// oxlint-disable effecttsgo/node-builtin-import -- Thin bootstrap dispatches the existing local tools before the workspace is prepared.
import * as NodeChildProcess from "node:child_process";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { enterWorkload } from "./lib/windows-workload.ts";

async function run(binary: string, args: string[]) {
  const proc = NodeChildProcess.spawn(process.execPath, [binary, ...args], {
    stdio: "inherit",
    windowsHide: true,
  });
  return new Promise<number>((resolve, reject) => {
    proc.once("error", reject);
    proc.once("exit", (status, signal) => {
      if (status === null) reject(new Error("Workspace tool stopped by " + signal));
      else resolve(status);
    });
  });
}

// `astro check` covers apps/marketing, whose workspace dependencies are apps/docs and packages/shared.
export function shouldCheckMarketing(args: readonly string[], root: string, cwd = root) {
  const separator = args.indexOf("--");
  const options = separator === -1 ? args : args.slice(0, separator);
  const paths = options.filter((arg) => !arg.startsWith("-"));
  if (separator !== -1) paths.push(...args.slice(separator + 1));
  if (paths.length === 0) return true;
  return paths.some((arg) => {
    const path = NodePath.relative(root, NodePath.resolve(cwd, arg)).replaceAll("\\", "/");
    // Outside the root, or the root, a root-level file, or a whole top-level directory.
    if (path.startsWith("../") || NodePath.isAbsolute(path) || !path.includes("/")) return true;
    return /^(?:apps\/marketing|apps\/docs|packages\/shared)(?:\/|$)/i.test(path);
  });
}

export async function runRoot(kind: "check" | "build", args: string[]) {
  const budget = await enterWorkload(kind);
  const vp = NodeURL.fileURLToPath(import.meta.resolve("vite-plus/bin"));
  if (kind === "build") {
    budget?.begin("build", args);
    return run(vp, [
      "run",
      // oxlint-disable-next-line t3code/no-global-process-runtime -- This bootstrap runs before the workspace runtime loads.
      ...(NodeOS.platform() === "win32" && !process.env.CI ? ["--concurrency-limit", "1"] : []),
      "--filter",
      "./apps/*",
      "build",
      ...args,
    ]);
  }
  const root = NodePath.resolve(import.meta.dirname, "..");
  if (shouldCheckMarketing(args, root, process.cwd())) {
    const step = ["run", "--filter", "@t3tools/marketing", "typecheck"];
    budget?.begin("large", step);
    const status = await run(vp, step);
    if (status !== 0) return status;
  }
  budget?.begin(args.length ? "check" : "large", args);
  const tsgo = NodeURL.fileURLToPath(
    new URL("dist/effect-tsgo.cjs", import.meta.resolve("@effect/tsgo/package.json")),
  );
  return run(tsgo, ["vp", "check", ...args]);
}
if (import.meta.main) {
  const [kind, ...args] = process.argv.slice(2);
  if (kind !== "build" && kind !== "check") throw new Error("Expected build or check.");
  try {
    process.exitCode = await runRoot(kind, args);
  } catch (cause) {
    process.stderr.write(
      (cause instanceof Error ? cause.message : "Could not launch workspace command.") + "\n",
    );
    process.exitCode = 1;
  }
}
