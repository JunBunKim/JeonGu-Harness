/* oxlint-disable t3code/no-untranslated-copy -- JeonGu-only copy deferred per AGENTS.md */
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  BotTeamSettings,
  TeamSetupProposal,
  WorkflowAnswerTeamSetupProposalInput,
} from "@t3tools/contracts/workflow";

type Maker = BotTeamSettings["makers"][number];

const STATUS = {
  pending: { label: "Pending review", closed: null },
  accepted: { label: "Accepted & saved", closed: "This proposal was already accepted." },
  declined: { label: "Declined", closed: "This proposal was already declined." },
  superseded: { label: "Superseded by newer proposal", closed: "A newer proposal replaced it." },
} as const;

const CHECK_MODE_LABEL = {
  scoped_copy: "In a temporary copy of the project",
  git_worktree: "In a temporary Git worktree",
  direct_draft: "In your project folder, only told where the draft is",
} as const;

const COORDINATOR_LABEL = { default: "Default (Claude)", "fast-gemini": "Fast (Gemini)" } as const;

const TIER_TONE = {
  host_enforced: "strong",
  detect_and_stop: "caution",
  advisory: "warning",
  unsupported: "warning",
} as const;

// Quoted where a join would hide a boundary, so different words never read the same.
const word = (value: string) => (/^$|[\s,"]/u.test(value) ? JSON.stringify(value) : value);
const list = (values: ReadonlyArray<string>) => values.map(word).join(", ") || "none";

const modelText = (model: Maker["model"]) => {
  if (model === undefined) return "the default model";
  const options = (model.options ?? []).map(({ id, value }) => `${id}: ${value}`).join(", ");
  return `${model.instanceId}/${model.model}${options && ` (${options})`}`;
};

const BOTS_OFF = "Bots are off on this server. Turn them on in its Settings → Labs → Bots.";

type Fields = ReadonlyArray<readonly [label: string, text: string]>;

/** Every setting outside the makers, since accepting saves and trusts all of them. */
const teamFields = ({ coordinator, check, reviewer }: BotTeamSettings): Fields => [
  ["Coordinator", COORDINATOR_LABEL[coordinator.preset]],
  ["Check runs", CHECK_MODE_LABEL[check.mode]],
  ["Check command", [check.command, ...check.args].map(word).join(" ")],
  ["Check files", list(check.files)],
  ["Folders copied for the check", check.roots ? list(check.roots) : "not limited"],
  ["Cross-family reviewer", reviewer.enabled ? "on" : "off"],
  ["Reviewer runs on", modelText(reviewer.model)],
];

const makerFields = ({ name, job, writeRoots, model }: Maker): Fields => [
  ["name", name],
  ["job", job],
  ["writes in", list(writeRoots)],
  ["runs on", modelText(model)],
];

const changedFields = (before: Fields, after: Fields, prefix = "") =>
  after.flatMap(([label, text], index) => {
    const old = before[index]?.[1];
    return old === text ? [] : [`${prefix}${label}: ${old} → ${text}`];
  });

const makerTitle = ({ id, name }: Maker) => `${name} (${id})`;
const fieldLines = (fields: Fields) => fields.map(([label, text]) => `${label}: ${text}`);
const addedMaker = (maker: Maker) =>
  `Add ${makerTitle(maker)}: ${fieldLines(makerFields(maker).slice(1)).join("; ")}`;

function changeLines(before: BotTeamSettings | null, after: BotTeamSettings) {
  if (before === null) {
    return [
      "No readable team settings to compare with, so this is the whole team.",
      ...after.makers.map(addedMaker),
      ...fieldLines(teamFields(after)),
    ];
  }
  const old = new Map(before.makers.map((maker) => [maker.id, maker]));
  const kept = new Set(after.makers.map(({ id }) => id).filter((id) => old.has(id)));
  const oldOrder = list([...old.keys()].filter((id) => kept.has(id)));
  const newOrder = list([...kept]);
  const lines = [
    ...after.makers.flatMap((maker) => {
      const previous = old.get(maker.id);
      return previous === undefined
        ? [addedMaker(maker)]
        : changedFields(makerFields(previous), makerFields(maker), `${makerTitle(maker)} `);
    }),
    ...before.makers
      .filter(({ id }) => !kept.has(id))
      .map((maker) => `Remove ${makerTitle(maker)}`),
    ...(oldOrder === newOrder ? [] : [`Bot order: ${oldOrder} → ${newOrder}`]),
    ...changedFields(teamFields(before), teamFields(after)),
  ];
  return lines.length === 0 ? ["No changes to the team settings."] : lines;
}

/** What a team setup card shows and allows. The server checks every answer again. */
export function buildTeamSetupProposalView(
  proposal: TeamSetupProposal,
  options: {
    /** The thread the card is shown in, which for a fork is not the one that can answer it. */
    readonly currentThreadId: ThreadId;
    /** Whether this session may operate the server, which declining needs as well. */
    readonly canAccept: boolean;
    readonly botsEnabled: boolean;
  },
) {
  const isInherited = options.currentThreadId !== proposal.originatingThreadId;
  const declineDisabledReason =
    STATUS[proposal.status].closed ??
    (isInherited ? "Only the original chat can answer this proposal." : null) ??
    (options.canAccept ? null : "You don't have permission to answer this proposal.");
  const acceptDisabledReason = declineDisabledReason ?? (options.botsEnabled ? null : BOTS_OFF);
  return {
    canAnswer: declineDisabledReason === null,
    isInherited,
    acceptDisabledReason,
    declineDisabledReason,
    statusLabel: STATUS[proposal.status].label,
    checkModeLabel: CHECK_MODE_LABEL[proposal.proposedSettings.check.mode],
    changes: changeLines(proposal.beforeSettings, proposal.proposedSettings),
    enforcementBadges: proposal.enforcementBadges.map((badge) => ({
      ...badge,
      tone: TIER_TONE[badge.tier],
    })),
    directDraftWarning: proposal.directDraftWarning,
    checkFiles: proposal.checkFiles.map(({ path, sha256 }) => ({
      path,
      shortHash: sha256.slice(0, 12),
    })),
  };
}

export type TeamSetupProposalView = ReturnType<typeof buildTeamSetupProposalView>;

export const buildTeamSetupAnswerInput = (
  { originatingThreadId, projectId, proposalId, expectedRevision }: TeamSetupProposal,
  action: "accept" | "decline",
): WorkflowAnswerTeamSetupProposalInput => ({
  originatingThreadId,
  projectId,
  proposalId,
  action,
  expectedRevision,
});
