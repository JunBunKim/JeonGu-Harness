// oxlint-disable t3code/no-untranslated-copy -- JeonGu-owned Bot UX V1 Team Room defers gt-react translations until post-release
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  createEnvironmentRpcQueryAtomFamily,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { allWorkflowRunNodes, groupWorkflowRuns } from "@t3tools/client-runtime/workflows";
import {
  WS_METHODS,
  type EnvironmentId,
  type ProjectId,
  type WorkflowRunDetail,
} from "@t3tools/contracts";
import { normalizeProjectPathForComparison as normPath } from "@t3tools/shared/path";
import { Link } from "@tanstack/react-router";
import { equals } from "effect/Equal";
import { AsyncResult, Atom } from "effect/reactivity";
import { AlertTriangleIcon, ChevronRightIcon, HashIcon, SendIcon } from "lucide-react";
import { useContext, useEffect, useRef, useState } from "react";
import { connectionAtomRuntime } from "../../connection/runtime";
import { isElectron } from "../../env";
import { useLiveRefresh } from "../../hooks/useLiveRefresh";
import { useStableCallback } from "../../hooks/useStableCallback";
import { randomUUID } from "../../lib/utils";
import { useEnvironments } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { ComposerBanner } from "../chat/ComposerBanner";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SidebarInset, useSidebar } from "../ui/sidebar";
import { Textarea } from "../ui/textarea";
import { WorkflowRunTrack } from "../workflows/WorkflowRunProgress";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { scopeWorkflowsToWorkspace } from "./jeonguBotsHome.logic";
import * as Room from "./jeonguTeamRoom.logic";

type Member = { id: ProjectId; environmentId: EnvironmentId; workspaceRoot: string };
const runLink = (env: EnvironmentId, run?: string) => (
  <Link to="/workflows" search={run ? { env, run } : { env }} />
);
const fmtTok = (n: number) => (n >= 1000 ? `${Math.round(n / 1000)}k` : `${n}`);
const IDLE_COMP = { text: "", sending: false, err: null as string | null };
// The shared workflowRun refresh trigger restarts unlisted reads on every live snapshot.
const roomRun = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "team-room:run",
  tag: WS_METHODS.workflowsGet,
  staleTimeMs: 0,
  isFinal: (d) => d.run.endedAt !== null,
});
const roomRunsByIdsAtom = Atom.family(([environmentId, ...ids]: [EnvironmentId, ...string[]]) => {
  const queries = ids.map((runId) => roomRun({ environmentId, input: { runId } }));
  return Atom.make((get) => {
    const authoritative = new Map<string, WorkflowRunDetail>();
    for (const query of queries) {
      const detail = AsyncResult.getOrElse(get(query), () => null);
      if (detail) authoritative.set(detail.run.runId, detail);
    }
    return { queries, authoritative };
  });
});
function TeamRoomBody({ member }: { member: Member }) {
  const { environmentId, id: projectId, workspaceRoot } = member;
  const tag = Room.roomTagForWorkspace(workspaceRoot);
  const registry = useContext(RegistryContext);
  const [comp, setComp] = useState(IDLE_COMP);
  const canStart = useAtomValue(serverEnvironment.startWorkflowRun.permissionAtom(environmentId));
  const startCmd = useAtomCommand(serverEnvironment.startWorkflowRun, { reportFailure: false });
  const live = serverEnvironment.workflowsLive({ environmentId, input: {} });
  const { data: snapshot } = useEnvironmentQuery(live);
  const page = serverEnvironment.workflowsListByTag({ environmentId, input: { tag, limit: 25 } });
  const { data, error, isPending } = useEnvironmentQuery(page);
  const [track, setTrack] = useState({ ld: snapshot, data, retired: new Set<string>() });
  const root = normPath(workspaceRoot);
  const inScope = (t: string) =>
    (t.startsWith("room:") && normPath(t.slice(5)) === root) ||
    (t.startsWith("project:") && normPath(t.slice(8)) === root);
  const relevant = (d: NonNullable<typeof snapshot>) => {
    const ids = new Set(data?.runs.map((r) => r.runId));
    for (const r of d.runs) if (r.tags?.some(inScope)) ids.add(r.runId);
    const matches = ({ runId }: { runId: string }) => ids.has(runId);
    return [d.runs.filter(matches), d.questions.filter(matches), d.unlisted];
  };
  const ld =
    snapshot &&
    snapshot !== track.ld &&
    (!track.ld || !equals(relevant(snapshot), relevant(track.ld)))
      ? snapshot
      : track.ld;
  if (ld !== track.ld || data !== track.data) {
    const gone = new Set([...track.retired, ...(track.ld?.runs ?? []).map((r) => r.runId)]);
    for (const r of ld?.runs ?? []) gone.delete(r.runId);
    const retired = new Set(
      data?.runs.filter((r) => !r.endedAt && gone.has(r.runId)).map((r) => r.runId),
    );
    setTrack({ ld, data, retired });
  }
  const opts = { retiredLiveIds: track.retired };
  const pre = Room.mergeRoomRunsWithLive(data, ld, workspaceRoot, opts);
  const ids = pre.staleRunIds.toSorted();
  const { queries, authoritative } = useAtomValue(roomRunsByIdsAtom([environmentId, ...ids]));
  const room = authoritative.size
    ? Room.mergeRoomRunsWithLive(data, ld, workspaceRoot, { ...opts, authoritative })
    : pre;
  type Query = Atom.Atom<AsyncResult.AsyncResult<unknown, unknown>>;
  const pending = useRef({ ld, data, checked: new Set<Query>(), queued: new Set<Query>() });
  const refreshRoom = useStableCallback((all = true) => {
    const prev = pending.current;
    const advanced = prev.ld !== null && prev.ld !== ld;
    const checked = prev.ld === ld && prev.data === data ? prev.checked : new Set<Query>();
    const queued = new Set<Query>();
    const read = (query: Query, stale = false) => {
      const requested = all || advanced || prev.queued.has(query);
      if (!requested && (!stale || checked.has(query))) return;
      if (registry.get(query).waiting) {
        if (requested) queued.add(query);
      } else {
        checked.add(query);
        registry.refresh(query);
      }
    };
    read(page);
    queries.forEach((q, i) => read(q, room.staleRunIds.includes(ids[i]!)));
    pending.current = { ld, data, checked, queued };
    return !queued.size;
  });
  useLiveRefresh(refreshRoom, { key: `team-room:${environmentId}:${tag}`, intervalMs: 15_000 });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drain queued RPCs on settlement and recheck stale details once per page or live snapshot
  useEffect(() => {
    refreshRoom(false);
  });
  const scoped = scopeWorkflowsToWorkspace(ld?.runs ?? [], ld?.questions ?? [], workspaceRoot);
  const roomIds = new Set([...room.runs.map((r) => r.runId), ...room.staleRunIds]);
  const allRuns = [...room.runs, ...scoped.runs.filter((r) => !roomIds.has(r.runId))];
  const allQs = [...room.questions, ...scoped.questions.filter((q) => !roomIds.has(q.runId))];
  const holds = Room.summarizeRoomHolds(allRuns, allQs);
  const nodes = allWorkflowRunNodes(groupWorkflowRuns([], allRuns, allQs));
  const byId = new Map(nodes.map((n) => [n.run.runId, n]));
  const sendingRef = useRef(false);
  const keyRef = useRef("");
  const submit = async () => {
    const prompt = comp.text.trim();
    if (!prompt || sendingRef.current || !canStart) return;
    sendingRef.current = true;
    if (!keyRef.current) keyRef.current = randomUUID();
    setComp((c) => ({ ...c, sending: true, err: null }));
    const res = await startCmd({
      environmentId,
      input: { projectId, prompt, idempotencyKey: keyRef.current },
    });
    sendingRef.current = false;
    if (res._tag === "Failure") {
      const e = squashAtomCommandFailure(res);
      const err = e instanceof Error && e.message ? e.message : "Could not start room run.";
      return setComp((c) => ({ ...c, sending: false, err }));
    }
    keyRef.current = "";
    setComp(IDLE_COMP);
    refreshRoom();
  };
  const renderItem = (it: Room.RoomTimelineItem) => {
    if (it.kind === "rollover") {
      return (
        <div key={it.key} className="flex items-center gap-2 py-1 text-2xs text-muted-foreground">
          <span className="h-px flex-1 bg-border" />
          <span>{`Context rollover · Epoch ${it.marker.epoch} · ${fmtTok(it.marker.triggerTokens)} / ${fmtTok(it.marker.thresholdTokens)}`}</span>
          <span className="h-px flex-1 bg-border" />
        </div>
      );
    }
    const node = byId.get(it.run.runId);
    const hasQ = !!node?.questions.length;
    return (
      <article key={it.key} className="flex flex-col gap-1.5 rounded-lg border bg-card p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="truncate text-sm font-medium">{it.run.title}</span>
          <div className="flex items-center gap-2">
            {node && <WorkflowRunTrack node={node} />}
            <Badge variant={hasQ || it.run.status === "paused" ? "warning" : "outline"}>
              {it.run.status}
            </Badge>
            <Button size="xs" variant="outline" render={runLink(environmentId, it.run.runId)}>
              {hasQ ? "Answer" : "Open run"}
            </Button>
          </div>
        </div>
        {it.run.promptSummary && (
          <p className="line-clamp-3 text-xs text-muted-foreground">{it.run.promptSummary}</p>
        )}
        {it.run.detail && <p className="truncate text-xs text-muted-foreground">{it.run.detail}</p>}
      </article>
    );
  };
  const items = Room.buildRoomTimeline(room.runs, room.rollovers);
  const holdLink = runLink(environmentId, holds.firstActionRunId ?? undefined);
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-4">
        {error && (
          <div role="alert" className="flex items-center gap-2 text-xs text-destructive">
            <span>{error}</span>
            <Button size="xs" variant="outline" onClick={() => refreshRoom()}>
              Retry
            </Button>
          </div>
        )}
        {items.length ? (
          items.map(renderItem)
        ) : (
          <p className="text-xs text-muted-foreground">
            {isPending && !data
              ? "Loading runs…"
              : "No Team Room mission runs yet. Post a prompt below to launch your project team."}
          </p>
        )}
      </div>
      <div className="shrink-0 border-t px-4 py-3">
        {holds.holdText && (
          <ComposerBanner.Root detached variant="warning" role="alert" className="mb-2">
            <ComposerBanner.Row>
              <ComposerBanner.Icon>
                <AlertTriangleIcon />
              </ComposerBanner.Icon>
              <ComposerBanner.Content>
                <span className="truncate font-medium">{holds.holdText}</span>
              </ComposerBanner.Content>
              <ComposerBanner.Actions>
                <Button size="xs" variant="outline" render={holdLink}>
                  Needs You
                </Button>
              </ComposerBanner.Actions>
            </ComposerBanner.Row>
          </ComposerBanner.Root>
        )}
        {comp.err && (
          <p role="alert" className="mb-2 text-xs text-destructive">
            {comp.err}{" "}
            <Link to="/bots/setup" className="underline">
              Open Setup
            </Link>
          </p>
        )}
        <div className="flex items-end gap-2">
          <Textarea
            aria-label="Team Room prompt"
            placeholder="Start a Team Room mission run…"
            disabled={comp.sending}
            value={comp.text}
            onChange={(e) => {
              keyRef.current = "";
              setComp({ ...comp, text: e.target.value });
            }}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                e.preventDefault();
                void submit();
              }
            }}
            rows={2}
            className="min-h-14 flex-1 resize-none"
          />
          <Button
            size="sm"
            disabled={!canStart || comp.sending || !comp.text.trim()}
            onClick={() => void submit()}
          >
            <SendIcon className="size-3.5" />
            Send
          </Button>
        </div>
      </div>
    </div>
  );
}

export function JeonGuTeamRoomView(p: {
  readonly projectKey: string;
  readonly displayName: string;
  readonly members: ReadonlyArray<Member>;
  readonly initialEnv?: string | undefined;
  readonly initialRoot?: string | undefined;
}) {
  const [sidebar, { presentationById }] = [useSidebar(), useEnvironments()];
  const keyOf = (m: Member) => `${m.environmentId}\0${normPath(m.workspaceRoot)}`;
  const pinnedKey =
    p.initialEnv && p.initialRoot ? `${p.initialEnv}\0${normPath(p.initialRoot)}` : null;
  const [picked, setPicked] = useState<{ base: string | null; key: string } | null>(null);
  const activeKey =
    (picked?.base === pinnedKey ? picked.key : null) ??
    pinnedKey ??
    (p.members[0] ? keyOf(p.members[0]) : null);
  const member = p.members.find((m) => keyOf(m) === activeKey) ?? null;
  const labelOf = (m: Member) =>
    `${presentationById.get(m.environmentId)?.entry.target.label ?? m.environmentId} · ${m.workspaceRoot}`;
  const showPicker = p.members.length > 1 || (p.members.length > 0 && !member);
  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden">
      <WorkspacePageHeader electron={isElectron} className="gap-2 border-b">
        {!sidebar.open && !sidebar.isMobile && (
          <Button size="xs" variant="ghost" onClick={() => sidebar.setOpen(true)}>
            <ChevronRightIcon className="size-3.5" />
            Sidebar
          </Button>
        )}
        <HashIcon className="size-4 shrink-0 text-muted-foreground" />
        <h1 className="min-w-0 truncate text-sm font-medium text-foreground">{p.displayName}</h1>
        <Button className="ms-auto shrink-0" size="xs" variant="ghost" render={<Link to="/bots" />}>
          All Bots
        </Button>
        <Button className="shrink-0" size="xs" variant="outline" render={<Link to="/bots/setup" />}>
          Edit
        </Button>
      </WorkspacePageHeader>
      {showPicker && activeKey && (
        <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b bg-muted/15 px-4 py-1.5">
          <Select
            value={activeKey}
            onValueChange={(v) => v !== null && setPicked({ base: pinnedKey, key: v })}
          >
            <SelectTrigger size="sm" className="w-auto min-w-0 max-w-full" aria-label="Checkout">
              <SelectValue>{member ? labelOf(member) : "Disconnected checkout"}</SelectValue>
            </SelectTrigger>
            <SelectPopup alignItemWithTrigger={false}>
              {p.members.map((m) => (
                <SelectItem key={keyOf(m)} value={keyOf(m)}>
                  {labelOf(m)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>
      )}
      {member ? (
        <TeamRoomBody key={`${member.environmentId}:${member.id}`} member={member} />
      ) : (
        <p className="p-4 text-xs text-muted-foreground">
          The selected workspace checkout is not currently active.
        </p>
      )}
    </SidebarInset>
  );
}
