// oxlint-disable effecttsgo/node-builtin-import -- also runs inside vite.config.ts, outside any Effect runtime.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

// Each module follows the ones it imports.
const MODULES = [
  "safetyFloorPaths",
  "safetyFloorSyntax",
  "safetyFloorEvaluator",
  "safetyFloorPrograms",
  "safetyFloorCommands",
  "claudeSafetyFloor",
];
const LOCAL_IMPORT_RE = /^(?:import|export) (?:\{[^}]*\} from )?"\.\/[^"]+";$/gm;

/** The safety floor as one module, because the Antigravity hook script runs without its siblings. */
export const bundleSafetyFloor = (directory: string): string =>
  MODULES.map((name) =>
    NodeFS.readFileSync(NodePath.join(directory, `${name}.mjs`), "utf8")
      .replaceAll("\r\n", "\n")
      .replace(LOCAL_IMPORT_RE, ""),
  ).join("\n");
