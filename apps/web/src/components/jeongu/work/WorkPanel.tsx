import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { WorkNode } from "@t3tools/client-runtime/work/graph";
import { workReadingLabel } from "@t3tools/client-runtime/work/labels";
import { readWorkPressure } from "@t3tools/client-runtime/work/measures";
import { createWorkSession, type WorkSession } from "@t3tools/client-runtime/work/session";
import {
  AuthDiagnosticsReadScope,
  type EnvironmentId,
  type OrchestrationV2WorkflowOrigin,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { use, useLayoutEffect, useState, useSyncExternalStore } from "react";

import { HiddenThreadContext } from "~/components/chat/backgroundThread";
import { Button } from "~/components/ui/button";
import { ScrollArea } from "~/components/ui/scroll-area";
import { Spinner } from "~/components/ui/spinner";
import { toastManager } from "~/components/ui/toast";
import { useLiveRegion } from "~/hooks/useLiveRegion";
import { usePrimarySettings } from "~/hooks/useSettings";
import { formatBytes } from "~/lib/formatBytes";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { openLinkedThreadRead, openSideThread } from "~/lib/sideChatPane";
import { requestWorkspaceFocus } from "~/lib/workspaceFocus";
import { useQuietThreadShellSelector, useServerConfigs } from "~/state/entities";
import { useEnvironmentLabel } from "~/state/environments";
import { environmentHostPressureAtom } from "~/state/presentation";
import { useEnvironmentQuery } from "~/state/query";
import { runDiagnosticsClient, useRunDiagnosticsAvailability } from "~/state/runDiagnostics";
import { serverEnvironment } from "~/state/server";
import { useEnvironmentScope } from "~/state/session";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { createWorkPort, retryWorkFamily } from "~/state/work";
import { buildThreadRouteParams } from "~/threadRoutes";
import { formatShortTimestamp } from "~/timestampFormat";
import { useWorkTime } from "./workPresentation";
import { WorkView } from "./WorkView";

function HostReading({ environmentId }: { environmentId: EnvironmentId }) {
  const gt = useGT();
  const formatTime = useWorkTime();
  const reading = useEnvironmentQuery(
    serverEnvironment.hostResources({ environmentId, input: {} }),
  );
  if (reading.data === null) {
    return (
      <p className="text-muted-foreground">
        {reading.error === null ? <T>Checking…</T> : <T>This computer did not answer.</T>}
      </p>
    );
  }
  const { cpuUtilization, availableMemoryBytes, totalMemoryBytes, diskFreeBytes, sampledAt } =
    reading.data;
  return (
    <p className="tabular-nums">
      {[
        cpuUtilization === null
          ? gt`CPU use unknown`
          : gt`${{ percent: Math.round(cpuUtilization * 100) }}% CPU in use`,
        gt`${{ free: formatBytes(availableMemoryBytes) }} of ${{ total: formatBytes(totalMemoryBytes) }} memory available`,
        diskFreeBytes == null
          ? gt`Disk space unknown`
          : gt`${{ free: formatBytes(diskFreeBytes) }} disk free`,
        gt`at ${{ time: formatTime(sampledAt) }}`,
      ].join(" · ")}
    </p>
  );
}

/** One reading, taken when asked. High use is not pressure, so it is shown apart from it. */
function HostReadingOnRequest({ environmentId }: { environmentId: EnvironmentId }) {
  const [asked, setAsked] = useState(false);
  return asked ? (
    <HostReading environmentId={environmentId} />
  ) : (
    <div>
      <Button size="xs" variant="outline" onClick={() => setAsked(true)}>
        <T>Check this computer</T>
      </Button>
    </div>
  );
}

/** The chat is a step of a workflow run on this computer: its other steps load when asked. */
function WorkflowSteps({
  origin,
  session,
}: {
  origin: OrchestrationV2WorkflowOrigin;
  session: WorkSession;
}) {
  const gt = useGT();
  const [state, setState] = useState<"idle" | "loading" | "shown">("idle");
  const readRun = useAtomCommand(serverEnvironment.readWorkflowRun, { reportFailure: false });
  if (state === "shown") return null;
  const load = async () => {
    setState("loading");
    const result = await readRun({
      environmentId: origin.environmentId,
      input: { runId: origin.runId },
    });
    if (result._tag === "Success") session.showWorkflow(result.value);
    else toastManager.add({ type: "error", title: gt`Could not load the workflow's steps` });
    setState(result._tag === "Success" ? "shown" : "idle");
  };
  return (
    <Button size="xs" variant="outline" disabled={state === "loading"} onClick={() => void load()}>
      {state === "loading" ? <Spinner size="xs" /> : null}
      <T>Load workflow steps</T>
    </Button>
  );
}

const neverChanges = () => () => {};

function ThreadWork({ threadRef, shown }: { threadRef: ScopedThreadRef; shown: boolean }) {
  const { environmentId } = threadRef;
  const m = useMessages();
  const navigate = useNavigate();
  const view = useOwnerWindow();
  const { regionRef, announce } = useLiveRegion();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const [session] = useState(() =>
    createWorkSession(
      createWorkPort(threadRef, view, {
        resolve: m,
        announce: (notices, shown) => {
          const spoken = notices.flatMap(({ nodeKey }) => {
            const reading = shown.readings.get(nodeKey);
            const label =
              reading &&
              workReadingLabel(
                reading,
                shown.hostNowMs,
                (atMs) => formatShortTimestamp(new Date(atMs).toISOString(), timestampFormat),
                m,
              );
            return label ? [`${shown.graph.nodes.get(nodeKey)?.title}: ${label.text}`] : [];
          });
          announce(spoken.join(". "));
        },
      }),
    ),
  );
  // Unsubscribing is what stops the session. It keeps only which agent was selected.
  const snapshot = useSyncExternalStore(
    shown ? session.subscribe : neverChanges,
    session.getSnapshot,
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the session's lag measurement which received updates this commit put on screen
  useLayoutEffect(() => {
    if (snapshot !== null) session.reflected(snapshot);
  }, [session, snapshot]);
  const config = useServerConfigs().get(environmentId);
  const pressure = useAtomValue(environmentHostPressureAtom, (all) => all.get(environmentId));
  const label = useEnvironmentLabel(environmentId);
  const availability = useRunDiagnosticsAvailability(environmentId);
  const readsDiagnostics = useEnvironmentScope(environmentId, AuthDiagnosticsReadScope);
  const workflowRun = useQuietThreadShellSelector(threadRef, (shell) => shell?.source.workflowRun);
  const loadEarlier = useAtomCommand(threadEnvironment.loadEarlierHistory);

  const openThread = ({ target, title }: WorkNode) => {
    if (target === null) return;
    if (target.linkedLabel !== undefined) {
      openLinkedThreadRead({
        panelRef: threadRef,
        target: {
          viaEnvironmentId: environmentId,
          environmentId: target.environmentId,
          threadId: target.threadId,
          label: target.linkedLabel,
          title,
        },
        intent: "primary",
        navigate,
      });
      return;
    }
    const ref = scopeThreadRef(target.environmentId, target.threadId);
    if (target.threadId === threadRef.threadId) {
      requestWorkspaceFocus({ area: "content" }, view.document);
      return;
    }
    openSideThread({
      threadRef: ref,
      panelRef: threadRef,
      intent: "primary",
      navigate: (to) =>
        void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(to) }),
    });
  };

  return (
    <div data-testid="work-panel" className="flex h-full min-h-0 flex-col">
      <div ref={regionRef} aria-live="polite" className="sr-only" />
      {!shown ? null : snapshot === null || !snapshot.graph.nodes.has(snapshot.graph.leadKey) ? (
        <div className="flex h-full items-center justify-center gap-2 text-xs text-muted-foreground">
          <Spinner size="sm" />
          <T>Loading…</T>
        </div>
      ) : (
        <ScrollArea scrollFade>
          <WorkView
            snapshot={snapshot}
            host={{
              label,
              pressure: readWorkPressure(
                config?.environment.platform.os ?? null,
                snapshot.connected ? (pressure ?? null) : null,
              ),
              snapshot: <HostReadingOnRequest environmentId={environmentId} />,
            }}
            diagnostics={{
              lookupClient: runDiagnosticsClient,
              availability: (id) =>
                id === environmentId ? availability : runDiagnosticsClient.availability(id),
            }}
            workflow={
              workflowRun?.environmentId === environmentId ? (
                <WorkflowSteps origin={workflowRun} session={session} />
              ) : null
            }
            onFocus={session.focus}
            onOpenThread={openThread}
            onLoadEarlier={(threadId) => void loadEarlier({ environmentId, input: { threadId } })}
            onRetryFamily={() => retryWorkFamily(threadRef)}
            onOpenEnvironmentDiagnostics={
              readsDiagnostics && config !== undefined
                ? () =>
                    void navigate({
                      to: "/settings/diagnostics",
                      search: { machine: environmentId },
                    })
                : undefined
            }
          />
        </ScrollArea>
      )}
    </div>
  );
}

/**
 * What agents are doing in this chat, solo or not. Out of sight, whether the panel is closed or the
 * chat is kept under Settings, it holds no stream, timer or read. Another chat is another session.
 */
export function WorkPanel({
  threadRef,
  visible,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly visible: boolean;
}) {
  const hiddenThread = use(HiddenThreadContext);
  return (
    <ThreadWork
      key={scopedThreadKey(threadRef)}
      threadRef={threadRef}
      shown={visible && !hiddenThread}
    />
  );
}
