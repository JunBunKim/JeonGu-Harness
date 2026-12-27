import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import { msg, T, useGT, useMessages } from "gt-react";
import type { ReactNode } from "react";
import { deriveTimelineEntriesFromVisibleTurnItems } from "../../session-logic";
import { useEnvironmentThread } from "../../state/threads";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { BotThreadLink } from "./JeonGuBotLifecycle";

const CARD = "flex flex-col gap-2 rounded-lg border bg-card p-4";
const HEAD = "text-xs font-semibold uppercase tracking-wide text-muted-foreground";
const ROW = "flex flex-wrap items-center justify-between gap-2";
const LIST = "max-h-64 space-y-2 overflow-y-auto rounded-md bg-muted/30 p-3";
const ROLE = {
  user: msg({ context: "who wrote a chat message" })`user`,
  assistant: msg({ context: "who wrote a chat message" })`assistant`,
  system: msg({ context: "who wrote a chat message" })`system`,
} as const;

export function SpecialistCard(p: {
  readonly title: string;
  readonly right?: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <section className={CARD}>
      <div className={ROW}>
        <h3 className={HEAD}>{p.title}</h3>
        {p.right}
      </div>
      {p.children}
    </section>
  );
}

export function SpecialistErrRow(p: {
  readonly msg: string;
  readonly onRetry?: () => void;
  readonly cls?: string;
}) {
  return (
    <div role="alert" className={`flex items-center gap-2 text-xs text-destructive ${p.cls ?? ""}`}>
      <span>{p.msg}</span>
      {p.onRetry && (
        <Button size="xs" variant="outline" onClick={p.onRetry}>
          <T>Retry</T>
        </Button>
      )}
    </div>
  );
}

export function SpecialistMsg(p: {
  readonly text: string;
  readonly alert?: boolean;
  readonly pad?: boolean;
}) {
  return (
    <p
      role={p.alert ? "alert" : undefined}
      className={`text-xs ${p.pad ? "p-4 " : ""}${p.alert ? "text-destructive" : "text-muted-foreground"}`}
    >
      {p.text}
    </p>
  );
}

export function JeonGuSpecialistReadOnlyThread(p: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly projectKey: string;
  readonly threadId: ThreadId | null;
  readonly isEarlier: boolean;
  readonly onBack?: (() => void) | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const state = useEnvironmentThread(p.environmentId, p.threadId);
  const proj = Option.getOrNull(state.data);
  const syncErr = Option.getOrNull(state.error)?.message ?? null;
  const mismatch = proj !== null && proj.thread.projectId !== p.projectId;
  const msgs =
    proj && !mismatch
      ? deriveTimelineEntriesFromVisibleTurnItems({
          visibleTurnItems: proj.visibleTurnItems,
          optimisticMessages: [],
        })
          .flatMap((entry) =>
            entry.kind === "message" &&
            !(
              entry.projectedItem?.item.type === "user_message" &&
              entry.projectedItem.item.workflowScript
            )
              ? [entry.message]
              : [],
          )
          .slice(-20)
      : [];
  const backBtn =
    p.isEarlier && p.onBack ? (
      <Button size="xs" variant="ghost" onClick={p.onBack}>
        <T>Return to current thread</T>
      </Button>
    ) : null;

  return (
    <SpecialistCard
      title={p.isEarlier ? gt`Earlier thread (read-only)` : gt`Recent thread activity (read-only)`}
      right={
        <div className="flex flex-wrap items-center gap-1.5">
          {backBtn}
          {p.threadId && state.status !== "deleted" && !mismatch && (
            <BotThreadLink
              environmentId={p.environmentId}
              threadId={p.threadId}
              projectKey={p.projectKey}
            />
          )}
        </div>
      }
    >
      {!p.threadId ? (
        <SpecialistMsg text={gt`No active thread yet for this bot.`} />
      ) : state.status === "deleted" ? (
        <SpecialistMsg text={gt`This thread no longer exists on this environment.`} />
      ) : mismatch ? (
        <SpecialistMsg text={gt`Thread belongs to a different project; preview blocked.`} alert />
      ) : syncErr && msgs.length === 0 ? (
        <SpecialistErrRow msg={syncErr} />
      ) : !proj ? (
        <SpecialistMsg text={gt`Loading thread activity…`} />
      ) : (
        <>
          {syncErr ? (
            <SpecialistErrRow msg={gt`Showing cached activity: ${{ reason: syncErr }}`} />
          ) : state.status === "cached" ? (
            <SpecialistMsg
              text={msgs.length > 0 ? gt`Showing cached activity.` : gt`No cached messages.`}
            />
          ) : state.status === "synchronizing" ? (
            <SpecialistMsg text={gt`Syncing thread activity…`} />
          ) : msgs.length === 0 ? (
            <SpecialistMsg text={gt`No messages recorded yet.`} />
          ) : null}
          {msgs.length > 0 && (
            <ul className={LIST}>
              {msgs.map((message) => (
                <li key={message.id} className="space-y-0.5 text-xs">
                  <Badge variant="outline">{m(ROLE[message.role])}</Badge>
                  <p className="whitespace-pre-wrap text-foreground">
                    {message.text ||
                      (message.attachments?.length
                        ? gt`[attachment]`
                        : gt({ context: "chat message without text" })`(empty)`)}
                  </p>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </SpecialistCard>
  );
}
