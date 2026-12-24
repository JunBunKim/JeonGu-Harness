import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { interactionModeRank, runtimeModeRank } from "../mcp/delegatedTaskModes.ts";

export type HandoffIntegrityViolationKind =
  | "workspace_mismatch"
  | "permission_escalation"
  | "sender_recipient_collision";
export interface HandoffIntegrityInput {
  readonly sourceWorkspacePath: string;
  readonly targetWorkspacePath: string;
  readonly sourceRuntimeMode: RuntimeMode;
  readonly targetRuntimeMode: RuntimeMode;
  readonly sourceInteractionMode: ProviderInteractionMode;
  readonly targetInteractionMode: ProviderInteractionMode;
  readonly senderThreadId: string;
  readonly recipientThreadId: string;
  readonly senderAgentId?: string | null | undefined;
  readonly recipientAgentId?: string | null | undefined;
}

const RUNTIME_MODES = new Set<string>([
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
]);
const INTERACTION_MODES = new Set<string>(["plan", "default"]);
const escalates = <T extends string>(v: ReadonlySet<string>, r: (m: T) => number, s: T, t: T) =>
  !v.has(s) || !v.has(t) || r(t) > r(s);
const normPosix = (value: string): string => {
  const parts: Array<string> = [];
  for (const seg of value.split("/"))
    if (seg === "..") parts.pop();
    else if (seg && seg !== ".") parts.push(seg);
  return `/${parts.join("/")}`;
};

export function normalizeWorkspacePath(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("\0")) return null;
  const slashed = trimmed.replace(/^[/\\]{2}\?[/\\](?=[a-zA-Z]:[/\\])/, "").replaceAll("\\", "/");
  const drive = /^([a-zA-Z]:)(\/.*)$/.exec(slashed);
  if (drive) return `${drive[1]!.toLowerCase()}${normPosix(drive[2]!).toLowerCase()}`;
  const unc = /^\/\/([^/]+)\/([^/]+)(\/.*)?$/.exec(slashed);
  if (unc) {
    const rest = normPosix(unc[3] ?? "/");
    return `//${unc[1]!.toLowerCase()}/${unc[2]!.toLowerCase()}${rest === "/" ? "" : rest.toLowerCase()}`;
  }
  return trimmed.startsWith("/") && !trimmed.startsWith("//") ? normPosix(trimmed) : null;
}

export function verifyHandoffIntegrity(input: HandoffIntegrityInput) {
  const violations: Array<{
    readonly kind: HandoffIntegrityViolationKind;
    readonly message: string;
  }> = [];
  const fail = (kind: HandoffIntegrityViolationKind, message: string) =>
    violations.push({ kind, message });
  const sourceWs = normalizeWorkspacePath(input.sourceWorkspacePath);
  const targetWs = normalizeWorkspacePath(input.targetWorkspacePath);
  if (sourceWs === null || targetWs === null || sourceWs !== targetWs)
    fail(
      "workspace_mismatch",
      `Workspace mismatch ("${input.sourceWorkspacePath}" vs "${input.targetWorkspacePath}").`,
    );
  if (escalates(RUNTIME_MODES, runtimeModeRank, input.sourceRuntimeMode, input.targetRuntimeMode))
    fail(
      "permission_escalation",
      `runtimeMode "${input.targetRuntimeMode}" exceeds "${input.sourceRuntimeMode}".`,
    );
  if (
    escalates(
      INTERACTION_MODES,
      interactionModeRank,
      input.sourceInteractionMode,
      input.targetInteractionMode,
    )
  )
    fail(
      "permission_escalation",
      `interactionMode "${input.targetInteractionMode}" exceeds "${input.sourceInteractionMode}".`,
    );
  const checkIds = (label: string, a: string | null | undefined, b: string | null | undefined) => {
    const left = a?.trim() ?? "";
    const right = b?.trim() ?? "";
    if (!left || !right || left === right)
      fail("sender_recipient_collision", `Invalid ${label} IDs ("${left}" vs "${right}").`);
  };
  checkIds("thread", input.senderThreadId, input.recipientThreadId);
  if (input.senderAgentId != null || input.recipientAgentId != null)
    checkIds("agent", input.senderAgentId, input.recipientAgentId);
  return {
    ok: violations.length === 0,
    violations,
    normalizedWorkspacePath: sourceWs !== null && sourceWs === targetWs ? sourceWs : null,
  };
}
