import { TurnItemId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { describe, expect, it } from "vite-plus/test";

import { EMPTY_THREAD_HISTORY_META } from "../state/threadHistoryMerge.ts";
import { workChildren } from "./graph.ts";
import type { WorkNotice } from "./monitor.ts";
import {
  createWorkSession,
  type WorkCommandOutput,
  type WorkFamily,
  type WorkSessionPort,
  type WorkSnapshot,
  type WorkSummaries,
  type WorkThreadView,
} from "./session.ts";
import { threadWorkKey } from "./sources.ts";
import {
  at,
  childShell,
  commandItem,
  editItem,
  environmentId,
  largeRunShells,
  leadId,
  leadKey,
  minute,
  projection,
  question,
  requestItem,
  sources,
  startMs,
} from "./workTestFixtures.ts";

const view = (
  thread: OrchestrationV2ThreadProjection,
  overrides: Partial<WorkThreadView> = {},
): WorkThreadView => ({
  structure: thread,
  projection: thread,
  status: "live",
  failed: false,
  sequence: 1,
  history: EMPTY_THREAD_HISTORY_META,
  ...overrides,
});
const lead = (...items: ReadonlyArray<OrchestrationV2TurnItem>) =>
  projection({ items: [requestItem("lead-run"), ...items] });
const childDetail = (id: ThreadId) => ({
  ...lead(editItem("lead-run", "edit", 1)),
  thread: { ...projection().thread, id, title: id, lineage: childShell(id, leadId).lineage },
});

/** The app's streams, held by hand: what is watched, what was read, and one manual clock. */
function setup(shells: WorkSummaries["descendants"] = []) {
  let nowMs = startMs + 10 * minute;
  let visible = true;
  let connected = true;
  const open: string[] = [];
  const opened: string[] = [];
  const listeners = new Map<string, () => void>();
  const timers = new Map<number, { readonly dueMs: number; readonly run: () => void }>();
  let timerId = 0;
  const threads = new Map<ThreadId, WorkThreadView>([
    [leadId, view(lead(editItem("lead-run", "edit", 9)))],
  ]);
  let summaries: WorkSummaries = {
    leadShell: sources().leadShell,
    descendants: shells,
    sequence: 1,
    live: true,
    isHidden: () => false,
  };
  let family: WorkFamily = { read: "settled", threads: shells };
  let output: WorkCommandOutput = { following: false, text: "" };
  const announced: WorkNotice[] = [];
  const watch = (name: string, onChange: () => void) => {
    open.push(name);
    opened.push(name);
    listeners.set(name, onChange);
    return () => {
      open.splice(open.indexOf(name), 1);
      listeners.delete(name);
    };
  };
  const port: WorkSessionPort = {
    environmentId,
    threadId: leadId,
    watchConnection: (onChange) => watch("connection", onChange),
    isConnected: () => connected,
    watchVisibility: (onChange) => watch("visibility", onChange),
    isVisible: () => visible,
    watchThread: (threadId, onChange) => watch(`thread:${threadId}`, onChange),
    readThread: (threadId) =>
      threads.get(threadId) ??
      view(projection(), { structure: null, projection: null, status: "empty" }),
    watchSummaries: (onChange) => watch("summaries", onChange),
    readSummaries: () => summaries,
    openFamily: (onChange) => watch("family", onChange),
    readFamily: () => family,
    watchCommandOutput: (_threadId, itemId, onChange) => watch(`output:${itemId}`, onChange),
    readCommandOutput: () => output,
    hostNowMs: () => nowMs,
    monotonicMs: () => nowMs,
    wait: (ms, run) => {
      timerId += 1;
      const id = timerId;
      timers.set(id, { dueMs: nowMs + ms, run });
      return () => timers.delete(id);
    },
    announce: (notices) => announced.push(...notices),
  };
  const session = createWorkSession(port);
  const shown = () => session.getSnapshot() as WorkSnapshot;
  const change = (name: string) => listeners.get(name)?.();
  return {
    session,
    shown,
    open,
    opened,
    timers,
    announced: () => announced.map((notice) => notice.kind),
    start: () => session.subscribe(() => {}),
    /** Runs every timer that comes due while `ms` pass. */
    pass: (ms: number) => {
      const endMs = nowMs + ms;
      for (;;) {
        const next = [...timers].sort((a, b) => a[1].dueMs - b[1].dueMs)[0];
        if (next === undefined || next[1].dueMs > endMs) break;
        nowMs = Math.max(nowMs, next[1].dueMs);
        timers.delete(next[0]);
        next[1].run();
      }
      nowMs = endMs;
    },
    /** The machine sleeps: time passes with no timer running, and then the late ones fire. */
    sleep: (ms: number) => {
      nowMs += ms;
      const [first] = timers;
      if (first === undefined) return;
      timers.delete(first[0]);
      first[1].run();
    },
    setThread: (threadId: ThreadId, next: WorkThreadView) => {
      threads.set(threadId, next);
      change(`thread:${threadId}`);
    },
    setSummaries: (next: Partial<WorkSummaries>) => {
      summaries = { ...summaries, ...next };
      change("summaries");
    },
    setFamily: (next: WorkFamily) => {
      family = next;
      change("family");
    },
    setOutput: (next: WorkCommandOutput) => {
      output = next;
      change("output:command");
    },
    setConnected: (next: boolean) => {
      connected = next;
      change("connection");
    },
    setVisible: (next: boolean) => {
      visible = next;
      change("visibility");
    },
  };
}

describe("createWorkSession", () => {
  it("does nothing before it opens or after it closes", () => {
    const app = setup(largeRunShells());
    app.pass(60 * minute);
    app.session.focus(threadWorkKey("web-sync"));
    expect([app.opened, app.timers.size, app.session.getSnapshot()]).toEqual([[], 0, null]);

    const close = app.start();
    expect(app.open.length).toBeGreaterThan(0);
    expect(app.timers.size).toBe(1);
    app.setThread(leadId, view(lead(editItem("lead-run", "edit", 10)), { sequence: 2 }));
    close();
    expect([app.open, app.timers.size, app.session.getSnapshot()]).toEqual([[], 0, null]);
    const { length } = app.opened;
    app.pass(60 * minute);
    app.setSummaries({ sequence: 9 });
    expect([app.opened.length, app.timers.size]).toEqual([length, 0]);
  });

  it("watches only what is open among 121 agents, with one family read", () => {
    const app = setup(largeRunShells());
    app.start();
    const always = ["connection", "visibility", "summaries", "family"];
    expect(app.open.toSorted()).toEqual([...always, `thread:${leadId}`].toSorted());
    expect(app.shown().coverage).toMatchObject({ known: 121, watched: 1, snapshots: 120 });

    app.session.focus(threadWorkKey("web-sync-10"));
    expect(app.open.filter((name) => name.startsWith("thread:")).toSorted()).toEqual(
      [`thread:${leadId}`, "thread:web-sync", "thread:web-sync-10"].toSorted(),
    );
    app.session.focus(threadWorkKey("android"));
    expect(app.open.filter((name) => name.startsWith("thread:")).toSorted()).toEqual(
      [`thread:${leadId}`, "thread:android"].toSorted(),
    );
    app.pass(60 * minute);
    app.setSummaries({ sequence: 2 });
    app.pass(minute);
    expect(app.opened.filter((name) => name === "family")).toHaveLength(1);
  });

  it("shows 40 quiet minutes at once on open, then progress, and announces each once", () => {
    const app = setup();
    app.pass(39 * minute);
    app.start();
    expect(app.shown().readings.get(leadKey)).toEqual({
      kind: "quiet",
      sinceMs: startMs + 9 * minute,
    });
    expect(app.announced()).toEqual(["quiet"]);
    app.pass(5 * minute);
    app.setThread(leadId, view(lead(editItem("lead-run", "edit", 54)), { sequence: 2 }));
    app.pass(100);
    expect(app.shown().notices).toEqual([]);
    app.pass(15 * minute - 101);
    expect(app.announced()).toEqual(["quiet"]);
    app.pass(1);
    expect(app.announced()).toEqual(["quiet", "quiet"]);
  });

  it("freezes on a failed subscription, a disconnect and a sleep, and recovers without a repeat", () => {
    const app = setup();
    app.pass(39 * minute);
    app.start();
    const thread = lead(editItem("lead-run", "edit", 9));
    const kind = () => app.shown().readings.get(leadKey)!.kind;

    // The socket is healthy; only this thread's stream failed.
    app.setThread(leadId, view(thread, { failed: true }));
    app.pass(100);
    expect([kind(), app.shown().connected]).toEqual(["uncertain", true]);
    app.setThread(leadId, view(thread));
    app.pass(100);
    expect(kind()).toBe("quiet");

    app.setConnected(false);
    app.pass(100);
    expect([kind(), app.shown().connected]).toEqual(["uncertain", false]);
    app.setConnected(true);
    app.pass(100);
    expect(kind()).toBe("quiet");

    app.sleep(30 * minute);
    expect(kind()).toBe("uncertain");
    app.pass(15_000);
    expect(kind()).toBe("quiet");
    expect(app.announced()).toEqual(["quiet", "uncertain", "uncertain", "uncertain"]);
  });

  it("prefers the family read's newer row and never reads an unopened child as quiet", () => {
    const stale = childShell("child", leadId, {
      status: "running",
      latestRunCompletedAt: null,
      updatedAt: at(1),
    });
    const app = setup([stale]);
    app.setFamily({ read: "pending", threads: [] });
    app.pass(60 * minute);
    app.start();
    const reading = () => app.shown().readings.get(threadWorkKey("child"));
    expect(reading()).toEqual({ kind: "unknown" });
    expect(app.shown().graph.partial).toBe(true);

    app.setFamily({ read: "settled", threads: [{ ...stale, updatedAt: at(50) }] });
    app.pass(100);
    expect(reading()).toEqual({ kind: "snapshot", updatedAtMs: startMs + 50 * minute });
    app.setFamily({ read: "failed", threads: [] });
    app.pass(100);
    expect(reading()).toEqual({ kind: "unknown" });

    // Opening it is what makes it watched, and only once its own detail has synchronized.
    app.session.focus(threadWorkKey("child"));
    expect(reading()).toEqual({ kind: "unknown" });
    app.setThread(stale.id, view(childDetail(stale.id)));
    app.pass(100);
    expect(reading()).toMatchObject({ kind: "quiet" });
  });

  it("follows a command's output only while the user has it open", () => {
    const app = setup();
    app.setThread(leadId, view(lead(commandItem("lead-run", "command", 9))));
    app.pass(39 * minute);
    app.start();
    const reading = () => app.shown().readings.get(leadKey);
    expect(reading()).toMatchObject({ kind: "command", long: true });
    expect(app.open).toContain(`output:${TurnItemId.make("command")}`);

    app.setOutput({ following: true, text: "replayed" });
    app.pass(100);
    expect(reading()).toMatchObject({ kind: "output" });
    app.pass(10 * minute);
    app.setOutput({ following: true, text: "replayed\nnew" });
    app.pass(14 * minute);
    expect(reading()).toMatchObject({ kind: "output" });
    app.pass(minute);
    expect(reading()).toMatchObject({ kind: "output_quiet" });
    // Reconnecting starts coverage over: the disconnected time was not observed silence.
    app.setConnected(false);
    app.pass(100);
    app.setConnected(true);
    app.pass(100);
    expect(reading()).toMatchObject({ kind: "output" });
    app.pass(15 * minute - 1);
    expect(reading()).toMatchObject({ kind: "output" });
    app.pass(100);
    expect(reading()).toMatchObject({ kind: "output_quiet" });
    app.setOutput({ following: false, text: "" });
    app.pass(100);
    expect(reading()).toMatchObject({ kind: "command", long: true });
  });

  it("takes the state from the newer summary while an opened agent's own stream is behind", () => {
    const asking = childShell("child", leadId, {
      status: "running",
      latestRunCompletedAt: null,
      pendingRuntimeRequest: question("which-phone"),
    });
    const app = setup([asking]);
    app.start();
    app.session.focus(threadWorkKey("child"));
    const node = () => app.shown().graph.nodes.get(threadWorkKey("child"))!;
    app.setThread(asking.id, view(childDetail(asking.id), { status: "cached" }));
    app.pass(100);
    expect(node()).toMatchObject({ phase: "waiting", questions: [{ key: "which-phone" }] });
    // Its live detail knows the phase, but a loaded window that lacks the question cannot hide it.
    app.setThread(asking.id, view(childDetail(asking.id)));
    app.pass(100);
    expect(node()).toMatchObject({ phase: "running", questions: [{ key: "which-phone" }] });
    app.setSummaries({ descendants: [{ ...asking, pendingRuntimeRequest: null }] });
    app.setFamily({ read: "settled", threads: [{ ...asking, pendingRuntimeRequest: null }] });
    app.pass(100);
    expect(node().questions).toEqual([]);
  });

  it("stops every shown age while disconnected", () => {
    const app = setup();
    app.start();
    app.setConnected(false);
    app.pass(100);
    const frozen = app.shown().hostNowMs;
    app.pass(30 * minute);
    expect(app.shown().hostNowMs).toBe(frozen);
    app.setConnected(true);
    app.pass(100);
    expect(app.shown().hostNowMs - frozen).toBeGreaterThanOrEqual(30 * minute);
  });

  it("keeps the selection through updates, and falls back when it is gone or hidden", () => {
    const shells = [childShell("a", leadId), childShell("b", leadId)];
    const app = setup(shells);
    app.start();
    app.session.focus(threadWorkKey("b"));
    app.setSummaries({ descendants: [childShell("new", leadId, { createdAt: at(0) }), ...shells] });
    app.pass(100);
    expect(app.shown().focusKey).toBe(threadWorkKey("b"));
    expect(workChildren(app.shown().graph, leadKey)).toHaveLength(3);

    app.setSummaries({ isHidden: (id) => id === "b" });
    app.pass(100);
    expect(app.shown().focusKey).toBe(leadKey);
    expect(app.shown().graph.nodes.has(threadWorkKey("b"))).toBe(false);
    expect(app.shown().records.some((record) => record.nodeKey === threadWorkKey("b"))).toBe(false);
    expect(app.open).not.toContain("thread:b");
  });

  it("says when the screen is behind, clears once it catches up, and stays quiet between", () => {
    const app = setup();
    app.start();
    app.session.reflected(app.shown());
    app.setThread(leadId, view(lead(editItem("lead-run", "edit", 10)), { sequence: 2 }));
    app.pass(100);
    const fresh = app.shown();
    app.session.reflected(fresh);
    app.pass(5_000);
    // On time: the deadline passes without computing or showing anything again.
    expect(app.shown()).toBe(fresh);
    expect(fresh.responsiveness.delayed).toBe(false);

    app.setThread(leadId, view(lead(editItem("lead-run", "edit", 10.1)), { sequence: 3 }));
    app.pass(2_001);
    expect(app.shown().responsiveness).toMatchObject({ delayed: true, measured: 2, onTime: 1 });
    app.session.reflected(app.shown());
    app.pass(100);
    expect(app.shown().responsiveness).toMatchObject({ delayed: false, measured: 2, onTime: 1 });
  });

  it("runs no timer while the window is hidden and catches up when it is shown", () => {
    const app = setup();
    app.start();
    app.setVisible(false);
    expect(app.timers.size).toBe(0);
    app.setThread(leadId, view(lead(editItem("lead-run", "edit", 12)), { sequence: 2 }));
    app.pass(20 * minute);
    expect(app.announced()).toEqual([]);
    app.setVisible(true);
    expect(app.announced()).toEqual(["quiet"]);
    expect(app.shown().responsiveness).toMatchObject({ measured: 0, interrupted: 0 });
  });
});
