import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import {
  ANTIGRAVITY_INTERROGATE_ALWAYS_ALLOWED_TOOLS,
  ANTIGRAVITY_INTERROGATE_CONDITIONAL_ALLOWED_TOOLS,
  ANTIGRAVITY_T3_MCP_TOOL_PATTERN,
  INTERROGATE_DENY_MESSAGE,
} from "./interrogatePolicy.ts";

export const JEONGU_INTERROGATE_STATE_ENV = "JEONGU_INTERROGATE_STATE";
export const JEONGU_INTERROGATE_STATE_FILENAME = "jeongu-interrogate-state.json";
export const JEONGU_ANTIGRAVITY_HOOK_NAME = "jeongu-interrogate-guard";
const GUARD_FILENAME = "jeongu-antigravity-guard.mjs";

const HooksRecord = Schema.Record(Schema.String, Schema.Unknown);
const decodeHooks = Schema.decodeUnknownEffect(Schema.fromJsonString(HooksRecord));
const encodeHooks = Schema.encodeUnknownEffect(Schema.fromJsonString(HooksRecord, { space: 2 }));

class AntigravityInterrogateHookError extends Schema.TaggedError<AntigravityInterrogateHookError>()(
  "AntigravityInterrogateHookError",
  {
    stage: Schema.Literals(["command", "script", "hooks"]),
    targetPath: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to configure Antigravity Interrogate guard during ${this.stage}.`;
  }
}

function guardSource(): string {
  const always = JSON.stringify(ANTIGRAVITY_INTERROGATE_ALWAYS_ALLOWED_TOOLS);
  const conditional = JSON.stringify(ANTIGRAVITY_INTERROGATE_CONDITIONAL_ALLOWED_TOOLS);
  const t3McpPattern = JSON.stringify(ANTIGRAVITY_T3_MCP_TOOL_PATTERN.source);
  const deny = JSON.stringify(
    JSON.stringify({ decision: "deny", reason: INTERROGATE_DENY_MESSAGE }),
  );
  return `import fs from "node:fs";
const ALWAYS = new Set(${always}), COND = ${conditional}, T3_MCP = new RegExp(${t3McpPattern}), PASS = '{}', DENY = ${deny};
let done = false;
const emit = (j) => {
  if (done) return;
  done = true;
  try { process.stdout.write(j + "\\n"); } catch {}
  process.exit(0);
};
process.on("uncaughtException", () => emit(DENY));
process.on("unhandledRejection", () => emit(DENY));
try {
  const sp = process.env.${JEONGU_INTERROGATE_STATE_ENV}, tid = process.env.T3CODE_THREAD_ID;
  if (!sp || !tid) emit(PASS);
  let raw;
  try { raw = fs.readFileSync(sp, "utf8"); } catch (e) { if (e?.code === "ENOENT") emit(PASS); throw e; }
  const st = JSON.parse(raw);
  if (!st || typeof st !== "object" || Array.isArray(st) || !st.threads || typeof st.threads !== "object" || Array.isArray(st.threads)) throw new Error("bad state");
  if (st.threads[tid] !== true) emit(PASS);
  const p = JSON.parse(fs.readFileSync(0, "utf8"));
  if (!p || typeof p !== "object" || Array.isArray(p)) emit(DENY);
  const c = "toolCall" in p ? p.toolCall : p;
  if (!c || typeof c !== "object" || Array.isArray(c)) emit(DENY);
  const n = typeof c.name === "string" ? c.name : typeof c.tool_name === "string" ? c.tool_name : "";
  const a = c.args && typeof c.args === "object" && !Array.isArray(c.args) ? c.args : c.tool_input && typeof c.tool_input === "object" && !Array.isArray(c.tool_input) ? c.tool_input : {};
  const rule = Object.hasOwn(COND, n) ? COND[n] : null;
  const ok = ALWAYS.has(n) || T3_MCP.test(n) || (rule !== null && typeof a[rule.arg] === "string" && rule.values.includes(a[rule.arg]));
  emit(ok ? PASS : DENY);
} catch { emit(DENY); }
`;
}

// Leading `set` prevents cmd.exe /c from stripping outer quotes when both paths contain spaces.
const hookCommand = (exe: string, script: string, platform: NodeJS.Platform): string =>
  platform === "win32"
    ? `set "ELECTRON_RUN_AS_NODE=1" && "${exe}" "${script}"`
    : `ELECTRON_RUN_AS_NODE=1 '${exe.replaceAll("'", "'\\''")}' '${script.replaceAll("'", "'\\''")}'`;

const WIN_GUARD_CMD =
  /^set "ELECTRON_RUN_AS_NODE=1" && "[^"\r\n\0]+" "[^"\r\n\0]+[\\/]jeongu-antigravity-guard\.mjs"$/;
const POSIX_GUARD_CMD =
  /^ELECTRON_RUN_AS_NODE=1 '[^'\r\n\0]+' '[^'\r\n\0]+\/jeongu-antigravity-guard\.mjs'$/;

export function isJeonGuInterrogateHookEntry(entry: unknown): boolean {
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return false;
  const pre = Object.keys(entry).length === 1 ? (entry as { PreToolUse?: unknown }).PreToolUse : 0;
  if (!Array.isArray(pre) || pre.length !== 1) return false;
  const r = pre[0] as Record<string, unknown> | null;
  if (!r || typeof r !== "object" || Object.keys(r).length !== 2 || r.matcher !== "*") return false;
  if (!Array.isArray(r.hooks) || r.hooks.length !== 1) return false;
  const h = r.hooks[0] as Record<string, unknown> | null;
  return (
    !!h &&
    typeof h === "object" &&
    Object.keys(h).length === 3 &&
    h.type === "command" &&
    h.timeout === 10 &&
    typeof h.command === "string" &&
    (WIN_GUARD_CMD.test(h.command) || POSIX_GUARD_CMD.test(h.command))
  );
}

export const ensureAntigravityInterrogateHook = Effect.fn(
  "JeonGu.ensureAntigravityInterrogateHook",
)(function* (input: {
  readonly stateDir: string;
  readonly geminiHome: string;
  readonly platform: NodeJS.Platform;
  readonly nodeExecutablePath: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const guardScriptPath = path.join(input.stateDir, GUARD_FILENAME);
  const hooksPath = path.join(input.geminiHome, "config", "hooks.json");
  for (const p of [input.nodeExecutablePath, guardScriptPath]) {
    if (/[\r\n\0]/.test(p) || (input.platform === "win32" && p.includes('"')))
      return yield* new AntigravityInterrogateHookError({ stage: "command", targetPath: p });
  }
  let stage: "script" | "hooks" = "script";
  let targetPath = guardScriptPath;
  yield* Effect.gen(function* () {
    const source = guardSource();
    if ((yield* fs.readFileString(guardScriptPath).pipe(Effect.orElseSucceed(() => ""))) !== source)
      yield* writeFileStringAtomically({ filePath: guardScriptPath, contents: source });
    stage = "hooks";
    targetPath = hooksPath;
    const raw = yield* fs.readFileString(hooksPath).pipe(
      Effect.catchIf(
        (e) => e.reason._tag === "NotFound",
        () => Effect.undefined,
      ),
    );
    const existing = raw?.trim() ? yield* decodeHooks(raw) : {};
    const command = hookCommand(input.nodeExecutablePath, guardScriptPath, input.platform);
    const next = `${yield* encodeHooks({
      ...existing,
      [JEONGU_ANTIGRAVITY_HOOK_NAME]: {
        PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command, timeout: 10 }] }],
      },
    })}\n`;
    if (raw !== next) yield* writeFileStringAtomically({ filePath: hooksPath, contents: next });
  }).pipe(
    Effect.mapError((cause) => new AntigravityInterrogateHookError({ stage, targetPath, cause })),
  );
  return { guardScriptPath, hooksPath };
});
