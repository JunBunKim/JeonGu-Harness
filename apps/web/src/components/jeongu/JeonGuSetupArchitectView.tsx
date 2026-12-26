// oxlint-disable t3code/no-untranslated-copy -- JeonGu-owned Bot UX V1 Setup Architect defers gt-react translations until post-release
import { useAtomValue } from "@effect/atom-react";
import {
  WorkflowSetupTeamBlueprint,
  type WorkflowApplyTeamBlueprintResult,
} from "@t3tools/contracts/workflow";
import {
  computeUnifiedLineDiff,
  renderTeamBlueprint,
  type SetupCoordinatorPreset,
  validateTeamBlueprint,
} from "@t3tools/shared/teamBlueprint";
import { Link } from "@tanstack/react-router";
import { ChevronRightIcon } from "lucide-react";
import * as Schema from "effect/Schema";
import { useRef, useState, type ComponentProps } from "react";
import { isElectron } from "../../env";
import { randomUUID } from "../../lib/utils";
import type { SidebarProjectGroupMember } from "../../sidebarProjectGrouping";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment as server } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SidebarInset, useSidebar } from "../ui/sidebar";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { checkoutName } from "./jeonguBotsHome.logic";
import { BotTeamStatus } from "./JeonGuBotTeamStatus";
import { JeonGuSetupApprovalCard, setupCommandError, sha256Hex } from "./JeonGuSetupApprovalCard";
import { JeonGuSetupConfigCard, type SetupMakerRow } from "./JeonGuSetupConfigCard";
import { EMPTY_LAUNCH, RecentConsultations, SetupPrompt } from "./JeonGuSetupLaunchpad";
import { JeonGuSetupScanCard } from "./JeonGuSetupScanCard";
import { checkoutKey, resolveSpecialistCheckout } from "./jeonguSpecialistView.logic";
import { useBotProjects } from "./useBotProjects";
import { useBotComputers } from "./useBotsEnabled";

const commandOptions = { reportFailure: false };
const isTeam = Schema.is(WorkflowSetupTeamBlueprint);

function readTeam(source: string | null) {
  const parts = source?.slice(0, 1_048_576).split(/^const team = /m, 3);
  if (parts?.length !== 2) return;
  const literal = /^(\{[\s\S]*?\});(?:\r?\n|$)/.exec(parts[1]!)?.[1];
  if (!literal) return;
  try {
    const parsed: unknown = JSON.parse(literal);
    if (!isTeam(parsed)) return;
    const result = validateTeamBlueprint(parsed);
    return result.ok ? result.value : undefined;
  } catch {
    return;
  }
}

type Target = { projectKey: string; member: SidebarProjectGroupMember };

function newMaker(rowKey: string, n?: number): SetupMakerRow {
  return {
    rowKey,
    id: n ? `maker-${n}` : "maker",
    name: n ? `Maker ${n}` : "Maker",
    job: "Drafts deliverables under staging",
    roots: "drafts",
  };
}

const EMPTY_DRAFT = {
  preset: null as SetupCoordinatorPreset | null,
  blindCritic: null as boolean | null,
  cli: null as { command: string; args: readonly string[] } | null,
  edits: {} as Record<string, Partial<SetupMakerRow> | null>,
  added: [] as readonly SetupMakerRow[],
};
const useDraft = () => useState(EMPTY_DRAFT);

function Workspace({ target, empty }: { target: Target | undefined; empty: string }) {
  const state = useDraft();
  // Kept here, so what was typed outlives a computer that drops off for a moment.
  const [launch, setLaunch] = useState(EMPTY_LAUNCH);
  return target ? (
    <div className="flex min-h-0 flex-1 flex-col gap-6 overflow-y-auto p-4">
      <Launchpad target={target} draft={launch} onDraft={setLaunch} />
      <SetupBody member={target.member} projectKey={target.projectKey} state={state} />
    </div>
  ) : (
    <p className="p-4 text-xs text-muted-foreground">{empty}</p>
  );
}

function Launchpad({
  target: { member, projectKey },
  ...prompt
}: { target: Target } & Pick<ComponentProps<typeof SetupPrompt>, "draft" | "onDraft">) {
  const { environmentId, id: projectId } = member;
  const place = { environmentId, projectId, projectKey };
  const team = useEnvironmentQuery(server.botTeam({ environmentId, input: { projectId } }));
  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-6">
      <BotTeamStatus team={team} />
      <SetupPrompt {...place} {...prompt} status={team.data?.verification.status ?? "none"} />
      <RecentConsultations {...place} />
    </div>
  );
}

function SetupBody({ projectKey, member, state }: Target & { state: ReturnType<typeof useDraft> }) {
  const [draft, setDraft] = state;
  const { environmentId: envId, id: projectId, workspaceRoot } = member;
  const scan = useEnvironmentQuery(
    server.workflowSetupScan({ environmentId: envId, input: { projectId } }),
  );
  const canApply = useAtomValue(server.applyTeamBlueprint.permissionAtom(envId)) && !scan.isPending;
  const canRetire = useAtomValue(server.retireWorkflowBot.permissionAtom(envId)) && !scan.isPending;
  const canRestore =
    useAtomValue(server.restoreRetiredWorkflowBot.permissionAtom(envId)) && !scan.isPending;
  const applyCmd = useAtomCommand(server.applyTeamBlueprint, commandOptions);
  const retireCmd = useAtomCommand(server.retireWorkflowBot, commandOptions);
  const restoreCmd = useAtomCommand(server.restoreRetiredWorkflowBot, commandOptions);
  const busyRef = useRef(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [applied, setApplied] = useState<WorkflowApplyTeamBlueprintResult | null>(null);
  const [note, setNote] = useState<string | null>(null);

  const { data } = scan;
  if (scan.isPending && !data)
    return <p className="p-4 text-xs text-muted-foreground">Scanning workspace (read-only)…</p>;
  if (scan.error)
    return (
      <div role="alert" className="flex items-center gap-2 p-4 text-xs text-destructive">
        <span>{scan.error}</span>
        <Button size="xs" variant="outline" onClick={() => scan.refresh()}>
          Retry
        </Button>
      </div>
    );
  if (!data) return null;

  const { activeBots, retiredBots, hasTeamJson, existingWorkflowSource: source } = data;
  const saved = readTeam(source);
  const preset = draft.preset ?? saved?.coordinatorPreset ?? "default";
  const blindCritic = draft.blindCritic ?? saved?.blindCriticEnabled ?? false;
  const cmd = draft.cli?.command ?? saved?.cliCheckCommand ?? "";
  const args = draft.cli?.args ?? saved?.cliCheckArgs ?? [];
  const fresh = !hasTeamJson && !activeBots.length && !retiredBots.length && source === null;
  const existing = fresh
    ? [newMaker("default")]
    : activeBots
        .filter((b) => !b.primary)
        .map(({ id, name, job, writeRoots }) => ({
          rowKey: `existing:${id}`,
          id,
          name,
          job,
          roots: writeRoots.join(", ") || "drafts",
        }));
  const makers = [...existing, ...draft.added]
    .filter((m) => draft.edits[m.rowKey] !== null)
    .map((m) => ({ ...m, ...draft.edits[m.rowKey] }));
  const patchDraft = (patch: Partial<typeof draft>) => {
    setApplied(null);
    setDraft((d) => ({ ...d, ...patch }));
  };
  const edit = (key: string, patch: Partial<SetupMakerRow> | null) =>
    patchDraft({ edits: { ...draft.edits, [key]: patch && { ...draft.edits[key], ...patch } } });

  const validation = validateTeamBlueprint({
    coordinatorPreset: preset,
    makers: makers.map(({ id, name, job, roots }) => ({
      id,
      name,
      job,
      writeRoots: roots
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    })),
    blindCriticEnabled: Boolean(cmd) && blindCritic,
    ...(cmd ? { cliCheckCommand: cmd, cliCheckArgs: args } : {}),
  });
  const rendered = validation.ok ? renderTeamBlueprint(data.workflowName, validation.value) : null;
  const diffLines = rendered ? computeUnifiedLineDiff(source, rendered.workflowSource) : [];

  const onAction = (tag: string, fn: () => Promise<void>) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(tag);
    setErr(null);
    setNote(null);
    setApplied(null);
    void fn().finally(() => {
      busyRef.current = false;
      setBusy(null);
    });
  };
  const onApprove = () => {
    if (!validation.ok || !rendered || !canApply) return;
    onAction("apply", async () => {
      const expectedScriptSha256 = await sha256Hex(rendered.workflowSource);
      if (!expectedScriptSha256)
        return setErr("Browser cryptography is unavailable in this insecure context.");
      const res = await applyCmd({
        environmentId: envId,
        input: { projectId, blueprint: validation.value, expectedScriptSha256 },
      });
      if (res._tag === "Failure")
        return setErr(setupCommandError(res, "Could not apply team blueprint."));
      setDraft(EMPTY_DRAFT);
      setApplied(res.value);
      scan.refresh();
    });
  };
  const onRetire = (botId: string) => {
    if (!canRetire) return;
    onAction(`retire:${botId}`, async () => {
      const res = await retireCmd({
        environmentId: envId,
        input: { projectId, botId, archiveWorkflow: true },
      });
      if (res._tag === "Failure")
        return setErr(setupCommandError(res, `Could not retire "${botId}".`));
      edit(`existing:${botId}`, null);
      setNote(`Archived "${botId}" to ${res.value.archivePath} (reversible).`);
      scan.refresh();
    });
  };
  const onRestore = (archiveId: string, botId: string, restoreWorkflow: boolean) => {
    if (!canRestore) return;
    onAction(`restore:${archiveId}`, async () => {
      const res = await restoreCmd({
        environmentId: envId,
        input: { projectId, archiveId, restoreWorkflow },
      });
      if (res._tag === "Failure")
        return setErr(setupCommandError(res, `Could not restore "${botId}".`));
      setDraft((d) => {
        const edits = { ...d.edits };
        delete edits[`existing:${res.value.botId}`];
        return { ...(res.value.workflowRestored ? EMPTY_DRAFT : d), edits, added: d.added };
      });
      setNote(`Restored "${res.value.botId}" to ${res.value.restoredPath}.`);
      scan.refresh();
    });
  };

  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-4">
      <JeonGuSetupScanCard
        data={data}
        canRetire={canRetire}
        canRestore={canRestore}
        busy={busy}
        onRetire={onRetire}
        onRestore={onRestore}
      />
      <JeonGuSetupConfigCard
        preset={preset}
        onPreset={(next) => patchDraft({ preset: next })}
        makers={makers}
        onAddMaker={() =>
          patchDraft({ added: [...draft.added, newMaker(randomUUID(), makers.length + 1)] })
        }
        onUpdateMaker={(idx, patch) => edit(makers[idx]!.rowKey, patch)}
        onRemoveMaker={(idx) => edit(makers[idx]!.rowKey, null)}
        blindCritic={blindCritic}
        onBlindCritic={(blindCritic) => patchDraft({ blindCritic })}
        checkers={data.detectedCheckers}
        saved={saved}
        cliCmd={cmd}
        cliArgs={args}
        disabled={busy !== null}
        onSelectCli={(command, args) =>
          patchDraft({ cli: { command, args }, ...(!command && { blindCritic: false }) })
        }
      />
      <JeonGuSetupApprovalCard
        workflowFileName={data.workflowFileName}
        projectKey={projectKey}
        environmentId={envId}
        workspaceRoot={workspaceRoot}
        validationProblem={validation.ok ? null : validation.problem}
        canApply={canApply}
        busy={busy}
        error={err}
        note={note}
        applied={applied}
        blueprint={validation.ok ? validation.value : null}
        rendered={rendered}
        diffLines={diffLines}
        onApprove={onApprove}
      />
    </div>
  );
}

export function JeonGuSetupArchitectView(p: {
  readonly initialProjectKey?: string | undefined;
  readonly initialEnv?: string | undefined;
  readonly initialRoot?: string | undefined;
}) {
  const sidebar = useSidebar();
  const { groups, labels } = useBotProjects();
  const loading = useBotComputers().projects === "loading";
  const targets = groups
    .filter((g) => !g.archived && !g.isScratch)
    .flatMap((g) =>
      g.memberProjects
        .filter((m) => m.archivedAt == null && !m.isScratch)
        .map((member) => ({
          member,
          projectKey: g.projectKey,
          key: checkoutKey(member),
          label: `${g.displayName} · ${checkoutName(
            labels.get(g.projectKey),
            member.environmentId,
            member.workspaceRoot,
            member.environmentId,
          )} · ${member.workspaceRoot}`,
        })),
    );
  const { initialEnv, initialRoot, initialProjectKey: project } = p;
  const base = JSON.stringify([project, initialEnv, initialRoot]);
  const [picked, setPicked] = useState({ base, env: initialEnv, root: initialRoot });
  if (picked.base !== base) setPicked({ base, env: initialEnv, root: initialRoot });
  const { env, root } = picked;
  const pool =
    project && !(env && root) ? targets.filter((t) => t.projectKey === project) : targets;
  const { status, member } = resolveSpecialistCheckout(
    pool.map((t) => t.member),
    env,
    root,
  );
  const target = pool.find((t) => t.member === member);
  // The draft stays with its checkout while that computer is away or waiting to be chosen.
  const key = env && root ? checkoutKey({ environmentId: env, workspaceRoot: root }) : target?.key;
  const [draftKey, setDraftKey] = useState(key);
  if (key && key !== draftKey) setDraftKey(key);
  const choose = project ? "Choose a computer" : "Choose a workspace";

  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden">
      <WorkspacePageHeader
        electron={isElectron}
        className="h-auto! max-h-none! flex-wrap gap-2 border-b py-1.5"
      >
        {!sidebar.open && !sidebar.isMobile && (
          <Button size="xs" variant="ghost" onClick={() => sidebar.setOpen(true)}>
            <ChevronRightIcon className="size-3.5" />
            Sidebar
          </Button>
        )}
        <div className="min-w-0 flex-1">
          <h1 className="truncate text-sm font-semibold">Setup Architect</h1>
          <p className="truncate text-xs text-muted-foreground">
            Consult-first team creation – review workspace boundaries, checks &amp; full script diff
          </p>
        </div>
        {targets.length > 0 && (
          <Select
            value={target?.key ?? ""}
            onValueChange={(v) => {
              const next = targets.find((t) => t.key === v)?.member;
              if (next) setPicked({ base, env: next.environmentId, root: next.workspaceRoot });
            }}
          >
            <SelectTrigger
              size="sm"
              className="w-auto max-w-full min-w-0 max-sm:order-last sm:max-w-1/2"
              aria-label="Workspace"
            >
              <SelectValue>
                <span className="block whitespace-normal wrap-anywhere">
                  {target?.label ?? (status === "choose" ? choose : "Workspace unavailable")}
                </span>
              </SelectValue>
            </SelectTrigger>
            <SelectPopup alignItemWithTrigger={false}>
              {(status === "choose" ? pool : targets).map((t) => (
                <SelectItem key={t.key} value={t.key}>
                  <span className="block max-w-[80vw] wrap-anywhere">{t.label}</span>
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        )}
        <Button size="xs" variant="ghost" render={<Link to="/bots" />}>
          All Bots
        </Button>
      </WorkspacePageHeader>
      {draftKey || project || targets.length > 0 ? (
        <Workspace
          key={draftKey}
          target={target}
          empty={
            status === "choose"
              ? `${choose} to set up its bot team.`
              : loading
                ? "Loading your projects…"
                : "The selected workspace is disconnected or unavailable."
          }
        />
      ) : (
        <p className="p-4 text-xs text-muted-foreground">
          {loading
            ? "Loading your projects…"
            : "Add or connect a project workspace first to configure a bot team."}
        </p>
      )}
    </SidebarInset>
  );
}
