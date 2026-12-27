import {
  deriveLatestContextWindowSnapshot,
  keptProviderTurns,
  latestProviderTurnTokenUsage,
} from "@t3tools/client-runtime/state/context-window";
import type { ProjectLabel } from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { Link, useNavigate } from "@tanstack/react-router";
import * as Option from "effect/Option";
import { msg, part, plural, T, useGT, useMessages } from "gt-react";
import { ArrowLeftIcon, ChevronRightIcon } from "lucide-react";
import { useState, type ReactNode } from "react";
import { isElectron } from "../../env";
import { projectEnvironment } from "../../state/projects";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentThread } from "../../state/threads";
import * as Team from "../team/team.logic";
import { useProjectTeamQuery } from "../team/useProjectTeams";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SidebarInset, useSidebar } from "../ui/sidebar";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { scopeWorkflowsToWorkspace } from "./jeonguBotsHome.logic";
import { BotLifecycleButtons, BotLifecycleNotice } from "./JeonGuBotLifecycle";
import { JeonGuCheckoutPicker } from "./JeonGuCheckoutPicker";
import { clearSidebarAutoTuck, useJeonGuPanel } from "./jeonguPanelCoordination";
import { JeonGuProjectPlace } from "./JeonGuProjectPlace";
import { JeonGuRightPanel } from "./JeonGuRightPanel";
import { projectTileMonogram, scopeAccent } from "./jeonguScopeRail.logic";
import { JeonGuSpecialistDirectPanel } from "./JeonGuSpecialistDirectPanel";
import * as Preview from "./JeonGuSpecialistReadOnlyThread";
import * as Spec from "./jeonguSpecialistView.logic";
import {
  JeonGuDetailsAnchor,
  JeonGuDetailsButton,
  JeonGuDetailsDock,
  JeonGuWorkspaceDetailsCard,
  useJeonGuDetails,
} from "./JeonGuWorkspaceDetailsCard";
import { resolveBotCheckout, selectInspectedBotThread } from "./jeonguWorkspaceDetails.logic";
import { useBotLifecycle } from "./useBotLifecycle";

type Member = { id: ProjectId; environmentId: EnvironmentId; workspaceRoot: string };
const STATUS_LABEL = {
  waiting: msg({ context: "what a bot is doing: it waits on a person" })`Needs you`,
  working: msg({ context: "what a bot is doing" })`Working`,
  idle: msg({ context: "what a bot is doing" })`Idle`,
} as const;

function SpecialistSummary(p: {
  member: Member;
  bot: Team.Bot;
  threadId: ThreadId | null;
  onInspect: () => void;
}) {
  const gt = useGT();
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
    ? gt`No thread yet`
    : owner && owner !== projectId
      ? gt`Guardrails unavailable for another project's thread.`
      : unavailable
        ? gt`Guardrails unavailable`
        : gt`Checking guardrails…`;
  const memoryStatus = memory.error
    ? gt`MEMORY.md unavailable`
    : memory.isPending || !memory.data
      ? gt`MEMORY.md loading…`
      : memory.data.exists === false
        ? gt`MEMORY.md missing`
        : gt`MEMORY.md available`;
  const count = new Set(bot.mayNot).size;
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
      <Badge variant={tier ? Spec.enforcementBadgeVariant(tier.tier) : "outline"}>
        {tier?.label ?? label}
      </Badge>
      <span>
        {gt`${plural(
          { count },
          { one: part`${{ count }} anti-job`, other: part`${{ count }} anti-jobs` },
        )}`}
      </span>
      <span>{memoryStatus}</span>
      <Button size="xs" variant="ghost" onClick={p.onInspect}>
        <T>Inspect in Panel</T>
      </Button>
    </div>
  );
}

function SpecialistDetails(p: {
  member: Member;
  bot: Team.Bot;
  threadPointerUnreadable: boolean;
  threadId: ThreadId | null;
  isEarlier: boolean;
}) {
  const { environmentId, id, workspaceRoot: root } = p.member;
  const project = { id, root };
  const state = useEnvironmentThread(environmentId, p.threadId);
  const { projection, cwd, lock } = resolveBotCheckout({
    threadPointerUnreadable: p.threadPointerUnreadable,
    threadId: p.threadId,
    status: state.status,
    confirmed: state.confirmed,
    projection: Option.getOrNull(state.data),
    project,
  });
  const thread = projection?.thread;
  const providerThread = projection?.providerThreads.find(
    (each) => each.id === projection.thread.activeProviderThreadId,
  );
  const usage =
    projection && !p.isEarlier
      ? deriveLatestContextWindowSnapshot(
          projection.visibleTurnItems,
          latestProviderTurnTokenUsage(keptProviderTurns(projection), projection, providerThread),
          providerThread,
        )
      : null;
  return (
    <JeonGuWorkspaceDetailsCard
      status="resolved"
      environmentId={environmentId}
      project={project}
      cwd={cwd}
      checkoutLock={lock}
      threadRef={thread && !p.isEarlier ? { environmentId, threadId: thread.id } : null}
      historical={p.isEarlier}
      preferred={[thread?.modelSelection ?? null, p.bot.model]}
      context={thread && usage && { usage, providerInstanceId: thread.modelSelection.instanceId }}
    />
  );
}

function SpecialistBody(
  p: SpecialistProps & {
    member: Member;
    panel: ReturnType<typeof useJeonGuPanel>;
    details: ReturnType<typeof useJeonGuDetails>;
    header: (content?: ReactNode, card?: ReactNode) => ReactNode;
  },
) {
  const gt = useGT();
  const m = useMessages();
  const { panel, details, header } = p;
  const navigate = useNavigate();
  const { environmentId, id: projectId, workspaceRoot: cwd } = p.member;
  const scope = { environmentId, projectId };
  const team = useProjectTeamQuery({ environmentId, cwd });
  const profile = `team/${p.botId}/profile.json`;
  const entry = team.members.find((m) =>
    m.kind === "bot" ? m.bot.id === p.botId : m.file === profile,
  );
  const { bot, thread, threadState } = entry?.kind === "bot" ? entry : {};
  const [pickedTid, setPickedTid] = useState(p.initialThread ?? null);
  const history = new Map(thread?.history.map((h) => [h.threadId, h]));
  const currentTid = thread?.current ?? null;
  const { threadId: inspectedTid, isEarlier } = selectInspectedBotThread(thread, pickedTid);
  const live = useEnvironmentQuery(serverEnvironment.workflowsLive({ environmentId, input: {} }));
  const lifecycle = useBotLifecycle({ environmentId, projectId, onChanged: team.refresh });
  const setup = { project: p.projectKey, env: environmentId, root: cwd };
  const setupLink = <Link to="/bots/setup" search={setup} />;
  if (!bot)
    return (
      <>
        {header()}
        <JeonGuDetailsAnchor onChange={details.setAnchor} />
        {team.isPending && team.members.length === 0 ? (
          <Preview.SpecialistMsg text={gt`Loading bot profile…`} pad />
        ) : team.error && !entry ? (
          <Preview.SpecialistErrRow msg={team.error} onRetry={team.refresh} cls="p-4" />
        ) : entry?.kind === "problem" ? (
          <Preview.SpecialistErrRow
            msg={gt`Profile unreadable: ${{ files: profile }}`}
            onRetry={team.refresh}
            cls="p-4"
          />
        ) : (
          <div className="flex flex-col items-start gap-2 p-4">
            <BotLifecycleNotice lifecycle={lifecycle} />
            <Preview.SpecialistMsg
              text={gt`Bot @${{ bot: p.botId }} is not in this project's team.`}
            />
            <Button size="xs" variant="outline" render={setupLink}>
              <T>Open Setup</T>
            </Button>
          </div>
        )}
      </>
    );

  const data = live.isSuccess ? live.data : null;
  const scoped = scopeWorkflowsToWorkspace(data?.runs ?? [], data?.questions ?? [], cwd);
  const { state, pendingRunId } = Team.teamState(bot, scoped.runs, scoped.questions);
  const subtitle = `${bot.model.model} · ${bot.job}`;
  const liveLabel = live.isSuccess
    ? m(STATUS_LABEL[state])
    : live.error
      ? gt`Unavailable`
      : gt`Loading…`;
  const statusLabel = bot.paused ? gt({ context: "what a bot is doing" })`Paused` : liveLabel;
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
          <JeonGuProjectPlace place={p.label.place && p.label.text} />
        </SharedTooltipTrigger>
      </div>
      {decide && (
        <Button size="xs" variant="warning-outline" render={<Link {...decide} />}>
          <T context="button that opens the question a bot asked">Needs You</T>
        </Button>
      )}
      <BotLifecycleButtons bot={bot} lifecycle={lifecycle} />
      <Button
        size="xs"
        variant="outline"
        aria-pressed={panel.open}
        onClick={panel.open ? panel.onClose : inspect}
      >
        {panel.open ? gt`Panel: ON` : gt`Panel: OFF`}
      </Button>
    </>
  );
  const conversation = (
    <div className="mx-auto flex w-full max-w-4xl flex-col gap-3 p-2 sm:p-4">
      {live.error && <Preview.SpecialistErrRow msg={live.error} onRetry={live.refresh} />}
      <BotLifecycleNotice lifecycle={lifecycle} />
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
        projectKey={p.projectKey}
        threadId={inspectedTid}
        isEarlier={isEarlier}
        onBack={currentTid ? () => setPickedTid(null) : undefined}
      />
      {isEarlier ? (
        <Preview.SpecialistMsg
          text={gt`Historical threads are read-only. Direct Mode is unavailable.`}
        />
      ) : (
        <JeonGuSpecialistDirectPanel
          {...scope}
          projectKey={p.projectKey}
          botId={bot.id}
          workspaceRoot={cwd}
          currentTid={inspectedTid}
          liveData={data}
        />
      )}
      {history.size > 0 && (
        <details className="border-t pt-3">
          <summary className="cursor-pointer text-xs font-semibold">
            <T>Earlier threads</T>
          </summary>
          <ul className="mt-2 flex flex-col gap-1">
            {[...history.values()].map((h) => (
              <li key={h.threadId} className="flex items-center justify-between gap-2 text-xs">
                <span className="truncate text-muted-foreground">{h.reason ?? h.threadId}</span>
                <Button
                  size="xs"
                  variant={inspectedTid === h.threadId ? "default" : "ghost"}
                  onClick={() => setPickedTid(h.threadId)}
                >
                  <T context="button that shows an earlier thread">Inspect</T>
                </Button>
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
  const card = (
    <SpecialistDetails
      member={p.member}
      bot={bot}
      // A failed refresh keeps the last team, whose pointer may have moved since.
      threadPointerUnreadable={threadState === "unreadable" || team.error !== null}
      threadId={inspectedTid}
      isEarlier={isEarlier}
    />
  );
  return (
    <>
      {header(heading, card)}
      <div ref={measureStage} className="flex min-h-0 min-w-0 flex-1">
        <div className="flex min-w-0 flex-1 flex-col">
          <JeonGuDetailsAnchor onChange={details.setAnchor} />
          <div className="min-h-0 flex-1 overflow-y-auto">{conversation}</div>
        </div>
        {details.docked && <JeonGuDetailsDock>{card}</JeonGuDetailsDock>}
        <JeonGuRightPanel
          {...panel}
          {...scope}
          workspaceRoot={cwd}
          botId={bot.id}
          threadId={inspectedTid}
          runId={pendingRunId ?? null}
          question={pendingQuestion ?? null}
          {...(decide && { onOpenDecide: () => void navigate(decide) })}
        />
      </div>
    </>
  );
}

type SpecialistProps = {
  readonly projectKey: string;
  readonly label: ProjectLabel;
  readonly botId: string;
  readonly members: ReadonlyArray<Member>;
  readonly onCheckout: (member: Member) => void;
  readonly initialEnv?: string | undefined;
  readonly initialRoot?: string | undefined;
  readonly initialThread?: string | undefined;
};

export function JeonGuSpecialistView(p: SpecialistProps) {
  const gt = useGT();
  const sidebar = useSidebar();
  const panel = useJeonGuPanel(false);
  const details = useJeonGuDetails(panel, true);
  const checkout = Spec.resolveSpecialistCheckout(p.members, p.initialEnv, p.initialRoot);
  const { member } = checkout;
  const params = { projectKey: p.projectKey };
  const search = {
    env: member?.environmentId ?? p.initialEnv,
    root: member?.workspaceRoot ?? p.initialRoot,
  };
  const backLink = <Link to="/bots/$projectKey" params={params} search={search} />;
  const checkoutId = member && [Spec.checkoutKey(member), member.id];
  const bodyKey = JSON.stringify([checkoutId, p.botId, p.initialThread]);
  const restore = () => {
    clearSidebarAutoTuck();
    sidebar.setOpen(true);
  };
  const checkoutCard = (
    <JeonGuWorkspaceDetailsCard
      status={checkout.status}
      environmentId={member?.environmentId ?? null}
    />
  );
  const header = (content?: ReactNode, card: ReactNode = checkoutCard) => (
    <>
      <WorkspacePageHeader
        electron={isElectron}
        className="@container h-auto! max-h-none! flex-wrap gap-2 border-b py-1.5"
      >
        {(!sidebar.open || panel.tucked) && !sidebar.isMobile && (
          <Button size="xs" variant="ghost" onClick={restore}>
            <ChevronRightIcon className="size-3.5" />
            <T context="button that opens the sidebar">Sidebar</T>
          </Button>
        )}
        {content ?? (
          <h1 className="min-w-0 flex-1 text-sm font-medium">
            <span className="block truncate">{`${p.label.name} · @${p.botId}`}</span>
            <JeonGuProjectPlace place={p.label.place} />
          </h1>
        )}
        <JeonGuDetailsButton {...details} fits={details.fits && content !== undefined}>
          {card}
        </JeonGuDetailsButton>
        <Button size="xs" variant="ghost" render={backLink}>
          <ArrowLeftIcon className="size-3.5" />
          <span className="@max-md:sr-only">
            <T>Back to Team Room</T>
          </span>
        </Button>
      </WorkspacePageHeader>
      <JeonGuCheckoutPicker
        label={p.label}
        members={p.members}
        checkout={checkout}
        onCheckout={p.onCheckout}
      />
    </>
  );
  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden">
      {!member && header()}
      {!member && <JeonGuDetailsAnchor onChange={details.setAnchor} />}
      {member ? (
        <SpecialistBody
          key={bodyKey}
          {...p}
          member={member}
          panel={panel}
          details={details}
          header={header}
        />
      ) : (
        <Preview.SpecialistMsg
          text={
            checkout.status === "choose"
              ? gt`This project is open in more than one place. Choose a computer to see this bot.`
              : gt`The pinned workspace checkout is not currently active in this project.`
          }
          pad
        />
      )}
    </SidebarInset>
  );
}
