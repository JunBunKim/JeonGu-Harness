// oxlint-disable t3code/no-untranslated-copy -- JeonGu-owned Bot UX V1 All Home defers gt-react translations until post-release
import { useAtomValue } from "@effect/atom-react";
import { workflowReferenceThreadId } from "@t3tools/client-runtime/workflows";
import type { EnvironmentId } from "@t3tools/contracts";
import { normalizeProjectPathForComparison as normPath } from "@t3tools/shared/path";
import { Link, createFileRoute, useNavigate } from "@tanstack/react-router";
import { ChevronRightIcon, XIcon } from "lucide-react";
import { useRef, useState } from "react";
import * as Home from "../components/jeongu/jeonguBotsHome.logic";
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
import { activeReviewPanelTargetAtom } from "../components/workflows/reviewCard.logic";
import { useWorkflowEnvironmentIds } from "../components/workflows/useWorkflowEnvironmentIds";
import { WorkflowInbox } from "../components/workflows/WorkflowInbox";
import type { WorkflowPaneTab } from "../components/workflows/workflowPane.logic";
import { WorkspacePageHeader } from "../components/WorkspacePageHeader";
import { isElectron } from "../env";
import { useMediaQuery } from "../hooks/useMediaQuery";
import { persistClientSettingsUpdate, useClientSettings } from "../hooks/useSettings";
import { useSidebarProjectGroups } from "../hooks/useSidebarProjectGroups";
import * as RP from "../rightPanelStore";
import { appAtomRegistry } from "../rpc/atomRegistry";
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
const pLink = (projectKey: string) => <Link to="/bots/$projectKey" params={{ projectKey }} />;
const isPanelOpen = () => {
  const t = appAtomRegistry.get(activeReviewPanelTargetAtom);
  if (!t) return false;
  const ref = RP.makeBotsPanelRef(t.environmentId, `${t.cwd}:${t.questionKey}`);
  return RP.selectThreadRightPanelState(RP.useRightPanelStore.getState().byThreadKey, ref).isOpen;
};

function BotsIndexPage() {
  const navigate = useNavigate();
  const sidebar = useSidebar();
  const widePanel = useMediaQuery("xl");
  const envIds = useWorkflowEnvironmentIds();
  const primaryEnvId = usePrimaryEnvironmentId();
  const { presentationById } = useEnvironments();
  const groups = useSidebarProjectGroups();
  const counts = useAtomValue(jeonguWorkflowCountsAcross(JSON.stringify([...envIds].toSorted())));
  const quickPins = useClientSettings((s) => s.botQuickDmPins);
  const boardRows = Home.buildAllBoardRows(groups, counts);
  const showBoard = Home.shouldShowAllBoard(boardRows);
  const projects = Home.listSelectableProjects(groups, boardRows);
  const [tab, setTab] = useState<"needs-you" | "board">("needs-you");
  const defaultEnv =
    primaryEnvId && envIds.includes(primaryEnvId) ? primaryEnvId : (envIds[0] ?? null);
  const [selectedEnv, setSelectedEnv] = useState<EnvironmentId | null>(defaultEnv);
  if (selectedEnv === null && defaultEnv !== null) setSelectedEnv(defaultEnv);
  const [view, setView] = useState<View>(EMPTY);
  const openBeforeRef = useRef(false);

  const activeTab = tab === "board" && showBoard ? "board" : "needs-you";
  const envId = selectedEnv && envIds.includes(selectedEnv) ? selectedEnv : null;
  const awayEnv = selectedEnv && envId === null ? selectedEnv : null;
  const live = useEnvironmentQuery(
    envId ? serverEnvironment.workflowsLive({ environmentId: envId, input: {} }) : null,
  );
  const pausedRuns = (live.data?.runs ?? []).filter((r) => r.status === "paused");
  const openQuestions = live.data?.questions.length ?? 0;
  const cur = view.envId === envId ? view : EMPTY;
  const envLabel = (id: EnvironmentId) => presentationById.get(id)?.entry.target.label ?? id;
  const setV = (p: Partial<View>) =>
    setView((v) => ({ ...(v.envId === envId ? v : EMPTY), ...p, envId }));
  const onInboxClick = (ev: React.MouseEvent) => {
    const hit = Boolean((ev.target as Element | null)?.closest("[data-review-path]"));
    const tuck = widePanel && sidebar.open && !sidebar.isMobile && isPanelOpen();
    if (tuck && (!openBeforeRef.current || hit)) sidebar.setOpen(false);
  };
  const activeEnv = envId ?? awayEnv;
  const showEnvPicker =
    activeEnv !== null &&
    ((envIds.length > 1 && envId !== null) || (awayEnv !== null && envIds.length > 0));
  const tabBtn = (k: "needs-you" | "board", label: string) => (
    <Button size="xs" variant={activeTab === k ? "secondary" : "ghost"} onClick={() => setTab(k)}>
      {label}
    </Button>
  );
  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden">
      <WorkspacePageHeader electron={isElectron} className="gap-2 border-b">
        {!sidebar.open && !sidebar.isMobile && (
          <Button size="xs" variant="ghost" onClick={() => sidebar.setOpen(true)}>
            <ChevronRightIcon className="size-3.5" />
            Sidebar
          </Button>
        )}
        <h1 className="min-w-0 truncate text-sm font-medium text-foreground">All Bots</h1>
        <Button
          className="ms-auto shrink-0"
          render={<Link to="/bots/setup" />}
          size="xs"
          variant="outline"
        >
          Setup
        </Button>
      </WorkspacePageHeader>

      <div className="flex max-h-24 shrink-0 flex-wrap items-center gap-1.5 overflow-y-auto border-b bg-muted/15 px-4 py-1.5">
        {tabBtn("needs-you", "Needs You")}
        {showBoard && tabBtn("board", "All Board")}
        {showEnvPicker && (
          <Select
            value={activeEnv}
            onValueChange={(v) => v !== null && setSelectedEnv(v as EnvironmentId)}
          >
            <SelectTrigger size="sm" className="w-auto max-w-48 min-w-0" aria-label="Environment">
              <SelectValue>{envLabel(activeEnv)}</SelectValue>
            </SelectTrigger>
            <SelectPopup alignItemWithTrigger={false}>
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
        {projects.length > 0 && (
          <nav aria-label="Bot projects" className="flex flex-wrap items-center gap-1.5">
            <span className="text-2xs font-medium text-muted-foreground">Projects</span>
            {projects.map((p) => (
              <Button key={p.projectKey} size="xs" variant="outline" render={pLink(p.projectKey)}>
                <span className="max-w-40 truncate">{p.displayName}</span>
                {p.needsYou > 0 && <Badge variant="warning">{p.needsYou}</Badge>}
              </Button>
            ))}
          </nav>
        )}
        {quickPins.length > 0 && (
          <nav aria-label="Pinned bots" className="flex flex-wrap items-center gap-1.5">
            <span className="text-2xs font-medium text-muted-foreground">Pinned</span>
            {quickPins.map((pin) => {
              const resolved = Home.resolvePinnedBotTarget(groups, pin);
              const label = Home.formatQuickDmPinLabel(pin, resolved, envLabel);
              const k = `${pin.environmentId}:${normPath(pin.workspaceRoot)}:${pin.botId}`;
              return (
                <span key={k} className="inline-flex items-center gap-0.5">
                  {resolved ? (
                    <Button
                      size="xs"
                      variant="outline"
                      render={
                        <Link
                          to="/bots/$projectKey"
                          params={{ projectKey: resolved.group.projectKey }}
                          search={resolved.search}
                        />
                      }
                    >
                      <span className="max-w-56 truncate">{label}</span>
                    </Button>
                  ) : (
                    <Badge variant="outline">{label}</Badge>
                  )}
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    aria-label={`Unpin ${label}`}
                    onClick={() =>
                      void persistClientSettingsUpdate((cur) => ({
                        ...cur,
                        botQuickDmPins: Home.toggleBotQuickDmPin(cur.botQuickDmPins, pin),
                      })).catch(() => undefined)
                    }
                  >
                    <XIcon className="size-3" />
                  </Button>
                </span>
              );
            })}
          </nav>
        )}
      </div>

      {activeTab === "board" ? (
        <div className="grid gap-3 overflow-y-auto p-4 sm:grid-cols-2 lg:grid-cols-3">
          {boardRows.map((row) => (
            <div
              key={`${row.projectKey ?? row.workspaceRoot}:${row.environmentId}`}
              className="flex flex-col gap-2 rounded-lg border bg-card p-3"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="truncate text-sm font-medium">{row.displayName}</span>
                {row.needsYou > 0 && <Badge variant="warning">{row.needsYou} waiting</Badge>}
              </div>
              <div className="text-xs text-muted-foreground">
                {row.active} active · {row.total} total
              </div>
              {row.projectKey && (
                <Button size="xs" variant="outline" render={pLink(row.projectKey)}>
                  Open workspace
                </Button>
              )}
            </div>
          ))}
        </div>
      ) : envId ? (
        <div
          className="flex min-h-0 min-w-0 flex-1 flex-col"
          onClickCapture={() => {
            openBeforeRef.current = isPanelOpen();
          }}
          onClick={onInboxClick}
        >
          {pausedRuns.length > 0 && (
            <div
              role="region"
              aria-label="Paused runs"
              className="flex max-h-24 shrink-0 flex-wrap items-center gap-1.5 overflow-y-auto border-b bg-warning/5 px-4 py-1.5 text-xs"
            >
              <Badge variant="warning">{pausedRuns.length} paused</Badge>
              <span className="text-muted-foreground">
                Needs resume · {openQuestions} open questions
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
          {awayEnv
            ? `${envLabel(awayEnv)} is offline. Pick another connected environment above or wait for it to reconnect.`
            : "No workflow-enabled environment connected. Use Setup to configure a team."}
        </p>
      )}
    </SidebarInset>
  );
}

export const Route = createFileRoute("/_chat/bots/")({ component: BotsIndexPage });
