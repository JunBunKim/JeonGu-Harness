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
const MCP_SERVER_TITLE =
  /^(?:Run|Running)\s+([A-Za-z0-9_]+)\s+from MCP server\s+([A-Za-z0-9_.-]+)\??$/;
const PROXIED_MCP_TITLE = /^MCP Tool ([A-Za-z0-9_]+)\??$/;
const BARE_TOOL_NAME = /^[A-Za-z0-9_.-]+$/;
const DESCRIPTIVE_VERB_ONLY = /^(?:Read|Reading|View|Viewing|Search|Searching|Searched)$/i;
const DESCRIPTIVE_READ_TITLE = /^(?:Read|Reading|View|Viewing)(?:\s+\S|$)/i;
const DESCRIPTIVE_SEARCH_WEB_TITLE = /^(?:Search|Searching|Searched|Web\s+search)(?:\s+\S|$)/i;
const DESCRIPTIVE_READ_RESOURCE_TITLE = /^(?:Read|Reading)\s+resource\b/i;
const DESCRIPTIVE_LIST_RESOURCES_TITLE = /^(?:List|Listing)\s+resources\b/i;
const DISALLOWED_KINDS = new Set(["edit", "delete", "move", "execute"]);
const CLIENT_READ_ALIASES = new Set(["client_view_file", "view_file"]);
const COMMAND_ARG_KEYS = ["CommandLine", "command_line", "commandLine", "command", "executable"];
const MUTATING_FILE_ARG_KEYS =
  "Content content CodeContent Target Replacement Edits edits TargetContent ReplacementContent ReplacementChunks Overwrite Append TargetFile target_file new_string old_string newText oldText".split(
    " ",
  );
const READ_FILE_PATH_KEYS = "Path path file_path filePath AbsolutePath absolute_path File".split(
  " ",
);
const READ_FILE_ALLOWED_ARG_KEYS = new Set([
  ...READ_FILE_PATH_KEYS,
  ..."StartLine EndLine start_line end_line ByteOffset byte_offset offset limit AudioOptions DocumentOptions ImageOptions SpreadsheetOptions VideoOptions".split(
    " ",
  ),
]);
const SEARCH_WEB_ALLOWED_ARG_KEYS = new Set(["query", "domain"]);
const READ_RESOURCE_ALLOWED_ARG_KEYS = new Set(["ServerName", "Uri"]);
const LIST_RESOURCES_ALLOWED_ARG_KEYS = new Set(["ServerName"]);

const isRecord = (v: unknown): v is Readonly<Record<string, unknown>> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isEmptyRecord = (v: unknown): boolean => isRecord(v) && Object.keys(v).length === 0;
const isNonEmptyString = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;
const hasOnlyKeys = (args: Readonly<Record<string, unknown>>, allowed: ReadonlySet<string>) =>
  Object.keys(args).every((k) => allowed.has(k));
const hasLocationPath = (locations: AntigravityInterrogateToolUpdate["locations"]): boolean =>
  Array.isArray(locations) && locations.some((l) => isRecord(l) && isNonEmptyString(l.path));
const isT3ServerName = (v: unknown): boolean =>
  typeof v === "string" && /^t3[-_ ]?code$/i.test(v.trim());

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
  readonly name?: string | null | undefined;
  readonly title?: string | null | undefined;
  readonly kind?: string | null | undefined;
  readonly status?: string | null | undefined;
  readonly rawInput?: unknown;
  readonly rawOutput?: unknown;
  readonly locations?: ReadonlyArray<{ readonly path?: unknown }> | null | undefined;
  readonly content?: unknown;
  readonly _meta?: unknown;
}

const isToolUpdate = (
  u: AntigravityInterrogateToolUpdate,
): u is AntigravityInterrogateToolUpdate & { readonly toolCallId: string } =>
  (u.sessionUpdate === "tool_call" || u.sessionUpdate === "tool_call_update") &&
  typeof u.toolCallId === "string" &&
  u.toolCallId.length > 0;

function resolveDescriptiveAllowedTool(
  title: string,
  kind: string | undefined,
  rawInput: unknown,
  args: Readonly<Record<string, unknown>> | undefined,
  locations: AntigravityInterrogateToolUpdate["locations"],
): "read_file" | "search_web" | "read_resource" | "list_resources" | undefined {
  if (kind === "read" && DESCRIPTIVE_READ_TITLE.test(title)) {
    if (args !== undefined && Object.keys(args).length > 0) {
      if (
        READ_FILE_PATH_KEYS.some((k) => isNonEmptyString(args[k])) &&
        hasOnlyKeys(args, READ_FILE_ALLOWED_ARG_KEYS)
      ) {
        return "read_file";
      }
    } else if ((rawInput == null || isEmptyRecord(rawInput)) && hasLocationPath(locations)) {
      return "read_file";
    }
  }
  if (
    kind === "search" &&
    DESCRIPTIVE_SEARCH_WEB_TITLE.test(title) &&
    args !== undefined &&
    isNonEmptyString(args.query) &&
    hasOnlyKeys(args, SEARCH_WEB_ALLOWED_ARG_KEYS)
  ) {
    return "search_web";
  }
  if (kind === undefined || kind === "read" || kind === "other") {
    if (
      DESCRIPTIVE_READ_RESOURCE_TITLE.test(title) &&
      args !== undefined &&
      isNonEmptyString(args.ServerName) &&
      isNonEmptyString(args.Uri) &&
      hasOnlyKeys(args, READ_RESOURCE_ALLOWED_ARG_KEYS)
    ) {
      return "read_resource";
    }
    if (
      DESCRIPTIVE_LIST_RESOURCES_TITLE.test(title) &&
      args !== undefined &&
      isNonEmptyString(args.ServerName) &&
      hasOnlyKeys(args, LIST_RESOURCES_ALLOWED_ARG_KEYS)
    ) {
      return "list_resources";
    }
  }
  return undefined;
}

function inspectToolUpdate(
  update: AntigravityInterrogateToolUpdate & { readonly toolCallId: string },
) {
  const args = isRecord(update.rawInput) ? update.rawInput : undefined;
  const meta = isRecord(update._meta) ? update._meta : undefined;
  const title = typeof update.title === "string" ? update.title.trim() : "";
  const kind = typeof update.kind === "string" ? update.kind : undefined;
  const explicitName = isNonEmptyString(update.name) ? update.name.trim() : undefined;
  const hasCmd = COMMAND_ARG_KEYS.some((k) => typeof args?.[k] === "string");
  const hasDiff =
    Array.isArray(update.content) && update.content.some((c) => isRecord(c) && c.type === "diff");
  const isSwarmMeta = isRecord(meta?.antigravity) && isRecord(meta.antigravity.swarm);
  const proxiedMcp = explicitName === undefined && PROXIED_MCP_TITLE.test(title);
  const mcpServerMatch = explicitName === undefined ? MCP_SERVER_TITLE.exec(title) : null;
  const rawName =
    explicitName ??
    RUN_TITLE.exec(title)?.[1] ??
    (mcpServerMatch !== null
      ? `mcp_${mcpServerMatch[2]}_${mcpServerMatch[1]}`
      : proxiedMcp
        ? "call_mcp_tool"
        : BARE_TOOL_NAME.test(title) && !DESCRIPTIVE_VERB_ONLY.test(title)
          ? title
          : undefined);
  const isMcp =
    proxiedMcp ||
    rawName === "call_mcp_tool" ||
    (rawName !== undefined && ANTIGRAVITY_T3_MCP_TOOL_PATTERN.test(rawName));
  const hasForeignServerMeta =
    (isNonEmptyString(meta?.serverId) && !isT3ServerName(meta.serverId)) ||
    (meta?.is_mcp_tool_call === true &&
      (!isMcp || (isNonEmptyString(args?.server) && !isT3ServerName(args.server))));
  const hasMutatingFileArgs = MUTATING_FILE_ARG_KEYS.some((k) => args?.[k] !== undefined);
  const isExplicitRead =
    rawName === "read_file" || (rawName !== undefined && CLIENT_READ_ALIASES.has(rawName));
  const isInteraction = update.toolCallId.startsWith("interaction_");
  // agy tags some MCP calls with kind "execute"; guard them by CommandLine instead.
  const disallowed =
    hasCmd ||
    hasDiff ||
    isSwarmMeta ||
    hasForeignServerMeta ||
    ((isExplicitRead || isInteraction || rawName === undefined) && hasMutatingFileArgs) ||
    (kind !== undefined && DISALLOWED_KINDS.has(kind) && !(isMcp && kind === "execute"));
  const descriptiveTool =
    !disallowed && rawName === undefined
      ? resolveDescriptiveAllowedTool(title, kind, update.rawInput, args, update.locations)
      : undefined;
  const toolName =
    rawName !== undefined
      ? !disallowed && CLIENT_READ_ALIASES.has(rawName)
        ? "read_file"
        : rawName
      : (descriptiveTool ?? (title || kind || "unknown"));
  const allowed =
    !disallowed && (isInteraction || isAntigravityInterrogateAllowedTool(toolName, args));
  const conditionalRule = Object.hasOwn(ANTIGRAVITY_INTERROGATE_CONDITIONAL_ALLOWED_TOOLS, toolName)
    ? ANTIGRAVITY_INTERROGATE_CONDITIONAL_ALLOWED_TOOLS[
        toolName as keyof typeof ANTIGRAVITY_INTERROGATE_CONDITIONAL_ALLOWED_TOOLS
      ]
    : undefined;
  const hasHardDisallowedName =
    rawName !== undefined &&
    !ALWAYS_ALLOWED.has(toolName) &&
    !ANTIGRAVITY_T3_MCP_TOOL_PATTERN.test(toolName) &&
    (conditionalRule === undefined ||
      (args?.[conditionalRule.arg] !== undefined &&
        !isAntigravityInterrogateAllowedTool(toolName, args)));
  return { toolName, allowed, hardDisallowed: disallowed || hasHardDisallowedName };
}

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
  const { toolName, allowed } = inspectToolUpdate(update);
  return allowed ? undefined : { toolCallId: update.toolCallId, toolName, status: update.status };
}

export function makeAntigravityInterrogateTracker() {
  const seen = new Map<
    string,
    Pick<
      AntigravityInterrogateToolUpdate,
      "name" | "title" | "kind" | "rawInput" | "locations" | "content" | "_meta"
    > & { readonly disallowedToolName?: string | undefined }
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
      const merged: AntigravityInterrogateToolUpdate & { readonly toolCallId: string } = {
        ...update,
        name: isNonEmptyString(update.name) ? update.name : prior?.name,
        title: isNonEmptyString(update.title) ? update.title : prior?.title,
        kind: isNonEmptyString(update.kind) ? update.kind : prior?.kind,
        rawInput:
          update.rawInput != null && !isEmptyRecord(update.rawInput)
            ? update.rawInput
            : prior?.rawInput,
        locations:
          Array.isArray(update.locations) && update.locations.length > 0
            ? update.locations
            : prior?.locations,
        content: update.content ?? prior?.content,
        _meta: isRecord(update._meta) && !isEmptyRecord(update._meta) ? update._meta : prior?._meta,
      };
      const inspected = inspectToolUpdate(merged);
      const disallowedToolName =
        prior?.disallowedToolName ?? (inspected.hardDisallowed ? inspected.toolName : undefined);
      if (update.status === "completed" || update.status === "failed") seen.delete(key);
      else {
        seen.set(key, {
          name: merged.name,
          title: merged.title,
          kind: merged.kind,
          rawInput: merged.rawInput,
          locations: merged.locations,
          content: merged.content,
          _meta: merged._meta,
          ...(disallowedToolName === undefined ? {} : { disallowedToolName }),
        });
      }
      if (
        !interrogateActive ||
        (update.status !== "in_progress" && update.status !== "completed")
      ) {
        return undefined;
      }
      const violation =
        disallowedToolName !== undefined
          ? { toolCallId: update.toolCallId, toolName: disallowedToolName, status: update.status }
          : inspected.allowed
            ? undefined
            : {
                toolCallId: update.toolCallId,
                toolName: inspected.toolName,
                status: update.status,
              };
      if (violation === undefined) return undefined;
      const shouldCancel = !cancelled;
      cancelled = true;
      return { ...violation, shouldCancel };
    },
  };
}
