// oxlint-disable t3code/no-untranslated-copy -- JeonGu-owned Bot UX V1 specialist direct mode defers gt-react translations until post-release
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { atomCommandFailureMessage } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { WorkflowRunsSnapshot } from "@t3tools/contracts/workflow";
import { MessageId } from "@t3tools/contracts/baseSchemas";
import { Link } from "@tanstack/react-router";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import { AlertTriangle, MessageSquareWarning, Send, ShieldAlert } from "lucide-react";
import { useContext, useEffect, useRef, useState } from "react";
import { randomUUID } from "../../lib/utils";
import { serverEnvironment } from "../../state/server";
import * as Threads from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";
import * as Spec from "./jeonguSpecialistView.logic";

const EMPTY_SHELL_ATOM = Atom.make<EnvironmentThreadShell | null>(null);
const ROW = "flex flex-wrap items-center justify-between gap-2";
const WARN_CLS = "flex flex-col gap-2 rounded-md border border-warning/40 bg-warning/10 p-3";
const IDLE = { sending: false, err: null as string | null, pendingNote: null as string | null };
const INITIAL = { ...IDLE, open: false, text: "", exitNote: "", logged: false };

interface DirectPanelProps {
  readonly projectKey: string;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly botId: string;
  readonly currentTid: ThreadId | null;
  readonly liveData: WorkflowRunsSnapshot | null;
}

export function JeonGuSpecialistDirectPanel(p: DirectPanelProps) {
  const key = JSON.stringify([p.environmentId, p.projectId, p.botId, p.currentTid]);
  return <DirectSession key={key} {...p} />;
}

function DirectSession(p: DirectPanelProps) {
  const { environmentId, projectId, botId, currentTid: threadId, liveData } = p;
  const ref = threadId && scopeThreadRef(environmentId, threadId);
  const busyRef = useRef(false);
  const threadState = Threads.useEnvironmentThread(environmentId, threadId);
  const shell = useAtomValue(
    ref ? Threads.environmentThreadShells.threadShellAtom(ref) : EMPTY_SHELL_ATOM,
  );
  const permitted = useAtomValue(serverEnvironment.appendRoomNote.permissionAtom(environmentId));
  const startTurnCmd = useAtomCommand(Threads.startComposerTurn, { reportFailure: false });
  const appendNoteCmd = useAtomCommand(serverEnvironment.appendRoomNote, { reportFailure: false });
  const [direct, setDirect] = useState(INITIAL);
  const { open, text, exitNote, pendingNote, sending, err } = direct;
  const patch = (next: Partial<typeof direct>) => setDirect((d) => ({ ...d, ...next }));
  const logged = { ...IDLE, logged: true };
  const projection = Option.getOrNull(threadState.data);
  const thread = projection?.thread;
  const mismatch = thread && thread.projectId !== projectId;
  const canOperate = permitted && !mismatch && thread?.id === threadId;
  const registry = useContext(RegistryContext);
  const hasUnlisted = (liveData?.unlisted?.questions ?? 0) > 0;
  const gateAtom =
    open && threadId && !mismatch
      ? serverEnvironment.workflowThreadEnforcement({ environmentId, input: { threadId } })
      : null;
  const [evidence, setEvidence] = useState<{
    liveData: typeof liveData;
    atom: typeof gateAtom;
    result: Atom.Type<NonNullable<typeof gateAtom>>;
  } | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- invalidate even an in-flight enforcement read when the workflow snapshot changes
  useEffect(() => {
    if (!gateAtom) return;
    registry.refresh(gateAtom);
    return registry.subscribe(
      gateAtom,
      (result) => setEvidence({ liveData, atom: gateAtom, result }),
      { immediate: true },
    );
  }, [registry, gateAtom, liveData]);
  const result =
    evidence?.atom === gateAtom && evidence.liveData === liveData ? evidence.result : null;
  if (evidence && !result) setEvidence(null);
  const questions =
    result?._tag === "Success" && !result.waiting
      ? (result.value.openQuestions ?? (hasUnlisted ? undefined : []))
      : undefined;
  const failed = result !== null && !result.waiting && questions === undefined;
  const gate = Spec.detectThreadHumanGates({
    environmentId,
    threadId,
    threadStatus: threadState.status,
    projection,
    shellHasPendingApprovals: shell?.hasPendingApprovals === true,
    shellHasPendingRuntimeRequest:
      shell?.hasPendingUserInput === true || shell?.source.pendingRuntimeRequest != null,
    liveLoaded: liveData !== null,
    liveQuestions: liveData?.questions ?? [],
    hasUnlistedQuestions: hasUnlisted,
    botQuestionsLoaded: questions !== undefined,
    botQuestionsError: failed,
    botQuestions: questions ?? [],
  });
  const appendNote = async (note: string) => {
    const res = await appendNoteCmd({
      environmentId,
      input: { projectId, botId, threadId: threadId ?? undefined, note },
    });
    if (res._tag === "Success") return true;
    patch({ sending: false, pendingNote: note, err: atomCommandFailureMessage(res) });
    return false;
  };
  const runBusy = async (fn: () => Promise<void>) => {
    if (busyRef.current) return;
    busyRef.current = true;
    await fn();
    busyRef.current = false;
  };
  const prompt = text.trim();
  const canSend =
    open && canOperate && !sending && pendingNote === null && prompt && gate.state === "clear";
  const sendDirect = async () => {
    if (!canSend || !threadId || !thread) return;
    if (!gateAtom || registry.get(gateAtom) !== result) return;
    patch({ sending: true, err: null, logged: false });
    const messageId = MessageId.make(randomUUID());
    const turn = await startTurnCmd({
      environmentId,
      input: {
        threadId,
        message: { messageId, role: "user", text: prompt, attachments: [] },
        runtimeMode: thread.runtimeMode,
        interactionMode: thread.interactionMode,
      },
    });
    if (turn._tag === "Failure") {
      return patch({ sending: false, err: atomCommandFailureMessage(turn) });
    }
    patch({ text: "" });
    const note = Spec.formatDirectModeRoomNote(botId, prompt, "direct_message");
    if (await appendNote(note)) patch(logged);
  };
  const flushNotes = (action: "exit" | "retry") =>
    runBusy(async () => {
      const exitText = action === "exit" && exitNote.trim();
      const close = { open: false, err: null, exitNote: "" };
      if (!pendingNote && action === "retry") return;
      if (!pendingNote && (!exitText || !canOperate)) return patch(close);
      if (!canOperate) return;
      patch({ sending: true, err: null });
      if (pendingNote && !(await appendNote(pendingNote))) return;
      if (exitText && !(await appendNote(Spec.formatDirectModeRoomNote(botId, exitText, "exit"))))
        return patch({ exitNote: "" });
      patch(action === "exit" ? { ...logged, ...close } : logged);
    });
  const search = { scope: p.projectKey };
  const threadLink = ref && (
    <Link to="/$environmentId/$threadId" params={buildThreadRouteParams(ref)} search={search} />
  );
  const verifying = gate.state === "loading" && threadState.status === "live";
  return (
    <section className="flex flex-col gap-2 rounded-lg border bg-card p-4 text-xs">
      <div className={ROW}>
        <h3 className="flex items-center gap-1.5 font-semibold uppercase tracking-wide text-muted-foreground">
          <MessageSquareWarning className="size-4" /> Direct Mode
        </h3>
        <Button
          size="xs"
          variant={open ? "ghost" : "outline"}
          disabled={sending || (pendingNote !== null && !canOperate)}
          onClick={() =>
            open ? void flushNotes("exit") : patch({ open: true, err: null, logged: false })
          }
        >
          {open ? "Exit direct mode" : "Message directly (bypasses Coordinator)"}
        </Button>
      </div>
      {open && err && (
        <div role="alert" className="flex flex-wrap items-center gap-2 text-destructive">
          <span>{err}</span>
          {pendingNote && (
            <Button
              size="xs"
              variant="outline"
              disabled={sending || !canOperate}
              onClick={() => void flushNotes("retry")}
            >
              Retry room log
            </Button>
          )}
        </div>
      )}
      {!open ? (
        <p className="text-muted-foreground">
          Inspect mode is active by default. Direct messages are logged to .jeongu/room-log.ndjson.
        </p>
      ) : mismatch ? (
        <div role="alert" className={WARN_CLS}>
          This thread belongs to a different project. Direct Mode is unavailable to prevent logging
          messages in the wrong room.
        </div>
      ) : gate.state === "blocked" ? (
        <div role="alert" className={WARN_CLS}>
          <div className="flex items-center gap-1.5 font-medium text-warning-foreground">
            <ShieldAlert className="size-4 shrink-0" />
            <span>{gate.detail}</span>
          </div>
          <ul className="flex flex-col gap-1.5 pl-5">
            {gate.blockers.map(({ kind, label, runId, questionKey }) => {
              const link = runId ? (
                <Link to="/workflows" search={{ env: environmentId, run: runId }} />
              ) : (
                threadLink
              );
              return (
                <li key={`${kind}:${questionKey ?? label}`} className={ROW}>
                  <span>{label}</span>
                  {link && (
                    <Button size="xs" variant="outline" render={link}>
                      {runId ? "Open gate" : "Open thread"}
                    </Button>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      ) : gate.detail ? (
        <div className="flex items-center gap-2 text-muted-foreground">
          <span>{gate.detail}</span>
          {failed && gateAtom && (
            <Button size="xs" variant="outline" onClick={() => registry.refresh(gateAtom)}>
              Retry
            </Button>
          )}
        </div>
      ) : null}
      {open && !mismatch && (gate.state === "clear" || verifying) && (
        <>
          <div className="flex items-center gap-1.5 rounded-md bg-warning/10 px-2.5 py-1.5 text-warning-foreground">
            <AlertTriangle className="size-3.5 shrink-0" />
            Direct messages bypass Coordinator and are logged to .jeongu/room-log.ndjson.
          </div>
          {direct.logged && !err && (
            <p className="text-muted-foreground">Logged to .jeongu/room-log.ndjson.</p>
          )}
          <div className="flex items-end gap-2">
            <Textarea
              aria-label="Direct message to specialist"
              placeholder={`Message @${botId} directly…`}
              disabled={sending}
              value={text}
              onChange={(e) => patch({ text: e.target.value })}
              rows={2}
              className="min-h-14 flex-1 resize-none"
            />
            <Button size="sm" disabled={!canSend} onClick={() => void runBusy(sendDirect)}>
              <Send className="size-3.5" />
              Send
            </Button>
          </div>
          <Textarea
            aria-label="Optional exit summary for Coordinator"
            placeholder="Optional summary note when exiting direct mode…"
            disabled={sending}
            value={exitNote}
            onChange={(e) => patch({ exitNote: e.target.value })}
            rows={1}
            className="min-h-9 resize-none"
          />
        </>
      )}
    </section>
  );
}
