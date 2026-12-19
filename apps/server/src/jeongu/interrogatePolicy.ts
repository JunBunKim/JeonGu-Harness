import type { ProviderInteractionMode } from "@t3tools/contracts";

export const INTERROGATE_DENY_MESSAGE =
  "Interrogate (Plan) mode blocks edits and execution until you switch to Guarded or Direct mode.";

export const ANTIGRAVITY_INTERROGATE_VIOLATION_WARNING =
  "Interrogate mode violation: Antigravity emitted disallowed tool call bypassing PreToolUse guard; cancelling turn";

export const isInterrogateMode = (mode: ProviderInteractionMode | undefined): boolean =>
  mode === "plan";

export const codexInterrogateTurnPermissions = () =>
  ({
    approvalPolicy: "never",
    approvalsReviewer: "user",
    sandboxPolicy: { type: "readOnly" },
  }) as const;

export const ANTIGRAVITY_INTERROGATE_ALWAYS_ALLOWED_TOOLS =
  "read_file read_resource list_resources search_web ask_question update_steps tool_search".split(
    " ",
  );

export const ANTIGRAVITY_INTERROGATE_CONDITIONAL_ALLOWED_TOOLS = {
  manage_task: { arg: "Action", values: ["list", "status"] },
  call_mcp_tool: { arg: "ServerName", values: ["t3-code"] },
  invoke_subagent: { arg: "TypeName", values: ["research"] },
} as const;

export const ANTIGRAVITY_T3_MCP_TOOL_PATTERN = /^mcp_t3-code_[A-Za-z0-9_]+$/;
const ALWAYS_ALLOWED = new Set(ANTIGRAVITY_INTERROGATE_ALWAYS_ALLOWED_TOOLS);
const RUN_TITLE = /^(?:Run|Running)\s+([A-Za-z0-9_.-]+)\??$/;
const PROXIED_MCP_TITLE = /^MCP Tool ([A-Za-z0-9_]+)\??$/;
const BARE_TOOL_NAME = /^[A-Za-z0-9_.-]+$/;
const DISALLOWED_KINDS = new Set(["edit", "delete", "move", "execute"]);
const CLIENT_READ_ALIASES = new Set(["client_view_file", "view_file"]);

export function isAntigravityInterrogateAllowedTool(
  toolName: string,
  args?: Readonly<Record<string, unknown>> | null,
): boolean {
  if (ALWAYS_ALLOWED.has(toolName) || ANTIGRAVITY_T3_MCP_TOOL_PATTERN.test(toolName)) return true;
  if (!Object.hasOwn(ANTIGRAVITY_INTERROGATE_CONDITIONAL_ALLOWED_TOOLS, toolName)) return false;
  const rule =
    ANTIGRAVITY_INTERROGATE_CONDITIONAL_ALLOWED_TOOLS[
      toolName as keyof typeof ANTIGRAVITY_INTERROGATE_CONDITIONAL_ALLOWED_TOOLS
    ];
  const value = args?.[rule.arg];
  return typeof value === "string" && (rule.values as ReadonlyArray<string>).includes(value);
}

export interface AntigravityInterrogateToolUpdate {
  readonly sessionUpdate: string;
  readonly toolCallId?: string | undefined;
  readonly title?: string | null | undefined;
  readonly kind?: string | null | undefined;
  readonly status?: string | null | undefined;
  readonly rawInput?: unknown;
  readonly rawOutput?: unknown;
}

const isToolUpdate = (
  u: AntigravityInterrogateToolUpdate,
): u is AntigravityInterrogateToolUpdate & { readonly toolCallId: string } =>
  (u.sessionUpdate === "tool_call" || u.sessionUpdate === "tool_call_update") &&
  typeof u.toolCallId === "string" &&
  u.toolCallId.length > 0;

export function detectAntigravityInterrogateViolation(
  interrogateActive: boolean,
  update: AntigravityInterrogateToolUpdate,
):
  | {
      readonly toolCallId: string;
      readonly toolName: string;
      readonly status: "in_progress" | "completed";
    }
  | undefined {
  if (!interrogateActive || !isToolUpdate(update)) return undefined;
  if (update.status !== "in_progress" && update.status !== "completed") return undefined;
  const raw = update.rawInput;
  const args =
    typeof raw === "object" && raw !== null && !Array.isArray(raw)
      ? (raw as Readonly<Record<string, unknown>>)
      : undefined;
  const title = typeof update.title === "string" ? update.title.trim() : "";
  const kind = typeof update.kind === "string" ? update.kind : undefined;
  const hasCmd = ["CommandLine", "command_line", "commandLine"].some(
    (k) => typeof args?.[k] === "string",
  );
  const proxiedMcp = PROXIED_MCP_TITLE.test(title);
  const rawName =
    RUN_TITLE.exec(title)?.[1] ??
    (proxiedMcp ? "call_mcp_tool" : BARE_TOOL_NAME.test(title) ? title : undefined);
  const isMcp =
    proxiedMcp ||
    rawName === "call_mcp_tool" ||
    (rawName !== undefined && ANTIGRAVITY_T3_MCP_TOOL_PATTERN.test(rawName));
  // agy tags some MCP calls with kind "execute"; guard them by CommandLine instead.
  const disallowed =
    hasCmd || (kind !== undefined && DISALLOWED_KINDS.has(kind) && !(isMcp && kind === "execute"));
  if (!disallowed && update.toolCallId.startsWith("interaction_")) return undefined;
  const toolName =
    rawName !== undefined
      ? !disallowed && CLIENT_READ_ALIASES.has(rawName)
        ? "read_file"
        : rawName
      : title || kind || "unknown";
  return !disallowed && isAntigravityInterrogateAllowedTool(toolName, args)
    ? undefined
    : { toolCallId: update.toolCallId, toolName, status: update.status };
}

export function makeAntigravityInterrogateTracker() {
  const seen = new Map<
    string,
    Pick<AntigravityInterrogateToolUpdate, "title" | "kind" | "rawInput">
  >();
  let cancelled = false;
  return {
    reset: () => {
      seen.clear();
      cancelled = false;
    },
    observe: (
      sessionId: string,
      update: AntigravityInterrogateToolUpdate,
      interrogateActive: boolean,
    ) => {
      if (!isToolUpdate(update)) return undefined;
      const key = `${sessionId}\u0000${update.toolCallId}`;
      const prior = seen.get(key);
      const merged: AntigravityInterrogateToolUpdate = {
        ...update,
        title: update.title ?? prior?.title,
        kind: update.kind ?? prior?.kind,
        rawInput: update.rawInput !== undefined ? update.rawInput : prior?.rawInput,
      };
      if (update.status === "completed" || update.status === "failed") seen.delete(key);
      else seen.set(key, { title: merged.title, kind: merged.kind, rawInput: merged.rawInput });
      const violation = detectAntigravityInterrogateViolation(interrogateActive, merged);
      if (violation === undefined) return undefined;
      const shouldCancel = !cancelled;
      cancelled = true;
      return { ...violation, shouldCancel };
    },
  };
}
