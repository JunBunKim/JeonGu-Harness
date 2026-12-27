import { useAtomValue } from "@effect/atom-react";
import { workflowReferenceThreadId } from "@t3tools/client-runtime/workflows";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { Link, Navigate, createFileRoute, useNavigate } from "@tanstack/react-router";
import { msg, T, useGT, useMessages } from "gt-react";
import { ChevronRightIcon, PanelRightIcon } from "lucide-react";
import { useState } from "react";
import { JeonGuAllHomeViews } from "../components/jeongu/JeonGuAllHomeViews";
import * as Home from "../components/jeongu/jeonguBotsHome.logic";
import { clearSidebarAutoTuck, useJeonGuPanel } from "../components/jeongu/jeonguPanelCoordination";
import {
  JeonGuDetailsAnchor,
  JeonGuDetailsButton,
  JeonGuWorkspaceDetailsCard,
  useJeonGuDetails,
} from "../components/jeongu/JeonGuWorkspaceDetailsCard";
import { useBotProjects } from "../components/jeongu/useBotProjects";
import { useBotComputers } from "../components/jeongu/useBotsEnabled";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select";
import { SidebarInset, useSidebar } from "../components/ui/sidebar";
import { useWorkflowEnvironmentIds } from "../components/workflows/useWorkflowEnvironmentIds";
import { WorkflowInbox } from "../components/workflows/WorkflowInbox";
import type { WorkflowPaneTab } from "../components/workflows/workflowPane.logic";
import { WorkspacePageHeader } from "../components/WorkspacePageHeader";
import { isElectron } from "../env";
import { useEnvironments, usePrimaryEnvironmentId } from "../state/environments";
import { jeonguWorkflowCountsAcross } from "../state/jeonguWorkflowCounts";
import { useEnvironmentQuery } from "../state/query";
import { serverEnvironment } from "../state/server";

const EMPTY = {
  envId: null as EnvironmentId | null,
  runId: null as string | null,
  nonce: 0,
  runOpen: false,
  tab: null as WorkflowPaneTab | null,
};
type View = typeof EMPTY;
const titles = {
  board: msg("All Board"),
  needs: msg({ context: "runs that wait for the user" })`Needs You`,
  checks: msg("Checks & Runs"),
};

function BotsIndexPage() {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const sidebar = useSidebar();
  const { view: requested } = Route.useSearch();
  const envIds = useWorkflowEnvironmentIds();
  const computers = useBotComputers();
  const primaryEnvId = usePrimaryEnvironmentId();
  const { presentationById } = useEnvironments();
  const { groups, labels } = useBotProjects();
  const counts = useAtomValue(jeonguWorkflowCountsAcross(JSON.stringify([...envIds].toSorted())));
  const boardRows = Home.buildAllBoardRows(groups, counts);
  const showBoard = Home.shouldShowAllBoard(boardRows);
  const activeTab = requested ?? (showBoard ? "board" : "needs");
  const inbox = activeTab === "needs";
  const showHome = !inbox && envIds.length > 0;
  const { measure, ...panel } = useJeonGuPanel();
  const details = useJeonGuDetails(panel, false);
  const [filter, setFilter] = useState<EnvironmentId | null>(null);
  const scope = filter && envIds.includes(filter) ? filter : null;
  const defaultEnv =
    primaryEnvId && envIds.includes(primaryEnvId) ? primaryEnvId : (envIds[0] ?? null);
  const [selectedEnv, setSelectedEnv] = useState<EnvironmentId | null>(defaultEnv);
  if (selectedEnv === null && defaultEnv !== null) setSelectedEnv(defaultEnv);
  const [view, setView] = useState<View>(EMPTY);

  const envId = selectedEnv && envIds.includes(selectedEnv) ? selectedEnv : null;
  const awayEnv = selectedEnv && envId === null ? selectedEnv : null;
  const live = useEnvironmentQuery(
    inbox && envId ? serverEnvironment.workflowsLive({ environmentId: envId, input: {} }) : null,
  );
  const pausedRuns = (live.data?.runs ?? []).filter((r) => r.status === "paused");
  const openQuestions = live.data?.questions.length ?? 0;
  const awayOffline = awayEnv && presentationById.get(awayEnv)?.connection.phase !== "connected";
  const cur = view.envId === envId ? view : EMPTY;
  const envLabel = (id: EnvironmentId) => presentationById.get(id)?.entry.target.label ?? id;
  const setV = (p: Partial<View>) =>
    setView((v) => ({ ...(v.envId === envId ? v : EMPTY), ...p, envId }));
  const activeEnv = inbox ? selectedEnv : scope;
  const detailsEnv =
    [activeEnv, primaryEnvId, ...presentationById.keys()].find(
      (id) => id && presentationById.get(id)?.connection.phase === "connected",
    ) ?? null;
  const showEnvPicker = envIds.length > 1 || (inbox && awayEnv && envIds.length > 0);
  const restoreSidebar = () => {
    clearSidebarAutoTuck();
    if (!sidebar.open) sidebar.setOpen(true);
  };
  return (
    <SidebarInset ref={measure} className="h-dvh min-h-0 overflow-hidden">
      {!requested && showBoard && <Navigate to="/bots" replace search={{ view: "board" }} />}
      <WorkspacePageHeader electron={isElectron} className="gap-2 border-b">
        {(!sidebar.open || panel.tucked) && !sidebar.isMobile && (
          <Button size="xs" variant="ghost" onClick={restoreSidebar}>
            <ChevronRightIcon className="size-3.5" />
            <T context="button that opens the sidebar">Sidebar</T>
          </Button>
        )}
        <h1 className="min-w-0 flex-1 truncate text-sm font-medium">
          <span className="hidden text-muted-foreground sm:inline">
            {gt`Bots / All Projects / `}
          </span>
          {m(titles[activeTab])}
        </h1>
        {showEnvPicker && (
          <Select
            value={activeEnv ?? ""}
            onValueChange={(v) =>
              (inbox ? setSelectedEnv : setFilter)(envIds.find((id) => id === v) ?? null)
            }
          >
            <SelectTrigger
              size="sm"
              className="w-auto max-w-48 min-w-0"
              aria-label={gt({ context: "picks which computer the page shows" })`Environment`}
            >
              <SelectValue>{activeEnv ? envLabel(activeEnv) : gt`All environments`}</SelectValue>
            </SelectTrigger>
            <SelectPopup alignItemWithTrigger={false}>
              {!inbox && (
                <SelectItem value="">
                  <T>All environments</T>
                </SelectItem>
              )}
              {envIds.map((id) => {
                const n = counts.get(id)?.needsYou ?? 0;
                return (
                  <SelectItem key={id} value={id}>
                    {n > 0 ? `${envLabel(id)} (${n})` : envLabel(id)}
                  </SelectItem>
                );
              })}
            </SelectPopup>
          </Select>
        )}
        <JeonGuDetailsButton {...details}>
          <JeonGuWorkspaceDetailsCard
            status={detailsEnv ? "resolved" : "disconnected"}
            environmentId={detailsEnv}
          />
        </JeonGuDetailsButton>
        {!inbox && (
          <Button
            size="xs"
            variant="outline"
            aria-pressed={panel.open}
            onClick={() => (panel.open ? panel.onClose() : panel.onTabChange(panel.activeTab))}
          >
            <PanelRightIcon /> <T context="button that opens the side panel">Panel</T>
          </Button>
        )}
        <Button size="xs" variant="outline" render={<Link to="/bots/setup" />}>
          <T context="the page that builds a bot team">Setup</T>
        </Button>
      </WorkspacePageHeader>
      {!showHome && <JeonGuDetailsAnchor onChange={details.setAnchor} />}

      {showHome ? (
        <JeonGuAllHomeViews
          onDetailsAnchor={details.setAnchor}
          panel={panel}
          checks={activeTab === "checks"}
          groups={groups}
          labels={labels}
          envIds={envIds}
          computers={computers}
          filter={scope}
          envLabel={envLabel}
          onInbox={(envId, runId) => {
            setSelectedEnv(envId);
            setView({ ...EMPTY, envId, runId });
            void navigate({ to: "/bots", search: { view: "needs" } });
          }}
        />
      ) : envId ? (
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          {pausedRuns.length > 0 && (
            <div
              role="region"
              aria-label={gt`Paused runs`}
              className="flex max-h-24 shrink-0 flex-wrap items-center gap-1.5 overflow-y-auto border-b bg-warning/5 px-4 py-1.5 text-xs"
            >
              <Badge variant="warning">{gt`${{ count: pausedRuns.length }} paused`}</Badge>
              <span className="text-muted-foreground">
                {gt`Needs resume · ${{ openQuestions }} open questions`}
              </span>
              {pausedRuns.map((r) => (
                <Button
                  key={r.runId}
                  size="xs"
                  variant={cur.runId === r.runId ? "secondary" : "outline"}
                  onClick={() =>
                    setV({ runId: r.runId, nonce: cur.nonce + 1, runOpen: false, tab: null })
                  }
                >
                  <span className="max-w-44 truncate">{r.title || r.workflow}</span>
                </Button>
              ))}
            </div>
          )}
          <WorkflowInbox
            key={envId}
            environmentId={envId}
            scope="needs-you"
            selectedRunId={cur.runId}
            selectedRunNonce={cur.nonce}
            runOpen={cur.runOpen}
            shownTab={cur.tab}
            onOpenRunDetail={(runId) => setV({ runId, runOpen: true })}
            onCloseRunDetail={() => setV({ runOpen: false })}
            onOpenRun={(runId) => setV({ runId, tab: null })}
            onOpenReference={(runId, ref) => {
              const tid = workflowReferenceThreadId(ref);
              setV({
                runId,
                tab: tid === null ? { kind: ref.kind, key: ref.key } : { thread: tid },
              });
            }}
            onCloseLinked={() => setV({ tab: null })}
            onOpenThread={(runId, t) =>
              setV({
                runId,
                tab: { thread: t.threadId, ...(t.environmentId ? { env: t.environmentId } : {}) },
              })
            }
            onOpenDefinitions={() =>
              void navigate({ to: "/workflows", search: { env: envId, definitions: true } })
            }
          />
        </div>
      ) : (
        <p className="p-6 text-sm text-muted-foreground">
          {awayOffline
            ? envIds.length > 0
              ? gt`${{ name: envLabel(awayEnv) }} is offline. Pick another connected environment above or wait for it to reconnect.`
              : gt`${{ name: envLabel(awayEnv) }} is offline. This page fills in when it reconnects.`
            : awayEnv && envIds.length > 0
              ? gt`Workflows are off on ${{ name: envLabel(awayEnv) }}. Pick another connected environment above.`
              : (Home.computersNotice(computers, m) ?? (
                  <T>
                    Workflows are off on every connected computer. Turn them on in{" "}
                    <Link to="/settings/labs" hash="workflows-beta" className="underline">
                      Settings → Labs → Workflows
                    </Link>
                    .
                  </T>
                ))}
        </p>
      )}
    </SidebarInset>
  );
}

export const Route = createFileRoute("/_chat/bots/")({
  validateSearch: ({ view }: Record<string, unknown>): { view?: "board" | "needs" | "checks" } =>
    view === "board" || view === "needs" || view === "checks" ? { view } : {},
  component: BotsIndexPage,
});
