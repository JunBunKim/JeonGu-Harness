import type {
  ProviderInteractionMode,
  ProviderOptionSelection,
  RuntimeMode,
} from "@t3tools/contracts";
import { interactionModeRank, runtimeModeRank } from "../mcp/delegatedTaskModes.ts";
import type { DispatchPolicy } from "../orchestration-v2/DispatchPolicy.ts";

export type HandoffIntegrityViolationKind =
  | "workspace_mismatch"
  | "permission_escalation"
  | "sender_recipient_collision";
export interface HandoffIntegrityViolation {
  readonly kind: HandoffIntegrityViolationKind;
  readonly message: string;
}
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
export interface HandoffIntegrityResult {
  readonly ok: boolean;
  readonly violations: ReadonlyArray<HandoffIntegrityViolation>;
  readonly normalizedWorkspacePath: string | null;
}
export type HandoffProviderFamily = "claude" | "codex" | "gemini";
export type HandoffTier = 1 | 2 | 3 | 4;
export interface CrossThreadHandoffDefaultSelection {
  readonly family: HandoffProviderFamily;
  readonly providerDriver: "claudeAgent" | "codex" | "antigravity";
  readonly tier: HandoffTier;
  readonly model: string;
  readonly effortOption: string;
  readonly effort: string;
  readonly options: ReadonlyArray<ProviderOptionSelection>;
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
const FAMILY_DRIVER = { claude: "claudeAgent", codex: "codex", gemini: "antigravity" } as const;
const TIER_DEFAULTS: Record<
  HandoffProviderFamily,
  Partial<Record<HandoffTier, readonly [string, string]>>
> = {
  claude: {
    1: ["claude-opus-5-5", "xhigh"],
    2: ["claude-opus-5-5", "high"],
    4: ["claude-sonnet-5-5", "medium"],
  },
  codex: {
    1: ["gpt-6.3-astra", "ultra"],
    2: ["gpt-6.3-astra", "high"],
    3: ["gpt-6.2-sol", "ultra"],
  },
  gemini: {
    1: ["gemini-4-neon", "xhigh"],
    2: ["gemini-4-neon", "high"],
    3: ["gemini-4-neon", "medium"],
  },
};

const normPosix = (value: string): string => {
  const parts: Array<string> = [];
  for (const seg of value.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") parts.pop();
    else parts.push(seg);
  }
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

export function verifyHandoffIntegrity(input: HandoffIntegrityInput): HandoffIntegrityResult {
  const violations: Array<HandoffIntegrityViolation> = [];
  const fail = (kind: HandoffIntegrityViolationKind, message: string) =>
    violations.push({ kind, message });
  const sourceWs = normalizeWorkspacePath(input.sourceWorkspacePath);
  const targetWs = normalizeWorkspacePath(input.targetWorkspacePath);
  if (sourceWs === null || targetWs === null || sourceWs !== targetWs) {
    fail(
      "workspace_mismatch",
      `Workspace mismatch ("${input.sourceWorkspacePath}" vs "${input.targetWorkspacePath}").`,
    );
  }
  if (escalates(RUNTIME_MODES, runtimeModeRank, input.sourceRuntimeMode, input.targetRuntimeMode)) {
    fail(
      "permission_escalation",
      `runtimeMode "${input.targetRuntimeMode}" exceeds "${input.sourceRuntimeMode}".`,
    );
  }
  if (
    escalates(
      INTERACTION_MODES,
      interactionModeRank,
      input.sourceInteractionMode,
      input.targetInteractionMode,
    )
  ) {
    fail(
      "permission_escalation",
      `interactionMode "${input.targetInteractionMode}" exceeds "${input.sourceInteractionMode}".`,
    );
  }
  const checkIds = (label: string, a: string | null | undefined, b: string | null | undefined) => {
    const left = a?.trim() ?? "";
    const right = b?.trim() ?? "";
    if (!left || !right || left === right) {
      fail("sender_recipient_collision", `Invalid ${label} IDs ("${left}" vs "${right}").`);
    }
  };
  checkIds("thread", input.senderThreadId, input.recipientThreadId);
  if (input.senderAgentId != null || input.recipientAgentId != null) {
    checkIds("agent", input.senderAgentId, input.recipientAgentId);
  }
  return {
    ok: violations.length === 0,
    violations,
    normalizedWorkspacePath: sourceWs !== null && sourceWs === targetWs ? sourceWs : null,
  };
}

// Cross-thread handoffs always reset to tier defaults rather than inheriting ad-hoc overrides.
export function resolveCrossThreadHandoffDefaultSelection(
  policy: DispatchPolicy | undefined,
  targetFamily: HandoffProviderFamily,
  tier: HandoffTier,
): CrossThreadHandoffDefaultSelection | null {
  const spec = policy ? TIER_DEFAULTS[targetFamily]?.[tier] : undefined;
  if (!spec) return null;
  const [model, tierEffort] = spec;
  const providerDriver = FAMILY_DRIVER[targetFamily];
  const row = policy!.models.get(model);
  if (!row || row.providerDriver !== providerDriver) return null;
  const effort =
    row.lockedEffort ?? (row.allowedEfforts.includes(tierEffort) ? tierEffort : row.defaultEffort);
  if (effort === null || !row.allowedEfforts.includes(effort)) return null;
  return {
    family: targetFamily,
    providerDriver,
    tier,
    model,
    effortOption: row.effortOption,
    effort,
    options: [{ id: row.effortOption, value: effort }],
  };
}
