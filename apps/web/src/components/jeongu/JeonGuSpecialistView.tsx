// oxlint-disable t3code/no-untranslated-copy -- JeonGu-owned Bot UX V1 specialist view defers gt-react translations until post-release
import { RegistryContext } from "@effect/atom-react";
import { atomCommandFailureMessage, executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { AuthFilesystemWriteScope, ThreadId } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import * as Option from "effect/Option";
import { ArrowLeftIcon, ChevronRightIcon, PauseIcon, PlayIcon } from "lucide-react";
import { useContext, useRef, useState } from "react";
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
import { SidebarInset, useSidebar } from "../ui/sidebar";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { scopeWorkflowsToWorkspace } from "./jeonguBotsHome.logic";
import { SpecialistGuardrailsCard, SpecialistMemoryCard } from "./JeonGuSpecialistCards";
import { JeonGuSpecialistDirectPanel } from "./JeonGuSpecialistDirectPanel";
import * as Preview from "./JeonGuSpecialistReadOnlyThread";
import * as Spec from "./jeonguSpecialistView.logic";

type Member = { id: ProjectId; environmentId: EnvironmentId; workspaceRoot: string };
const HERO = "flex flex-wrap items-start justify-between gap-3 rounded-lg border bg-card p-4";
const STATUS_LABEL = { waiting: "Needs you", working: "Working", idle: "Idle" } as const;
const historyTime = (h: Team.ThreadPointerEntry) => Date.parse(h.to ?? h.from ?? "") || 0;

function SpecialistBody(p: SpecialistProps & { member: Member }) {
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
  const proj = Option.getOrNull(useEnvironmentThread(environmentId, inspectedTid).data);
  const live = useEnvironmentQuery(serverEnvironment.workflowsLive({ environmentId, input: {} }));
  const enforcement = useEnvironmentQuery(
    inspectedTid && proj?.thread.projectId === projectId
      ? serverEnvironment.workflowThreadEnforcement({
          environmentId,
          input: { threadId: inspectedTid },
        })
      : null,
  );
  const readFile = (relativePath: string) =>
    projectEnvironment.readFile({
      environmentId,
      input: { cwd, relativePath, allowMissing: true },
    });
  const memory = useEnvironmentQuery(bot ? readFile(`team/${bot.id}/MEMORY.md`) : null);
  const canWrite = useEnvironmentScope(environmentId, AuthFilesystemWriteScope);
  const writeFile = useAtomCommand(projectEnvironment.writeFile, { reportFailure: false });
  const pauseBusyRef = useRef(false);
  const [pauseUi, setPauseUi] = useState({ busy: false, err: null as string | null });
  if (team.isPending && team.members.length === 0)
    return <Preview.SpecialistMsg text="Loading bot profile…" pad />;
  if (team.error && !entry)
    return <Preview.SpecialistErrRow msg={team.error} onRetry={team.refresh} cls="p-4" />;
  if (entry?.kind === "problem")
    return <Preview.SpecialistMsg text={`Profile unreadable: ${profile}`} alert pad />;
  if (!bot)
    return <Preview.SpecialistMsg text={`Bot @${p.botId} not found in this workspace.`} pad />;

  const data = live.isSuccess ? live.data : null;
  const scoped = scopeWorkflowsToWorkspace(data?.runs ?? [], data?.questions ?? [], cwd);
  const { state, pendingRunId } = Team.teamState(bot, scoped.runs, scoped.questions);
  const statusLabel = !live.isSuccess && live.error ? "Unavailable" : STATUS_LABEL[state];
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

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4">
      <section className={HERO}>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-sm font-semibold">{bot.name}</h2>
            {bot.paused && <Badge variant="warning">Paused</Badge>}
            <Badge variant={state === "waiting" ? "warning" : "outline"}>{statusLabel}</Badge>
            <Badge variant="outline">{bot.model.model}</Badge>
          </div>
          <p className="mt-1 text-xs text-muted-foreground">{bot.job}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {pendingRunId && (
            <Button
              size="xs"
              variant="outline"
              render={<Link to="/workflows" search={{ env: environmentId, run: pendingRunId }} />}
            >
              Open Needs You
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
        </div>
        {live.error && (
          <Preview.SpecialistErrRow msg={live.error} onRetry={live.refresh} cls="w-full" />
        )}
        {pauseUi.err && <Preview.SpecialistErrRow msg={pauseUi.err} cls="w-full" />}
      </section>
      {proj && proj.thread.projectId !== projectId ? (
        <Preview.SpecialistMsg text="Guardrails unavailable for another project's thread." alert />
      ) : (
        <SpecialistGuardrailsCard bot={bot} currentTid={inspectedTid} enforcement={enforcement} />
      )}
      <Preview.JeonGuSpecialistReadOnlyThread
        {...scope}
        threadId={inspectedTid}
        isEarlier={isEarlier}
        onBack={currentTid ? () => setPickedTid(null) : undefined}
      />
      <SpecialistMemoryCard botId={bot.id} memory={memory} />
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
        <Preview.SpecialistCard title="Earlier threads">
          <ul className="flex flex-col gap-1">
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
        </Preview.SpecialistCard>
      )}
    </div>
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
  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden">
      <WorkspacePageHeader electron={isElectron} className="gap-2 border-b">
        {!sidebar.open && !sidebar.isMobile && (
          <Button size="xs" variant="ghost" onClick={() => sidebar.setOpen(true)}>
            <ChevronRightIcon className="size-3.5" />
            Sidebar
          </Button>
        )}
        <Button size="xs" variant="ghost" render={backLink}>
          <ArrowLeftIcon className="size-3.5" />
          Team Room
        </Button>
        <h1 className="min-w-0 truncate text-sm font-medium text-foreground">{`${p.displayName} · @${p.botId}`}</h1>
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
      {member ? (
        <SpecialistBody key={bodyKey} {...p} member={member} />
      ) : (
        <Preview.SpecialistMsg
          text="The pinned workspace checkout is not currently active in this project."
          pad
        />
      )}
    </SidebarInset>
  );
}
