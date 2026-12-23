// oxlint-disable effecttsgo/node-builtin-import -- Thin bootstrap dispatches the existing local tools before the workspace is prepared.
import * as NodeChildProcess from "node:child_process";
import * as NodeOS from "node:os";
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
  const step = ["run", "--filter", "@t3tools/marketing", "typecheck"];
  budget?.begin("large", step);
  const status = await run(vp, step);
  if (status !== 0) return status;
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
