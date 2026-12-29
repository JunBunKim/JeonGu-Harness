import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { CLAUDE_SAFETY_FLOOR_SOURCE } from "./claudeSafetyFloorSource.ts";
import {
  ANTIGRAVITY_INTERROGATE_ALWAYS_ALLOWED_TOOLS,
  ANTIGRAVITY_INTERROGATE_CONDITIONAL_ALLOWED_TOOLS,
  ANTIGRAVITY_T3_MCP_TOOL_PATTERN,
  INTERROGATE_DENY_MESSAGE,
  INTERROGATE_UNCONFIRMED_DENY_MESSAGE,
} from "./interrogatePolicy.ts";

export const JEONGU_INTERROGATE_STATE_ENV = "JEONGU_INTERROGATE_STATE";
export const JEONGU_INTERROGATE_STATE_FILENAME = "jeongu-interrogate-state.json";
export const JEONGU_SAFETY_FLOOR_STATE_ENV = "JEONGU_SAFETY_FLOOR_STATE";
export const JEONGU_SAFETY_FLOOR_STATE_FILENAME = "jeongu-safety-floor.json";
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
  const denial = (reason: string) => JSON.stringify(JSON.stringify({ decision: "deny", reason }));
  return `import * as NodeOS from "node:os";
${CLAUDE_SAFETY_FLOOR_SOURCE.trimEnd()}

const ALWAYS = new Set(${always}), COND = ${conditional}, T3_MCP = new RegExp(${t3McpPattern}), PASS = '{}', DENY = ${denial(INTERROGATE_DENY_MESSAGE)}, UNCONFIRMED = ${denial(INTERROGATE_UNCONFIRMED_DENY_MESSAGE)};
const READ_MAP = new Set(["read_file", "view_file", "list_dir"]), WRITE_MAP = new Set(["write_file", "edit_file", "write_to_file", "replace_file_content", "multi_replace_file_content"]);
let done = false;
const emit = (j) => { if (done) return; done = true; try { process.stdout.write(j + "\\n"); } catch {} process.exit(0); };
const firstStr = (a, keys) => keys.map((k) => a[k]).find((v) => typeof v === "string" && v.trim().length > 0);
const checkAntigravitySafetyFloor = (name, args) => {
  const userHome = process.env.USERPROFILE || process.env.HOME || NodeOS.homedir() || "", cwd = firstStr(args, ["Cwd", "cwd"]) ?? process.cwd();
  const sfp = process.env.${JEONGU_SAFETY_FLOOR_STATE_ENV}, documentsWorkFolder = sfp ? readSafetyFloorMirror(sfp) : null;
  if (name === "grep_search" && Array.isArray(args.Includes)) {
    const searchPath = firstStr(args, ["SearchPath", "path"]);
    for (const g of args.Includes) { const v = typeof g === "string" ? evaluateClaudeSafetyFloor({ toolName: "Grep", toolInput: { path: searchPath, glob: g }, userHome, cwd, documentsWorkFolder }) : null; if (v) return v; }
  }
  const [toolName, toolInput] = READ_MAP.has(name) ? ["Read", { file_path: firstStr(args, ["Path", "AbsolutePath", "DirectoryPath", "file_path", "path"]) }]
    : WRITE_MAP.has(name) ? ["Write", { file_path: firstStr(args, ["Path", "TargetFile", "file_path", "path"]) }]
    : name === "grep_search" ? ["Grep", { path: firstStr(args, ["SearchPath", "path"]), glob: firstStr(args, ["glob"]), pattern: firstStr(args, ["Query", "pattern"]) }]
    : name === "find_by_name" ? ["Glob", { path: firstStr(args, ["SearchDirectory", "path"]), pattern: firstStr(args, ["Pattern", "pattern"]) }]
    : name === "run_command" ? ["Shell", { command: firstStr(args, ["CommandLine", "command"]) }]
    : name === "call_mcp_tool" ? ["mcp__" + args.ServerName + "__" + args.ToolName, args.Arguments && typeof args.Arguments === "object" ? args.Arguments : {}] : [name, args];
  return evaluateClaudeSafetyFloor({ toolName, toolInput, userHome, cwd, documentsWorkFolder });
};
process.on("uncaughtException", () => emit(DENY)); process.on("unhandledRejection", () => emit(DENY));
try {
  const sp = process.env.${JEONGU_INTERROGATE_STATE_ENV}, tid = process.env.T3CODE_THREAD_ID?.trim();
  // Launched by JeonGu: read-only until a valid file shows this thread is not in Interrogate.
  let interrogate = !!sp, blocked = sp ? UNCONFIRMED : DENY, p = null;
  if (sp && tid) try {
    const threads = JSON.parse(NodeFS.readFileSync(sp, "utf8")).threads;
    if (threads && typeof threads === "object" && !Array.isArray(threads)) { interrogate = Object.hasOwn(threads, tid); blocked = DENY; }
  } catch {}
  try { p = JSON.parse(NodeFS.readFileSync(0, "utf8")); } catch { emit(interrogate ? blocked : PASS); }
  const c = p && typeof p === "object" && !Array.isArray(p) ? ("toolCall" in p ? p.toolCall : p) : null;
  if (!c || typeof c !== "object" || Array.isArray(c)) emit(interrogate ? blocked : PASS);
  const n = typeof c.name === "string" ? c.name : typeof c.tool_name === "string" ? c.tool_name : "";
  const a = c.args && typeof c.args === "object" && !Array.isArray(c.args) ? c.args : c.tool_input && typeof c.tool_input === "object" && !Array.isArray(c.tool_input) ? c.tool_input : {};
  if (interrogate) { const rule = Object.hasOwn(COND, n) ? COND[n] : null; if (!(ALWAYS.has(n) || T3_MCP.test(n) || (rule !== null && typeof a[rule.arg] === "string" && rule.values.includes(a[rule.arg])))) emit(blocked); }
  const violation = checkAntigravitySafetyFloor(n, a); emit(violation ? JSON.stringify({ decision: "deny", reason: violation.reason }) : PASS);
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
