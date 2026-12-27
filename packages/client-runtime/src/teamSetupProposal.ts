import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  BotTeamSettings,
  TeamSetupProposal,
  WorkflowAnswerTeamSetupProposalInput,
} from "@t3tools/contracts/workflow";
import { mSource, msg, type M } from "gt-i18n";

type Maker = BotTeamSettings["makers"][number];

const STATUS = {
  pending: { label: msg("Pending review"), closed: null },
  accepted: { label: msg("Accepted & saved"), closed: msg("This proposal was already accepted.") },
  declined: { label: msg("Declined"), closed: msg("This proposal was already declined.") },
  superseded: {
    label: msg("Superseded by newer proposal"),
    closed: msg("A newer proposal replaced it."),
  },
} as const;

const CHECK_MODE_LABEL = {
  scoped_copy: msg("In a temporary copy of the project"),
  git_worktree: msg("In a temporary Git worktree"),
  direct_draft: msg("In your project folder, only told where the draft is"),
} as const;

const COORDINATOR_LABEL = {
  default: msg("Default (Claude)"),
  "fast-gemini": msg("Fast (Gemini)"),
} as const;

const TIER_TONE = {
  host_enforced: "strong",
  detect_and_stop: "caution",
  advisory: "warning",
  unsupported: "warning",
} as const;

// Quoted where a join would hide a boundary or match a translated sentinel (e.g. "none", "not limited").
const word = (value: string, reserved: ReadonlyArray<string> = []) =>
  /^$|[\s,"]/u.test(value) || reserved.includes(value) ? JSON.stringify(value) : value;

const list = (
  values: ReadonlyArray<string>,
  resolve: M,
  extraReserved: ReadonlyArray<string> = [],
) => {
  const emptyLabel = resolve(
    msg({ context: "empty list of files or folders in team setup settings" })`none`,
  );
  if (values.length === 0) return emptyLabel;
  const reserved = [emptyLabel, ...extraReserved];
  const joined = values.map((value) => word(value, reserved)).join(", ");
  return reserved.includes(joined)
    ? values.map((value) => JSON.stringify(value)).join(", ")
    : joined;
};

const modelPart = (value: string) => (/^$|[\s/"()]/u.test(value) ? JSON.stringify(value) : value);
const optionToken = (value: string) =>
  /^$|[\s":,()]/u.test(value) ? JSON.stringify(value) : value;
const optionValue = (value: string | boolean) =>
  typeof value === "boolean"
    ? String(value)
    : value === "true" || value === "false"
      ? JSON.stringify(value)
      : optionToken(value);

const modelText = (model: Maker["model"], resolve: M) => {
  const defaultLabel = resolve(msg("the default model"));
  if (model === undefined) return defaultLabel;
  const options = (model.options ?? [])
    .map(({ id, value }) => `${optionToken(id)}: ${optionValue(value)}`)
    .join(", ");
  const suffix = options && ` (${options})`;
  const rendered = `${modelPart(model.instanceId)}/${modelPart(model.model)}${suffix}`;
  return rendered === defaultLabel
    ? `${JSON.stringify(model.instanceId)}/${JSON.stringify(model.model)}${suffix}`
    : rendered;
};

const modelKey = (model: Maker["model"]) =>
  model === undefined
    ? "default"
    : JSON.stringify([
        model.instanceId,
        model.model,
        (model.options ?? []).map(({ id, value }) => [id, value]),
      ]);

const BOTS_OFF = msg("Bots are off on this server. Turn them on in its Settings → Labs → Bots.");

type Fields = ReadonlyArray<readonly [label: string, text: string, canonical: string]>;

/** Every setting outside the makers, since accepting saves and trusts all of them. */
const teamFields = ({ coordinator, check, reviewer }: BotTeamSettings, resolve: M): Fields => {
  const notLimited = resolve(msg("not limited"));
  return [
    [
      resolve(msg("Coordinator")),
      resolve(COORDINATOR_LABEL[coordinator.preset]),
      coordinator.preset,
    ],
    [resolve(msg("Check runs")), resolve(CHECK_MODE_LABEL[check.mode]), check.mode],
    [
      resolve(msg("Check command")),
      [check.command, ...check.args].map((value) => word(value)).join(" "),
      JSON.stringify([check.command, ...check.args]),
    ],
    [resolve(msg("Check files")), list(check.files, resolve), JSON.stringify(check.files)],
    [
      resolve(msg("Folders copied for the check")),
      check.roots ? list(check.roots, resolve, [notLimited]) : notLimited,
      check.roots === undefined ? "unrestricted" : JSON.stringify(check.roots),
    ],
    [
      resolve(msg("Cross-family reviewer")),
      reviewer.enabled
        ? resolve(msg({ context: "setting toggle state" })`on`)
        : resolve(msg({ context: "setting toggle state" })`off`),
      String(reviewer.enabled),
    ],
    [
      resolve(msg("Reviewer runs on")),
      modelText(reviewer.model, resolve),
      modelKey(reviewer.model),
    ],
  ];
};

const makerFields = ({ name, job, writeRoots, model }: Maker, resolve: M): Fields => [
  [resolve(msg({ context: "bot maker setting field" })`name`), name, JSON.stringify(name)],
  [resolve(msg({ context: "bot maker setting field" })`job`), job, JSON.stringify(job)],
  [
    resolve(msg({ context: "bot maker setting field, followed by folder list" })`writes in`),
    list(writeRoots, resolve),
    JSON.stringify(writeRoots),
  ],
  [
    resolve(msg({ context: "bot maker setting field, followed by model name" })`runs on`),
    modelText(model, resolve),
    modelKey(model),
  ],
];

const changedFields = (before: Fields, after: Fields, prefix = "") =>
  after.flatMap(([label, text, canonical], index) => {
    const previous = before[index];
    return previous?.[2] === canonical ? [] : [`${prefix}${label}: ${previous?.[1]} → ${text}`];
  });

const makerTitle = ({ id, name }: Maker) => `${name} (${id})`;
const fieldLines = (fields: Fields) => fields.map(([label, text]) => `${label}: ${text}`);
const addedMaker = (maker: Maker, resolve: M) =>
  resolve(
    msg`Add ${{ maker: makerTitle(maker) }}: ${{ details: fieldLines(makerFields(maker, resolve).slice(1)).join("; ") }}`,
  );

function changeLines(before: BotTeamSettings | null, after: BotTeamSettings, resolve: M) {
  if (before === null) {
    return [
      resolve(msg("No readable team settings to compare with, so this is the whole team.")),
      ...after.makers.map((maker) => addedMaker(maker, resolve)),
      ...fieldLines(teamFields(after, resolve)),
    ];
  }
  const old = new Map(before.makers.map((maker) => [maker.id, maker]));
  const kept = new Set(after.makers.map(({ id }) => id).filter((id) => old.has(id)));
  const oldOrderIds = [...old.keys()].filter((id) => kept.has(id));
  const newOrderIds = [...kept];
  const orderChanged =
    oldOrderIds.length !== newOrderIds.length ||
    oldOrderIds.some((id, index) => id !== newOrderIds[index]);
  const lines = [
    ...after.makers.flatMap((maker) => {
      const previous = old.get(maker.id);
      return previous === undefined
        ? [addedMaker(maker, resolve)]
        : changedFields(
            makerFields(previous, resolve),
            makerFields(maker, resolve),
            `${makerTitle(maker)} `,
          );
    }),
    ...before.makers
      .filter(({ id }) => !kept.has(id))
      .map((maker) => resolve(msg`Remove ${{ maker: makerTitle(maker) }}`)),
    ...(orderChanged
      ? [
          resolve(
            msg`Bot order: ${{ before: list(oldOrderIds, resolve) }} → ${{ after: list(newOrderIds, resolve) }}`,
          ),
        ]
      : []),
    ...changedFields(teamFields(before, resolve), teamFields(after, resolve)),
  ];
  return lines.length === 0 ? [resolve(msg("No changes to the team settings."))] : lines;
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
    readonly resolve?: M;
  },
) {
  const resolve = options.resolve ?? mSource;
  const isInherited = options.currentThreadId !== proposal.originatingThreadId;
  const status = STATUS[proposal.status];
  const declineDisabledReason =
    (status.closed === null ? null : resolve(status.closed)) ??
    (isInherited ? resolve(msg("Only the original chat can answer this proposal.")) : null) ??
    (options.canAccept ? null : resolve(msg("You don't have permission to answer this proposal.")));
  const acceptDisabledReason =
    declineDisabledReason ?? (options.botsEnabled ? null : resolve(BOTS_OFF));
  return {
    canAnswer: declineDisabledReason === null,
    isInherited,
    acceptDisabledReason,
    declineDisabledReason,
    statusLabel: resolve(status.label),
    checkModeLabel: resolve(CHECK_MODE_LABEL[proposal.proposedSettings.check.mode]),
    changes: changeLines(proposal.beforeSettings, proposal.proposedSettings, resolve),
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
