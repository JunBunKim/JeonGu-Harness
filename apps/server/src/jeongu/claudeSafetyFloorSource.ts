// oxlint-disable effecttsgo/node-builtin-import -- reads sibling ESM source in dev/test; apps/server/vite.config.ts inlines it at pack time.
import * as NodeFS from "node:fs";

export const CLAUDE_SAFETY_FLOOR_SOURCE: string = NodeFS.readFileSync(
  new URL("./claudeSafetyFloor.mjs", import.meta.url),
  "utf8",
);
