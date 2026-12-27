import { derivePendingThreadRequests } from "@t3tools/client-runtime/state/thread-requests";
import type { EnvironmentThreadStatus } from "@t3tools/client-runtime/state/threads";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadProjection as Projection } from "@t3tools/contracts/orchestrationV2";
import type {
  WorkflowEnforcementStatus,
  WorkflowEnforcementTier,
  WorkflowQuestion,
} from "@t3tools/contracts/workflow";
import { normalizeProjectPathForComparison as normPath } from "@t3tools/shared/path";
import { type M, mSource, msg } from "gt-react";

export interface HumanGateBlocker {
  readonly kind: "approval" | "user_input" | "proposal_card" | "human_only_wait";
  readonly label: string;
  readonly runId?: string;
  readonly questionKey?: string;
}
type GateState = "no_thread" | "loading" | "blocked" | "clear";
export interface DirectModeGateResult {
  readonly state: GateState;
  readonly blockers: ReadonlyArray<HumanGateBlocker>;
  readonly detail: string | null;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
export const isHumanOnlyWorkflowQuestion = (q: WorkflowQuestion): boolean =>
  isRecord(q.request) &&
  (q.request.humanOnly === true || (isRecord(q.request.data) && isRecord(q.request.data.review)));

type GateProjection = Pick<Projection, "runtimeRequests" | "turnItems"> & {
  readonly runs?: ReadonlyArray<Pick<Projection["runs"][number], "id" | "status">>;
};
export function detectThreadHumanGates(
  input: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId | null;
    readonly threadStatus: EnvironmentThreadStatus;
    readonly projection: GateProjection | null;
    readonly shellHasPendingApprovals: boolean;
    readonly shellHasPendingRuntimeRequest?: boolean;
    readonly liveLoaded: boolean;
    /** Only suppress older tag-page results. A fresh thread read can add waits to listed runs. */
    readonly liveRunIds?: ReadonlySet<string>;
    readonly liveQuestions: ReadonlyArray<WorkflowQuestion>;
    readonly hasUnlistedQuestions: boolean;
    readonly botQuestionsLoaded: boolean;
    readonly botQuestionsError: boolean;
    readonly botQuestionsHasMore?: boolean;
    readonly botQuestions: ReadonlyArray<WorkflowQuestion>;
  },
  resolve: M = mSource,
): DirectModeGateResult {
  const { projection, threadId, threadStatus, hasUnlistedQuestions } = input;
  const blockers: HumanGateBlocker[] = [];
  const result = (state: GateState, detail: string | null) => ({ state, blockers, detail });
  if (threadId === null)
    return result(
      "no_thread",
      resolve(
        msg("No active thread is bound to this bot yet. Start a mission in # Team Room first."),
      ),
    );
  const incomplete = input.botQuestionsError || input.botQuestionsHasMore;
  const loading = !input.liveLoaded || threadStatus !== "live" || !projection;
  if (loading || incomplete || !input.botQuestionsLoaded)
    return result(
      "loading",
      threadStatus === "deleted"
        ? resolve(msg("The bot's thread no longer exists on this environment."))
        : incomplete
          ? resolve(msg("Could not verify workflow waits on this thread. Retry before sending."))
          : resolve(
              msg(
                "Waiting for live thread and workflow gate status before allowing direct messages.",
              ),
            ),
    );

  const { approvals, userInputs } = derivePendingThreadRequests({
    ...projection,
    nodes: [],
    attempts: [],
  });
  if (approvals.length || input.shellHasPendingApprovals)
    blockers.push({
      kind: "approval",
      label:
        approvals.length > 1
          ? resolve(msg`${{ count: approvals.length }} pending approval requests on this thread`)
          : resolve(msg("Pending approval request on this thread")),
    });
  const shellInput =
    input.shellHasPendingRuntimeRequest && !input.shellHasPendingApprovals && !approvals.length;
  if (
    shellInput ||
    projection.runtimeRequests.some((r) => r.status === "pending" && r.kind === "user_input")
  )
    blockers.push({
      kind: "user_input",
      label:
        userInputs.length > 1
          ? resolve(
              msg`${{ count: userInputs.length }} pending user-input questions on this thread`,
            )
          : resolve(msg("Pending user-input request on this thread")),
    });
  const proposals = projection.turnItems.filter(
    (item) =>
      item.type === "system_notice" &&
      item.proposalCard?.decision === "pending" &&
      !projection.runs?.some((run) => run.id === item.runId && run.status === "rolled_back"),
  );
  if (proposals.length)
    blockers.push({
      kind: "proposal_card",
      label:
        proposals.length > 1
          ? resolve(
              msg`${{ count: proposals.length }} pending proposal cards awaiting owner decision`,
            )
          : resolve(msg("Pending proposal card awaiting owner decision")),
    });

  const seen = new Set<string>();
  const extra = hasUnlistedQuestions
    ? input.botQuestions.filter((q) => !input.liveRunIds?.has(q.runId))
    : input.botQuestions;
  for (const q of [...input.liveQuestions, ...extra]) {
    if (q.thread?.threadId !== threadId || !isHumanOnlyWorkflowQuestion(q)) continue;
    if (q.thread.environmentId !== null && q.thread.environmentId !== input.environmentId) continue;
    const key = `${q.runId}\0${q.name}\0${q.askedAt}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const title =
      isRecord(q.request) && typeof q.request.title === "string" && q.request.title.trim();
    blockers.push({
      kind: "human_only_wait",
      questionKey: key,
      label: resolve(msg`Open human-only workflow gate: ${{ title: title || q.name }}`),
      runId: q.runId,
    });
  }
  return blockers.length
    ? result(
        "blocked",
        resolve(
          msg("Resolve open human gates on this thread before messaging this specialist directly."),
        ),
      )
    : result("clear", null);
}

const BADGE_BY_TIER = {
  host_enforced: "success",
  detect_and_stop: "warning",
  unsupported: "error",
  advisory: "outline",
} as const;
export const enforcementBadgeVariant = (tier: WorkflowEnforcementTier) => BADGE_BY_TIER[tier];

const MAX_ROOM_NOTE_CHARS = 1_200;
export function formatDirectModeRoomNote(
  botId: string,
  text: string,
  kind: "direct_message" | "exit",
): string {
  const clean = text.replace(/\s+/g, " ").trim();
  const prefix =
    kind === "direct_message"
      ? `Owner messaged @${botId} directly (bypassed Coordinator): `
      : `Owner exited direct mode with @${botId}: `;
  const avail = Math.max(32, MAX_ROOM_NOTE_CHARS - prefix.length);
  return `${prefix}${clean.length <= avail ? clean : `${clean.slice(0, avail - 1)}…`}`;
}

export function buildEnforcementPolicyTags(
  enf: WorkflowEnforcementStatus,
  resolve: M = mSource,
): string[] {
  return [
    ...(enf.readOnly ? ["readOnly"] : []),
    ...enf.writeRoots.map((w) => `writeRoot: ${w}`),
    ...enf.disallowedTools.map((tool) => resolve(msg`disallowed: ${{ tool }}`)),
    ...(!enf.allowWorkflowControl ? [resolve(msg("no workflow control"))] : []),
  ];
}

type Checkout = { readonly environmentId: string; readonly workspaceRoot: string };
export const checkoutKey = (c: Checkout) => `${c.environmentId}\0${normPath(c.workspaceRoot)}`;

/** Never substitutes a checkout: several unnamed ones must be chosen, a missing one is refused. */
export function resolveSpecialistCheckout<M extends Checkout>(
  members: ReadonlyArray<M>,
  env?: string,
  root?: string,
) {
  const matches = members.filter(
    (m) =>
      (!env || m.environmentId === env) && (!root || normPath(m.workspaceRoot) === normPath(root)),
  );
  const member = (env && root) || members.length === 1 ? (matches[0] ?? null) : null;
  const status: "resolved" | "choose" | "disconnected" = member
    ? "resolved"
    : matches.length > 0
      ? "choose"
      : "disconnected";
  return { status, member, showPicker: members.length > 1 || (members.length > 0 && !member) };
}

type ProjectCheckout = Checkout & {
  readonly id: string;
  readonly archivedAt?: string | null | undefined;
  readonly isScratch?: boolean | undefined;
};
/**
 * The checkout in use on a Bot page (`page`) or a code thread, and what links to it must carry.
 * `group.members` holds one record per folder, so a thread is looked up in `projects` instead: its
 * own record may have lost its folder to a newer duplicate.
 */
export function resolveActiveCheckout<M extends ProjectCheckout>(
  projects: ReadonlyArray<ProjectCheckout>,
  group:
    | {
        readonly members: ReadonlyArray<M>;
        readonly refs: ReadonlyArray<{
          readonly environmentId: string;
          readonly projectId: string;
        }>;
      }
    | undefined,
  page: { readonly env?: string | undefined; readonly root?: string | undefined } | undefined,
  thread: { readonly environmentId: string; readonly projectId: string | null } | null,
  connectedIds: ReadonlyArray<string>,
) {
  const isHome = (environmentId: string, projectId: string) =>
    environmentId === thread?.environmentId && projectId === thread.projectId;
  const home = group?.refs.some((ref) => isHome(ref.environmentId, ref.projectId))
    ? projects.find((p) => isHome(p.environmentId, p.id))
    : undefined;
  const { env, root } = page ?? { env: thread?.environmentId, root: home?.workspaceRoot };
  const isLive = (p: ProjectCheckout) => p.archivedAt == null && !p.isScratch;
  const live = group?.members.filter(isLive) ?? [];
  // A thread must be known to be in this project, never matched to it by computer alone.
  const confirmed = page !== undefined || thread === null || (home && isLive(home));
  const { status, member: named } = resolveSpecialistCheckout(confirmed ? live : [], env, root);
  const search = { env: named?.environmentId ?? env, root: named?.workspaceRoot ?? root };
  // Checked after resolving, so an offline checkout is refused and never narrows the choice to another.
  if (named && !connectedIds.includes(named.environmentId))
    return { status: "disconnected" as const, member: null, search };
  return { status, member: named, search: status === "choose" ? {} : search };
}
