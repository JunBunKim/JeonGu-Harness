import { isSafeRelativeSourcePath } from "./safeRelativePath.ts";

export const SETUP_GITIGNORE_ENTRIES = [
  ".jeongu/bot-staging/",
  ".jeongu/bot-backup/",
  ".jeongu/room-log.ndjson",
  // Rewritten by every mission, so a tracked one would leave the project always changed in Git.
  "team/*/thread.json",
] as const;

export const BOT_ID_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/;
export const ARCHIVE_ID_PATTERN =
  /^(?!(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$))[a-z0-9](?:[a-z0-9._-]{0,126}[a-z0-9_-])?$/i;
const WORKFLOW_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,127}$/;

export type SetupCoordinatorPreset = "default" | "fast-gemini";

export interface SetupMakerBlueprint {
  readonly id: string;
  readonly name: string;
  readonly job: string;
  readonly writeRoots: ReadonlyArray<string>;
}

export interface SetupTeamBlueprint {
  readonly coordinatorPreset: SetupCoordinatorPreset;
  readonly makers: ReadonlyArray<SetupMakerBlueprint>;
  readonly blindCriticEnabled: boolean;
  readonly cliCheckCommand?: string | undefined;
  readonly cliCheckArgs?: ReadonlyArray<string> | undefined;
}

export interface RenderedTeamProfile {
  readonly botId: string;
  readonly relativePath: string;
  readonly contents: string;
}

export interface RenderedTeamBlueprint {
  readonly workflowName: string;
  readonly workflowFileName: string;
  readonly workflowSource: string;
  readonly teamJson: string;
  readonly profiles: ReadonlyArray<RenderedTeamProfile>;
  readonly permissionSummary: ReadonlyArray<string>;
}

export interface UnifiedDiffLine {
  readonly kind: "same" | "add" | "remove";
  readonly text: string;
}

const STAGE = ".jeongu/bot-staging/<runId>/";
export const DEFAULT_MAKER_MODEL = {
  instanceId: "claudeAgent",
  model: "claude-opus-5-6",
  options: [{ id: "effort", value: "high" }],
};

const RESERVED_BOT_IDS = new Set([
  "coordinator",
  "team",
  "retired-bots",
  "bot-staging",
  "bot-backup",
]);

const UNSAFE_SEGMENT =
  /^(?:$|\s|~$|\.git$|\.jeongu$|(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$))|[.\s]$|[%\\:*?"<>|\u0000-\u001f\u007f]/i;

export const normWriteRoot = (raw: string): string | null => {
  const trimmed = raw.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  return isSafeRelativeSourcePath(trimmed) &&
    !trimmed.split("/").some((s) => UNSAFE_SEGMENT.test(s))
    ? trimmed
    : null;
};

export function validateTeamBlueprint(
  input: SetupTeamBlueprint,
):
  | { readonly ok: true; readonly value: SetupTeamBlueprint }
  | { readonly ok: false; readonly problem: string } {
  if (input.coordinatorPreset !== "default" && input.coordinatorPreset !== "fast-gemini") {
    return { ok: false, problem: "Unsupported coordinator preset." };
  }
  if (!Array.isArray(input.makers) || input.makers.length === 0 || input.makers.length > 6) {
    return { ok: false, problem: "Blueprint must define between 1 and 6 maker bots." };
  }
  const seen = new Set<string>();
  const makers: SetupMakerBlueprint[] = [];
  for (const raw of input.makers) {
    const [id, name, job] = [raw.id.trim(), raw.name.trim(), raw.job.trim()];
    if (!BOT_ID_PATTERN.test(id) || UNSAFE_SEGMENT.test(id) || RESERVED_BOT_IDS.has(id)) {
      return { ok: false, problem: `Invalid maker bot id "${raw.id}".` };
    }
    if (seen.has(id)) return { ok: false, problem: `Duplicate maker bot id "${id}".` };
    seen.add(id);
    if (!name || name.length > 80)
      return { ok: false, problem: `Maker "${id}" needs a short name.` };
    if (!job || job.length > 200)
      return { ok: false, problem: `Maker "${id}" needs a concise job.` };
    const roots: string[] = [];
    for (const r of raw.writeRoots) {
      const clean = normWriteRoot(r);
      if (!clean) return { ok: false, problem: `Maker "${id}" has unsafe writeRoot "${r}".` };
      if (!roots.includes(clean)) roots.push(clean);
    }
    if (roots.length === 0) {
      return { ok: false, problem: `Maker "${id}" must declare at least one safe writeRoot.` };
    }
    makers.push({ id, name, job, writeRoots: roots });
  }
  const cliCheckCommand = input.cliCheckCommand?.trim() || undefined;
  if (input.blindCriticEnabled && !cliCheckCommand) {
    return { ok: false, problem: "A blind critic requires a CLI check command." };
  }
  if (cliCheckCommand && (/[\r\n\0]/.test(cliCheckCommand) || cliCheckCommand.length > 160)) {
    return { ok: false, problem: "CLI check command contains invalid characters." };
  }
  const cliCheckArgs = cliCheckCommand
    ? (input.cliCheckArgs ?? []).map((a) => a.trim()).filter((a) => a.length > 0)
    : undefined;
  if (cliCheckArgs?.some((a) => /[\r\n\0]/.test(a) || a.length > 200)) {
    return { ok: false, problem: "CLI check arguments contain invalid characters." };
  }
  return {
    ok: true,
    value: {
      coordinatorPreset: input.coordinatorPreset,
      makers,
      blindCriticEnabled: Boolean(input.blindCriticEnabled),
      ...(cliCheckCommand ? { cliCheckCommand, cliCheckArgs } : {}),
    },
  };
}

export function renderTeamBlueprint(
  workflowName: string,
  validated: SetupTeamBlueprint,
): RenderedTeamBlueprint {
  if (!WORKFLOW_NAME_PATTERN.test(workflowName) || UNSAFE_SEGMENT.test(workflowName)) {
    throw new Error(`Invalid workflow name "${workflowName}".`);
  }
  const checked = validateTeamBlueprint(validated);
  if (!checked.ok) throw new Error(checked.problem);
  const team = checked.value;
  const fast = team.coordinatorPreset === "fast-gemini";
  const workflowFileName = `${workflowName}.ts`;
  const questionTimeout = "7 days";
  const workflowSource = String.raw`// Generated by JeonGu Day-0 Setup Architect. Review before saving.
const { workflow, agent, ask, check, stop, tags, title, buildCoordinatorLaunch, buildWarmMakerStep,
  bindWarmMakerThread, runGatedCritic, promoteStagedReviewOutputs, archiveRejectedStagingRun } = T3;
const team = ${JSON.stringify(team, null, 2)};
const timeout = ${JSON.stringify(questionTimeout)};
const MakerOutput = Schema.Struct({
  summary: Schema.String,
  items: Schema.Array(Schema.Struct({
    id: Schema.String, path: Schema.String, targetPath: Schema.String, label: Schema.String,
  })),
});
const safe = (path: string) => path.split("/").every(part => !${UNSAFE_SEGMENT}.test(part));

export default workflow(${JSON.stringify(workflowName)}, {
  version: 1, triggers: [], asks: { review: "Review", clarify: "Clarification" },
  payload: Schema.Struct({
    projectId: Schema.String, projectRoot: Schema.String, prompt: Schema.String,
    roomContext: Schema.optional(Schema.Array(Schema.Unknown)),
  }),
}, Effect.fn(function* (payload, run) {
  const { projectId, projectRoot, prompt, roomContext } = payload;
  yield* title(prompt.slice(0, 72));
  yield* tags(["bot:coordinator", "now:coordinator"]);
  const context = roomContext?.length ? "\nRoom notes: " + JSON.stringify(roomContext.slice(-20)).slice(-16384) : "";
  let request = prompt;
  const routeRequest = (name: string) => agent(name, buildCoordinatorLaunch({
    project: projectId, preset: team.coordinatorPreset,
    brief: "Choose an exact targetBot for delegate or revise. Makers: " +
      JSON.stringify(team.makers) + context + "\nRequest: " + request,
  }).agentOptions);
  let { value: route } = yield* routeRequest("coordinator");
  if (route.action === "ask_human") {
    const answer = yield* ask("clarify", {
      kind: "clarify", humanOnly: true, timeout,
      title: [route.reason, route.brief].filter(Boolean).join(" ") || "Clarify your request",
      choices: [{ value: "Answer", requireReason: true }, "Cancel"],
    });
    if (Option.isNone(answer) || answer.value.choice !== "Answer") return yield* stop("Unanswered");
    request += "\nOwner clarification: " + answer.value.reason;
    route = (yield* routeRequest("reroute")).value;
  }
  if (route.action === "noop" || route.action === "ask_human") return yield* stop(route.reason);
  if (route.action !== "delegate" && route.action !== "revise") return yield* stop("Invalid route");
  const maker = team.makers.find(m => m.id === route.targetBot);
  if (!maker) return yield* stop("Unknown or missing target bot");
  yield* tags(["bot:" + maker.id, "now:" + maker.id]);

  const stagingDir = ".jeongu/bot-staging/" + run.id;
  const instructions = "\nWrite only under " + stagingDir + "/. Return all staged files with project-relative " +
    "path and targetPath using forward slashes. Only the owner can promote to " + JSON.stringify(maker.writeRoots);
  let brief = route.brief + instructions;
  let handle;
  for (let round = 1; round <= 5; round++) {
    const makerStep = "maker-r" + round;
    const launch = yield* buildWarmMakerStep({
      ...(handle ? { thread: handle } : { project: projectId, stagingDir, model: ${JSON.stringify(DEFAULT_MAKER_MODEL)} }),
      brief, returns: MakerOutput,
    });
    const draft = yield* agent(makerStep, launch);
    if (!handle) handle = yield* bindWarmMakerThread(draft.thread);
    const { summary, items } = draft.value;
    if (!items.length || items.some(({ path, targetPath }) =>
      !path.startsWith(stagingDir + "/") || !safe(path.slice(stagingDir.length + 1)) ||
      !safe(targetPath) || !maker.writeRoots.some(root => targetPath.startsWith(root + "/"))
    )) return yield* stop("Missing or unsafe staged output");

    const checks = [];
    if (team.cliCheckCommand) {
      const stepName = "cli-r" + round;
      const result = yield* check(stepName, {
        command: team.cliCheckCommand, args: team.cliCheckArgs, cwd: projectRoot,
      });
      checks.push({ stepName, label: team.cliCheckCommand, provenance: "cli", status: result.passed ? "pass" : "fail" });
      if (team.blindCriticEnabled) {
        const criticStep = "critic-r" + round;
        const critic = yield* runGatedCritic({
          checks: [{ stepName, result }], makerFamily: "claude",
          critic: {
            project: projectId,
            brief: "Independently review these staged files against the request: " + request +
              "\nFiles: " + JSON.stringify(items.map(i => i.path)),
            model: { instanceId: "codex", model: "gpt-6.3-astra", options: [{ id: "reasoningEffort", value: "high" }] },
          },
          invoke: launch => agent(criticStep, launch),
        });
        if (!critic.skipped) checks.push({
          stepName: criticStep, label: "Blind critic", provenance: "blind_critic",
          status: critic.result.value.verdict, detail: critic.result.value.summary,
        });
      }
    }
    const review = {
      version: 1, projectRoot, summary, producerSteps: [makerStep], checks,
      items: items.map(item => ({ ...item, status: "changed" })),
    };
    const decision = yield* ask("review-r" + round, {
      kind: "review", humanOnly: true, approvalScope: "creative", data: { review },
      title: "Review " + maker.name + " draft", timeout,
      choices: [
        { value: "Approve", approves: true },
        { value: "Revise", approves: false, requireReason: true },
        { value: "Reject", approves: false },
      ],
    });
    if (Option.isSome(decision) && decision.value.choice === "Approve") {
      const { approvedRevisionHash } = decision.value;
      if (!approvedRevisionHash) return yield* stop("Missing approval hash");
      return yield* promoteStagedReviewOutputs({ projectRoot, review, approvedRevisionHash });
    }
    if (Option.isNone(decision) || decision.value.choice === "Reject" || round === 5) {
      yield* archiveRejectedStagingRun({ projectRoot });
      return yield* stop(Option.isNone(decision) ? "Unanswered" :
        decision.value.choice === "Reject" ? "Rejected" : "Revision limit reached");
    }
    request += "\nOwner revision: " + decision.value.reason;
    brief = "Revise according to the owner: " + decision.value.reason + instructions;
  }
}));
`;

  const profiles = renderTeamProfiles(team.coordinatorPreset, team.makers);
  const makerRootsText = team.makers.map((m) => `${m.id}: [${m.writeRoots.join(", ")}]`).join("; ");
  const permissionSummary: string[] = [
    `Workflow "${workflowFileName}" starts with triggers: [] (manual Team Room launch only).`,
    fast
      ? "Coordinator uses gemini-4-neon (medium): Detect-and-stop (after the fact): a write can land before the cancel takes effect."
      : "Coordinator uses claude-sonnet-5-5 (medium): Host-enforced read-only.",
    `Makers write only to ${STAGE} for this run. Bash, PowerShell and workflow control are disabled.`,
    `Only human approval of the reviewed revision promotes files under ${makerRootsText}.`,
    `Questions expire after ${questionTimeout}. Rejection, review expiration or a fifth revision request archives the staged drafts.`,
    `Git workspaces append only ${SETUP_GITIGNORE_ENTRIES.join(", ")} to .gitignore (drafts/ is never ignored).`,
  ];
  return {
    workflowName,
    workflowFileName,
    workflowSource,
    teamJson: `${JSON.stringify({ teamWorkflow: workflowName }, null, 2)}\n`,
    profiles,
    permissionSummary,
  };
}

export function renderTeamProfiles(
  preset: SetupCoordinatorPreset,
  makers: ReadonlyArray<SetupMakerBlueprint & { readonly model?: unknown }>,
): ReadonlyArray<RenderedTeamProfile> {
  const fast = preset === "fast-gemini";
  const coordinatorProfile = {
    id: "coordinator",
    name: "Coordinator",
    job: fast
      ? "Fast read-only team router (Detect-and-stop after the fact)"
      : "Read-only team router (Host-enforced)",
    primary: true,
    order: 0,
    picture: "avatar.png",
    model: fast
      ? {
          instanceId: "antigravity",
          model: "gemini-4-neon",
          options: [{ id: "thought_level", value: "medium" }],
        }
      : {
          instanceId: "claudeAgent",
          model: "claude-sonnet-5-5",
          options: [{ id: "effort", value: "medium" }],
        },
    may: ["Read workspace context", "Route requests to specialist makers", "Ask owner for review"],
    mayNot: ["Write workspace files", "Run shell commands", "Approve its own reviews"],
  };
  return [
    coordinatorProfile,
    ...makers.map(({ id, name, job, writeRoots, model }, index) => ({
      id,
      name,
      job,
      primary: false,
      order: index + 1,
      picture: "avatar.png",
      writeRoots: [STAGE],
      promotionRoots: writeRoots,
      model: model ?? DEFAULT_MAKER_MODEL,
      may: [
        `Write drafts only in ${STAGE} for this run`,
        `Propose promotion under ${writeRoots.join(", ")}`,
      ],
      mayNot: ["Run Bash or PowerShell", "Control workflows", "Write directly to destinations"],
    })),
  ].map((profile) => ({
    botId: profile.id,
    relativePath: `team/${profile.id}/profile.json`,
    contents: `${JSON.stringify(profile, null, 2)}\n`,
  }));
}

export function appendMissingGitignoreEntries(existing: string | null): {
  readonly nextContents: string;
  readonly added: ReadonlyArray<string>;
} {
  const base = existing ?? "";
  const present = new Set(
    base
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !l.startsWith("#")),
  );
  const added = SETUP_GITIGNORE_ENTRIES.filter((e) => !present.has(e));
  if (added.length === 0) return { nextContents: base, added: [] };
  const eol = base.includes("\r\n") ? "\r\n" : "\n";
  const prefix = base.length === 0 ? "" : base.endsWith("\n") ? base : `${base}${eol}`;
  return { nextContents: `${prefix}${added.join(eol)}${eol}`, added };
}

export function computeUnifiedLineDiff(
  before: string | null,
  after: string,
): ReadonlyArray<UnifiedDiffLine> {
  const a = before === null ? [] : before.replace(/\r\n/g, "\n").split("\n");
  const b = after.replace(/\r\n/g, "\n").split("\n");
  if (a.length === 0) return b.map((text) => ({ kind: "add", text }));
  if (a.length * b.length > 250_000) {
    return [
      ...a.map((text) => ({ kind: "remove" as const, text })),
      ...b.map((text) => ({ kind: "add" as const, text })),
    ];
  }
  const [m, n] = [a.length, b.length];
  const dp = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      dp[i]![j] = a[i] === b[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
    }
  }
  const out: UnifiedDiffLine[] = [];
  let [i, j] = [0, 0];
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      out.push({ kind: "same", text: a[i++]! });
      j++;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      out.push({ kind: "remove", text: a[i++]! });
    } else {
      out.push({ kind: "add", text: b[j++]! });
    }
  }
  while (i < m) out.push({ kind: "remove", text: a[i++]! });
  while (j < n) out.push({ kind: "add", text: b[j++]! });
  return out;
}
