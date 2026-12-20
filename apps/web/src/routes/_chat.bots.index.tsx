// oxlint-disable t3code/no-untranslated-copy -- JeonGu-owned Bot UX V1 All Home defers gt-react translations until post-release
import { useAtomValue } from "@effect/atom-react";
import { workflowReferenceThreadId } from "@t3tools/client-runtime/workflows";
import type { BotQuickDmPin, EnvironmentId, WorkflowRunSubject } from "@t3tools/contracts";
import { Link, createFileRoute, useNavigate } from "@tanstack/react-router";
import { ChevronRightIcon, PinOffIcon } from "lucide-react";
import { useRef, useState } from "react";
import * as Home from "../components/jeongu/jeonguBotsHome.logic";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { SidebarInset, useSidebar } from "../components/ui/sidebar";
import { activeReviewPanelTargetAtom } from "../components/workflows/reviewCard.logic";
import { useWorkflowEnvironmentIds } from "../components/workflows/useWorkflowEnvironmentIds";
import { WorkflowInbox } from "../components/workflows/WorkflowInbox";
import type { WorkflowPaneTab } from "../components/workflows/workflowPane.logic";
import { WorkspacePageHeader } from "../components/WorkspacePageHeader";
import { isElectron } from "../env";
import { persistClientSettingsUpdate, useClientSettings } from "../hooks/useSettings";
import { useSidebarProjectGroups } from "../hooks/useSidebarProjectGroups";
import * as RP from "../rightPanelStore";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { jeonguWorkflowCountsAcross } from "../state/jeonguWorkflowCounts";

const STRIP = "flex shrink-0 flex-wrap items-center gap-1.5 border-b px-4 py-1.5";
const LBL = "text-2xs font-medium text-muted-foreground";
const EMPTY = { runId: null as string | null, runOpen: false, tab: null as WorkflowPaneTab | null };
const projLink = (projectKey: string) => <Link to="/bots/$projectKey" params={{ projectKey }} />;
const unpin = (pin: BotQuickDmPin) =>
  void persistClientSettingsUpdate((c) => ({
    ...c,
    botQuickDmPins: Home.toggleBotQuickDmPin(c.botQuickDmPins, pin),
  }));
const readSurface = () => {
  const t = appAtomRegistry.get(activeReviewPanelTargetAtom);
  if (!t) return null;
  const ref = RP.makeBotsPanelRef(t.environmentId, `${t.cwd}:${t.questionKey}`);
  const st = RP.selectThreadRightPanelState(RP.useRightPanelStore.getState().byThreadKey, ref);
  return st.isOpen ? (st.activeSurfaceId ?? "open") : null;
};

function BotsIndexPage() {
  const navigate = useNavigate();
  const sidebar = useSidebar();
  const envIds = useWorkflowEnvironmentIds();
  const groups = useSidebarProjectGroups();
  const pins = useClientSettings((s) => s.botQuickDmPins);
  const counts = useAtomValue(jeonguWorkflowCountsAcross(JSON.stringify([...envIds].toSorted())));
  const boardRows = Home.buildAllBoardRows(groups, counts);
  const showBoard = boardRows.length >= 2;
  const projects = Home.listSelectableProjects(groups, boardRows);
  const [tab, setTab] = useState<"needs-you" | "board">("needs-you");
  const [pickedEnv, setPickedEnv] = useState<EnvironmentId | null>(null);
  const [view, setView] = useState(EMPTY);
  const beforeRef = useRef<string | null>(null);

  const activeTab = tab === "board" && showBoard ? "board" : "needs-you";
  const activeEnvId = pickedEnv && envIds.includes(pickedEnv) ? pickedEnv : (envIds[0] ?? null);
  const tuck = () => {
    if (sidebar.open && !sidebar.isMobile) sidebar.setOpen(false);
  };
  const tuckAnd = (fn: () => void) => {
    tuck();
    fn();
  };
  const openRef = (runId: string, ref: WorkflowRunSubject) => {
    const tid = workflowReferenceThreadId(ref);
    const next = tid === null ? { kind: ref.kind, key: ref.key } : { thread: tid };
    tuckAnd(() => setView((v) => ({ ...v, runId, tab: next })));
  };
  const onInboxClick = (ev: React.MouseEvent) => {
    const after = readSurface();
    const hitPath = Boolean((ev.target as Element | null)?.closest("[data-review-path]"));
    if (after !== null && (after !== beforeRef.current || hitPath)) tuck();
  };
  const vTab = (k: "needs-you" | "board") => (activeTab === k ? "secondary" : "ghost");
  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden">
      <WorkspacePageHeader electron={isElectron} className="gap-2 border-b">
        {!sidebar.open && !sidebar.isMobile && (
          <Button size="xs" variant="ghost" onClick={() => sidebar.setOpen(true)}>
            <ChevronRightIcon className="size-3.5" />
            <span>Sidebar</span>
          </Button>
        )}
        <h1 className="truncate text-sm font-medium text-foreground">All Bots</h1>
        <Button size="xs" variant={vTab("needs-you")} onClick={() => setTab("needs-you")}>
          Needs You
        </Button>
        {showBoard && (
          <Button size="xs" variant={vTab("board")} onClick={() => setTab("board")}>
            All Board
          </Button>
        )}
        {envIds.length > 1 &&
          envIds.map((id) => (
            <Button
              key={id}
              size="xs"
              variant={activeEnvId === id ? "outline" : "ghost"}
              onClick={() => {
                setPickedEnv(id);
                setView(EMPTY);
              }}
            >
              {id}
            </Button>
          ))}
        <Button className="ms-auto" render={<Link to="/bots/setup" />} size="xs" variant="outline">
          Setup Architect
        </Button>
      </WorkspacePageHeader>

      {projects.length > 0 && (
        <nav aria-label="Bot projects" className={`${STRIP} bg-muted/10`}>
          <span className={LBL}>Projects</span>
          {projects.map((p) => (
            <Button key={p.projectKey} size="xs" variant="outline" render={projLink(p.projectKey)}>
              <span className="max-w-40 truncate">{p.displayName}</span>
              {p.needsYou > 0 && <Badge variant="warning">{p.needsYou}</Badge>}
            </Button>
          ))}
        </nav>
      )}

      {pins.length > 0 && (
        <div aria-label="Quick DM pins" className={`${STRIP} bg-muted/20`}>
          <span className={LBL}>Quick DMs</span>
          {pins.map((pin) => {
            const t = Home.resolveQuickDmPinTarget(pin, groups);
            const lbl = `${pin.botId} · ${t.projectName}`;
            return (
              <span
                key={`${pin.environmentId}:${pin.workspaceRoot}:${pin.botId}`}
                className="inline-flex items-center gap-1 rounded-md border bg-background px-2 py-0.5 text-xs"
              >
                {t.projectKey ? (
                  <Link to="/bots/$projectKey" params={{ projectKey: t.projectKey }}>
                    {lbl}
                  </Link>
                ) : (
                  <span className="text-muted-foreground">{lbl}</span>
                )}
                <button
                  type="button"
                  aria-label={`Unpin ${pin.botId}`}
                  onClick={() => unpin(pin)}
                  className="cursor-pointer text-muted-foreground hover:text-foreground"
                >
                  <PinOffIcon className="size-3" />
                </button>
              </span>
            );
          })}
        </div>
      )}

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
                <Button size="xs" variant="outline" render={projLink(row.projectKey)}>
                  Open workspace
                </Button>
              )}
            </div>
          ))}
        </div>
      ) : activeEnvId ? (
        <div
          className="flex min-h-0 min-w-0 flex-1 flex-col"
          onClickCapture={() => {
            beforeRef.current = readSurface();
          }}
          onClick={onInboxClick}
        >
          <WorkflowInbox
            environmentId={activeEnvId}
            scope="needs-you"
            selectedRunId={view.runId}
            runOpen={view.runOpen}
            shownTab={view.tab}
            onOpenRunDetail={(id) =>
              tuckAnd(() => setView((v) => ({ ...v, runId: id, runOpen: true })))
            }
            onCloseRunDetail={() => setView((v) => ({ ...v, runOpen: false }))}
            onOpenRun={(runId) => setView((v) => ({ ...v, runId, tab: null }))}
            onOpenReference={openRef}
            onCloseLinked={() => setView((v) => ({ ...v, tab: null }))}
            onOpenThread={(id, t) =>
              tuckAnd(() => setView((v) => ({ ...v, runId: id, tab: { thread: t.threadId } })))
            }
            onOpenDefinitions={() =>
              void navigate({ to: "/workflows", search: { env: activeEnvId, definitions: true } })
            }
          />
        </div>
      ) : (
        <p className="p-6 text-sm text-muted-foreground">
          No workflow-enabled environment connected. Use Setup Architect to configure a team.
        </p>
      )}
    </SidebarInset>
  );
}

export const Route = createFileRoute("/_chat/bots/")({ component: BotsIndexPage });
