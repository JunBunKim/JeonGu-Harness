// oxlint-disable t3code/no-untranslated-copy -- JeonGu-owned Bot UX V1 specialist view defers gt-react translations until post-release
import { RegistryContext } from "@effect/atom-react";
import { atomCommandFailureMessage, executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { AuthFilesystemWriteScope } from "@t3tools/contracts/auth";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { Link, useNavigate } from "@tanstack/react-router";
import * as Option from "effect/Option";
import { ArrowLeftIcon, ChevronRightIcon, PauseIcon, PlayIcon } from "lucide-react";
import { useContext, useRef, useState, type ReactNode } from "react";
import { isElectron } from "../../env";
import { useEnvironments } from "../../state/environments";
import { projectEnvironment } from "../../state/projects";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useEnvironmentThread } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import * as Team from "../team/team.logic";
import { useProjectTeamQuery } from "../team/useProjectTeams";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SidebarInset, useSidebar } from "../ui/sidebar";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { scopeWorkflowsToWorkspace } from "./jeonguBotsHome.logic";
import { clearSidebarAutoTuck, useJeonGuPanel } from "./jeonguPanelCoordination";
import { JeonGuRightPanel } from "./JeonGuRightPanel";
import { projectTileMonogram, scopeAccent } from "./jeonguScopeRail.logic";
import { JeonGuSpecialistDirectPanel } from "./JeonGuSpecialistDirectPanel";
import * as Preview from "./JeonGuSpecialistReadOnlyThread";
import * as Spec from "./jeonguSpecialistView.logic";

type Member = { id: ProjectId; environmentId: EnvironmentId; workspaceRoot: string };
const STATUS_LABEL = { waiting: "Needs you", working: "Working", idle: "Idle" } as const;
const historyTime = (h: Team.ThreadPointerEntry) => Date.parse(h.to ?? h.from ?? "") || 0;

function SpecialistSummary(p: {
  member: Member;
  bot: Team.Bot;
  threadId: ThreadId | null;
  onInspect: () => void;
}) {
  const { environmentId, id: projectId, workspaceRoot: cwd } = p.member;
  const { threadId, bot } = p;
  const thread = useEnvironmentThread(environmentId, threadId);
  const owner = Option.getOrNull(thread.data)?.thread.projectId;
  const policy = useEnvironmentQuery(
    threadId && owner === projectId
      ? serverEnvironment.workflowThreadEnforcement({ environmentId, input: { threadId } })
      : null,
  );
  const memory = useEnvironmentQuery(
    projectEnvironment.readFile({
      environmentId,
      input: { cwd, relativePath: `team/${bot.id}/MEMORY.md`, allowMissing: true },
    }),
  );
  const tier = policy.isSuccess && !policy.error && !policy.isPending ? policy.data : null;
  const unavailable = policy.error || thread.status === "deleted" || Option.isSome(thread.error);
  const label = !threadId
    ? "No thread yet"
    : owner && owner !== projectId
      ? "Guardrails unavailable for another project's thread."
      : unavailable
        ? "Guardrails unavailable"
        : "Checking guardrails…";
  const memoryStatus = memory.error
    ? "unavailable"
    : memory.isPending || !memory.data
      ? "loading…"
      : memory.data.exists === false
        ? "missing"
        : "available";
  const count = new Set(bot.mayNot).size;
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
      <Badge variant={tier ? Spec.enforcementBadgeVariant(tier.tier) : "outline"}>
        {tier?.label ?? label}
      </Badge>
      <span>
        {count} {count === 1 ? "anti-job" : "anti-jobs"}
      </span>
      <span>MEMORY.md {memoryStatus}</span>
      <Button size="xs" variant="ghost" onClick={p.onInspect}>
        Inspect in Panel
      </Button>
    </div>
  );
}

function SpecialistBody(
  p: SpecialistProps & {
    member: Member;
    panel: ReturnType<typeof useJeonGuPanel>;
    header: (content?: ReactNode) => ReactNode;
  },
) {
  const { panel, header } = p;
  const navigate = useNavigate();
  const { environmentId, id: projectId, workspaceRoot: cwd } = p.member;
  const scope = { environmentId, projectId };
  const registry = useContext(RegistryContext);
  const team = useProjectTeamQuery({ environmentId, cwd });
  const profile = `team/${p.botId}/profile.json`;
  const entry = team.members.find((m) =>
    m.kind === "bot" ? m.bot.id === p.botId : m.file === profile,
  );
  const { bot, thread } = entry?.kind === "bot" ? entry : {};
  const [pickedTid, setPickedTid] = useState(p.initialThread ?? null);
  const history = new Map(thread?.history.map((h) => [h.threadId, h]));
  const currentTid = thread?.current ?? null;
  const latest =
    !currentTid && thread?.history.length
      ? thread.history.reduce((a, b) => (historyTime(a) > historyTime(b) ? a : b))
      : null;
  const target = pickedTid && history.has(pickedTid) ? pickedTid : (currentTid ?? latest?.threadId);
  const inspectedTid = target ? ThreadId.make(target) : null;
  const isEarlier = Boolean(inspectedTid && inspectedTid !== currentTid);
  const live = useEnvironmentQuery(serverEnvironment.workflowsLive({ environmentId, input: {} }));
  const readFile = (relativePath: string) =>
    projectEnvironment.readFile({
      environmentId,
      input: { cwd, relativePath, allowMissing: true },
    });
  const canWrite = useEnvironmentScope(environmentId, AuthFilesystemWriteScope);
  const writeFile = useAtomCommand(projectEnvironment.writeFile, { reportFailure: false });
  const pauseBusyRef = useRef(false);
  const [pauseUi, setPauseUi] = useState({ busy: false, err: null as string | null });
  if (!bot)
    return (
      <>
        {header()}
        {team.isPending && team.members.length === 0 ? (
          <Preview.SpecialistMsg text="Loading bot profile…" pad />
        ) : team.error && !entry ? (
          <Preview.SpecialistErrRow msg={team.error} onRetry={team.refresh} cls="p-4" />
        ) : entry?.kind === "problem" ? (
          <Preview.SpecialistMsg text={`Profile unreadable: ${profile}`} alert pad />
        ) : (
          <Preview.SpecialistMsg text={`Bot @${p.botId} not found in this workspace.`} pad />
        )}
      </>
    );

  const data = live.isSuccess ? live.data : null;
  const scoped = scopeWorkflowsToWorkspace(data?.runs ?? [], data?.questions ?? [], cwd);
  const { state, pendingRunId } = Team.teamState(bot, scoped.runs, scoped.questions);
  const subtitle = `${bot.model.model} · ${bot.job}`;
  const liveLabel = live.isSuccess ? STATUS_LABEL[state] : live.error ? "Unavailable" : "Loading…";
  const statusLabel = bot.paused ? "Paused" : liveLabel;
  const pendingQuestion = scoped.questions
    .filter((q) => q.runId === pendingRunId)
    .toSorted((a, b) => a.askedAt.localeCompare(b.askedAt))[0];
  const decide = pendingRunId && {
    to: "/bots/$projectKey" as const,
    params: { projectKey: p.projectKey },
    search: { env: environmentId, root: cwd, lens: "needs-you" as const, run: pendingRunId },
  };
  const inspect = () => panel.onTabChange("bot");
  const { measure } = panel;
  const measureStage = (stage: HTMLDivElement | null) => (stage ? measure(stage) : undefined);
  const togglePause = async () => {
    if (pauseBusyRef.current || !canWrite) return;
    pauseBusyRef.current = true;
    setPauseUi({ busy: true, err: null });
    const finish = (err: string | null) => {
      pauseBusyRef.current = false;
      setPauseUi({ busy: false, err });
    };
    const read = await executeAtomQuery(registry, readFile(profile), {
      label: "read bot profile",
      reportFailure: false,
      refresh: true,
    });
    if (read._tag === "Failure" || read.value.exists === false || read.value.truncated)
      return finish("Could not read team profile.");
    if (Team.isBotProfileProblem(Team.parseBotProfile(read.value.contents, profile)))
      return finish("Profile JSON is invalid; pause aborted.");
    const next = Team.toggleBotProfilePausedJson(read.value.contents, !bot.paused);
    if (!next) return finish("Could not update profile JSON.");
    const input = { cwd, relativePath: profile, contents: next };
    const res = await writeFile({ environmentId, input });
    if (res._tag === "Failure") return finish(atomCommandFailureMessage(res));
    team.refresh();
    finish(null);
  };

  const heading = (
    <>
      <div className="flex min-w-48 flex-1 items-center gap-2 @max-xl:basis-full">
        <span
          aria-hidden
          className={`grid size-8 shrink-0 place-items-center rounded-lg text-xs font-bold ${scopeAccent(bot.id)}`}
        >
          {projectTileMonogram(bot.name)}
        </span>
        <SharedTooltipTrigger
          render={<div className="min-w-0" />}
          label={`${bot.name} · ${subtitle}`}
          side="bottom"
        >
          <div className="flex items-center gap-2">
            <h1 className="truncate text-sm font-semibold">{bot.name}</h1>
            <Badge variant={bot.paused || state === "waiting" ? "warning" : "outline"}>
              {statusLabel}
            </Badge>
          </div>
          <p className="truncate text-xs text-muted-foreground">{subtitle}</p>
        </SharedTooltipTrigger>
      </div>
      {decide && (
        <Button size="xs" variant="warning-outline" render={<Link {...decide} />}>
          Needs You
        </Button>
      )}
      <Button
        size="xs"
        variant={bot.paused ? "default" : "outline"}
        disabled={!canWrite || pauseUi.busy}
        onClick={() => void togglePause()}
      >
        {bot.paused ? <PlayIcon className="size-3.5" /> : <PauseIcon className="size-3.5" />}
        {bot.paused ? "Resume" : "Pause"}
      </Button>
      <Button
        size="xs"
        variant="outline"
        aria-pressed={panel.open}
        onClick={panel.open ? panel.onClose : inspect}
      >
        Panel: {panel.open ? "ON" : "OFF"}
      </Button>
    </>
  );
  const conversation = (
    <div className="mx-auto flex w-full max-w-4xl flex-col gap-3 p-2 sm:p-4">
      {live.error && <Preview.SpecialistErrRow msg={live.error} onRetry={live.refresh} />}
      {pauseUi.err && <Preview.SpecialistErrRow msg={pauseUi.err} />}
      {!panel.open && (
        <SpecialistSummary
          member={p.member}
          bot={bot}
          threadId={inspectedTid}
          onInspect={inspect}
        />
      )}
      <Preview.JeonGuSpecialistReadOnlyThread
        {...scope}
        threadId={inspectedTid}
        isEarlier={isEarlier}
        onBack={currentTid ? () => setPickedTid(null) : undefined}
      />
      {isEarlier ? (
        <Preview.SpecialistMsg text="Historical threads are read-only. Direct Mode is unavailable." />
      ) : (
        <JeonGuSpecialistDirectPanel
          {...scope}
          projectKey={p.projectKey}
          botId={bot.id}
          currentTid={inspectedTid}
          liveData={data}
        />
      )}
      {history.size > 0 && (
        <details className="border-t pt-3">
          <summary className="cursor-pointer text-xs font-semibold">Earlier threads</summary>
          <ul className="mt-2 flex flex-col gap-1">
            {[...history.values()].map((h) => (
              <li key={h.threadId} className="flex items-center justify-between gap-2 text-xs">
                <span className="truncate text-muted-foreground">{h.reason ?? h.threadId}</span>
                <Button
                  size="xs"
                  variant={inspectedTid === h.threadId ? "default" : "ghost"}
                  onClick={() => setPickedTid(h.threadId)}
                >
                  Inspect
                </Button>
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
  return (
    <>
      {header(heading)}
      <div ref={measureStage} className="flex min-h-0 min-w-0 flex-1">
        <div className="min-w-0 flex-1 overflow-y-auto">{conversation}</div>
        <JeonGuRightPanel
          {...panel}
          {...scope}
          workspaceRoot={cwd}
          botId={bot.id}
          threadId={inspectedTid}
          runId={pendingRunId ?? null}
          question={pendingQuestion ?? null}
          onTogglePause={() => void togglePause()}
          pauseBusy={pauseUi.busy}
          {...(decide && { onOpenDecide: () => void navigate(decide) })}
        />
      </div>
    </>
  );
}

type SpecialistProps = {
  readonly projectKey: string;
  readonly displayName: string;
  readonly botId: string;
  readonly members: ReadonlyArray<Member>;
  readonly initialEnv?: string | undefined;
  readonly initialRoot?: string | undefined;
  readonly initialThread?: string | undefined;
};

export function JeonGuSpecialistView(p: SpecialistProps) {
  const sidebar = useSidebar();
  const panel = useJeonGuPanel(false);
  const { presentationById } = useEnvironments();
  const [pickedKey, setPickedKey] = useState<string | null>(null);
  const { keyOf, activeKey, member, showPicker } = Spec.resolveSpecialistCheckout(
    p.members,
    pickedKey,
    p.initialEnv,
    p.initialRoot,
  );
  const label = (m: Member) =>
    `${presentationById.get(m.environmentId)?.entry.target.label ?? m.environmentId} · ${m.workspaceRoot}`;
  const params = { projectKey: p.projectKey };
  const search = member ? { env: member.environmentId, root: member.workspaceRoot } : {};
  const backLink = <Link to="/bots/$projectKey" params={params} search={search} />;
  const bodyKey = JSON.stringify([activeKey, member?.id, p.botId, p.initialThread]);
  const restore = () => {
    clearSidebarAutoTuck();
    sidebar.setOpen(true);
  };
  const header = (content?: ReactNode) => (
    <>
      <WorkspacePageHeader
        electron={isElectron}
        className="@container h-auto! max-h-none! flex-wrap gap-2 border-b py-1.5"
      >
        {(!sidebar.open || panel.tucked) && !sidebar.isMobile && (
          <Button size="xs" variant="ghost" onClick={restore}>
            <ChevronRightIcon className="size-3.5" />
            Sidebar
          </Button>
        )}
        {content ?? (
          <h1 className="min-w-0 flex-1 truncate text-sm font-medium">{`${p.displayName} · @${p.botId}`}</h1>
        )}
        <Button size="xs" variant="ghost" render={backLink}>
          <ArrowLeftIcon className="size-3.5" />
          <span className="@max-md:sr-only">Back to Team Room</span>
        </Button>
      </WorkspacePageHeader>
      {showPicker && activeKey && (
        <div className="flex shrink-0 items-center gap-2 border-b bg-muted/15 px-4 py-1.5">
          <Select value={activeKey} onValueChange={(v) => v !== null && setPickedKey(v)}>
            <SelectTrigger
              size="sm"
              className="w-auto max-w-44 min-w-0 sm:max-w-60"
              aria-label="Checkout"
            >
              <SelectValue>{member ? label(member) : "Disconnected checkout"}</SelectValue>
            </SelectTrigger>
            <SelectPopup alignItemWithTrigger={false}>
              {p.members.map((m) => (
                <SelectItem key={keyOf(m)} value={keyOf(m)}>
                  {label(m)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>
      )}
    </>
  );
  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden">
      {!member && header()}
      {member ? (
        <SpecialistBody key={bodyKey} {...p} member={member} panel={panel} header={header} />
      ) : (
        <Preview.SpecialistMsg
          text="The pinned workspace checkout is not currently active in this project."
          pad
        />
      )}
    </SidebarInset>
  );
}
