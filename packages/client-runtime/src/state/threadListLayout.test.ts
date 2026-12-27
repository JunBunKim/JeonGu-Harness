import {
  EnvironmentId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import { mSource, type M } from "gt-i18n";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { editedThreadGroup, groupDraft, threadGroupEdits } from "../threadGroupEditor.ts";
import { previewThreads } from "../threadRowPreviewThreads.ts";
import { threadGroupEditTargets } from "./threadGroups.ts";
import { createInboxReturnTracker } from "./threadInbox.ts";
import { pinOrderKeyBetween, sortActiveThreadsByOrderKey } from "./threadSort.ts";
// Import through the same entry as the apps so threadList.ts initializes before threadListLayout.ts.
import {
  buildThreadListItems,
  buildThreadListRowItems,
  changeThreadSwipe,
  DEFAULT_THREAD_SWIPES,
  getThreadListOrderedSection,
  partitionThreadList,
  resolveThreadGroupHeadingAction,
  resolveThreadSwipeButtons,
  sortActiveThreadsByActivity,
  threadGroupHeadingsEqual,
  threadListRowsAreEqual,
  threadTitleActions,
  type ThreadListActivityControls,
  type ThreadListItem,
  withThreadListActivityControls,
} from "./threadList.ts";

const NOW = "2026-06-02T00:00:00.000Z";
const [pinned, active, working, settledOpen, settledOther] = previewThreads({
  environmentId: EnvironmentId.make("environment-1"),
  providerInstanceId: ProviderInstanceId.make("codex"),
  now: Date.parse(NOW),
  random: null,
}).map((sample) => ({ ...sample.thread, pinnedAt: null, settledOverride: null }));

it("offers the matching pin action in the title menu only for eligible threads", () => {
  const thread = active!;
  expect(threadTitleActions(thread, NOW)?.pin).toBe("pinThread");
  expect(threadTitleActions({ ...thread, pinnedAt: NOW }, NOW)?.pin).toBe("unpinThread");
  expect(threadTitleActions({ ...thread, archivedAt: NOW }, NOW)).toBeNull();
});

it("keeps flat project-folder rows in send order when threads share a hidden group", () => {
  const group = { id: "group-a", name: "Alpha" };
  const at = (minute: number) => `2026-06-01T00:0${minute}:00.000Z`;
  const thread = (id: string, sentAt: string, inGroup: boolean) => ({
    ...active!,
    id: ThreadId.make(id),
    createdAt: at(0),
    latestUserAuthoredMessageAt: sentAt,
    group: inGroup ? group : null,
  });
  const { activeThreads } = partitionThreadList({
    threads: [
      thread("older-grouped", at(1), true),
      thread("latest", at(3), false),
      thread("middle-grouped", at(2), true),
    ],
    now: NOW,
    sortActiveBySend: true,
    isWorking: () => false,
  });
  expect(activeThreads.map((row) => row.id)).toEqual(["latest", "middle-grouped", "older-grouped"]);
});

describe("project folders ranked by activity", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("previews the newest event first, at the time it happened", () => {
    const at = (minute: number) => `2026-06-01T00:${String(minute).padStart(2, "0")}:00.000Z`;
    vi.useFakeTimers({ now: Date.parse(at(8)) });
    const quiet = (sentMinute: number) => ({
      ...active!,
      id: ThreadId.make(`sent-${sentMinute}`),
      createdAt: at(0),
      latestUserAuthoredMessageAt: at(sentMinute),
      latestRun: null,
      runtime: null,
      hasPendingApprovals: false,
      hasPendingUserInput: false,
      pendingUserInputAt: null,
      source: { ...active!.source, pendingRuntimeRequest: null },
    });
    const running = (sentMinute: number) => ({
      ...quiet(sentMinute),
      runtime: { ...working!.runtime!, status: "running" as const },
    });
    const tracker = createInboxReturnTracker();
    let rows: ThreadListItem["thread"][] = [running(1), running(2), quiet(3), running(4)];
    rows.push(quiet(5), quiet(6), quiet(7));
    const update = (minute: number, thread: ThreadListItem["thread"]) => {
      vi.setSystemTime(Date.parse(at(minute)));
      rows = rows.map((row) => (row.id === thread.id ? thread : row));
    };
    const preview = () =>
      buildThreadListItems({
        threads: rows,
        environmentId: null,
        searchQuery: "",
        now: NOW,
        workingShelfEnabled: true,
        projectFolders: {
          groups: [{ key: "project", memberProjectRefs: [active!] }],
          collapsedKeys: new Set(),
          showAllKeys: new Set(),
        },
        activityAt: tracker.observe(rows).activityAt,
      }).items.map((item) => Number(item.thread.id.slice("sent-".length)));
    expect(preview()).toEqual([7, 6, 5, 4, 3, 2]);

    // The oldest send, behind Show more, finishes.
    const finished = {
      ...quiet(1),
      latestRun: {
        runId: RunId.make("run"),
        status: "completed" as const,
        requestedAt: at(1),
        startedAt: at(1),
        completedAt: at(10),
        assistantMessageId: null,
      },
      source: { ...quiet(1).source, latestRunCompletedAt: DateTime.makeUnsafe(at(10)) },
    };
    update(10, finished);
    expect(preview()).toEqual([1, 7, 6, 5, 4, 3]);

    // An approval asked before that finish reaches this client long after it.
    update(30, {
      ...running(2),
      hasPendingApprovals: true,
      source: {
        ...quiet(2).source,
        pendingRuntimeRequest: {
          id: RuntimeRequestId.make("approval"),
          kind: "command",
          createdAt: DateTime.makeUnsafe(at(9)),
        },
      },
    });
    expect(preview()).toEqual([1, 2, 7, 6, 5, 4]);
    // Answering it does not send the thread back to its last message.
    update(31, running(2));
    expect(preview()).toEqual([1, 2, 7, 6, 5, 4]);

    update(32, { ...quiet(3), title: "Renamed", updatedAt: at(32) });
    expect(preview()).toEqual([1, 2, 7, 6, 5, 4]);

    // Work that ends without a run or request has only the time this client saw it stop.
    update(33, quiet(4));
    preview();
    vi.advanceTimersByTime(2_000);
    expect(preview()).toEqual([4, 1, 2, 7, 6, 5]);
  });
});

describe("Inbox and Working controls", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const at = (minute: number) => `2026-06-01T00:${String(minute).padStart(2, "0")}:00.000Z`;
  const idle = (id: string, sentMinute: number, extra: Partial<ThreadListItem["thread"]> = {}) => ({
    ...active!,
    id: ThreadId.make(id),
    title: id,
    createdAt: at(0),
    latestUserAuthoredMessageAt: at(sentMinute),
    latestRun: null,
    runtime: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingUserInputAt: null,
    source: { ...active!.source, pendingRuntimeRequest: null },
    ...extra,
  });
  const running = (id: string, sentMinute: number, extra: Partial<ThreadListItem["thread"]> = {}) =>
    idle(id, sentMinute, { runtime: { ...working!.runtime!, status: "running" }, ...extra });
  const layoutOf = (
    threads: ReadonlyArray<ThreadListItem["thread"]>,
    tracker: ReturnType<typeof createInboxReturnTracker>,
    extra: Partial<Omit<Parameters<typeof buildThreadListItems>[0], "activityControls">> & {
      activityControls?: Omit<ThreadListActivityControls, "inbox">;
    } = {},
  ) =>
    buildThreadListItems({
      threads,
      environmentId: null,
      searchQuery: "",
      now: NOW,
      workingShelfEnabled: true,
      ...extra,
      activityControls: { inbox: tracker.observe(threads), ...extra.activityControls },
    });
  const rowsOf = (layout: ReturnType<typeof layoutOf>) =>
    buildThreadListRowItems({ ...layout, pendingTasks: [] })
      .map((row) =>
        row.type === "list-thread"
          ? row.item.thread.id
          : row.type === "list-group"
            ? `[${row.heading.group.name}]`
            : row.type === "list-project-folder"
              ? `(${row.folderKey}+${row.hiddenCount})`
              : row.type,
      )
      .join(" ");
  const keyOf = (id: string) => `${active!.environmentId}:${id}`;
  const other = ProjectId.make("other-project");
  const projectFolders = {
    groups: [
      { key: "main", memberProjectRefs: [active!] },
      { key: "other", memberProjectRefs: [{ ...active!, projectId: other }] },
      { key: "unused", memberProjectRefs: [] },
    ],
    collapsedKeys: new Set<string>(),
    showAllKeys: new Set<string>(),
  };

  it("lists loose and grouped threads by activity and hides only what a closed control covers", () => {
    vi.useFakeTimers({ now: Date.parse(at(9)) });
    const tracker = createInboxReturnTracker();
    const mixed = { id: "mixed", name: "Mixed" };
    const top = { id: "top", name: "Top" };
    let threads: ThreadListItem["thread"][] = [
      idle("pin", 1, { pinnedAt: at(1), group: top }),
      running("pin-mate", 8, { group: top }),
      running("group-run", 4, { group: mixed }),
      idle("group-asks", 7, {
        group: mixed,
        hasPendingUserInput: true,
        pendingUserInputAt: at(7),
      }),
      running("run", 6),
      idle("done", 5),
      idle("old", 3),
      idle("settled", 8, { settledOverride: "settled", settledAt: at(8) }),
    ];
    const show = (extra?: Parameters<typeof layoutOf>[2]) => layoutOf(threads, tracker, extra);
    const around = (rows: string) => `[Top] pin pin-mate ${rows}list-settled-shelf settled`;
    const counts = { inboxCount: 3, workingCount: 2, inboxNeedsAttention: true, startIndex: 2 };

    const open = show();
    expect(open.activityControls).toMatchObject(counts);
    expect(rowsOf(open)).toBe(around("[Mixed] group-asks group-run run done old "));

    // The group drops to its newest member still listed, also when the open thread is newer.
    const inboxClosed = { activityControls: { inboxExpanded: false } };
    expect(rowsOf(show(inboxClosed))).toBe(around("run [Mixed] group-run "));
    expect(rowsOf(show({ ...inboxClosed, selectedThreadKey: keyOf("group-asks") }))).toBe(
      around("run [Mixed] group-run group-asks "),
    );
    expect(rowsOf(show({ activityControls: { workingExpanded: false } }))).toBe(
      around("[Mixed] group-asks done old "),
    );

    const bothClosed = { activityControls: { inboxExpanded: false, workingExpanded: false } };
    const closed = show(bothClosed);
    expect(closed.activityControls).toMatchObject(counts);
    expect(rowsOf(closed)).toBe(around(""));
    expect(
      rowsOf(show({ ...bothClosed, searchQuery: "group-" }))
        .split(" ")
        .sort(),
    ).toEqual(["group-asks", "group-run"]);

    // A grouped thread that stops still counts as working through the grace.
    const update = (minute: number, thread: ThreadListItem["thread"]) => {
      vi.setSystemTime(Date.parse(at(minute)));
      threads = threads.map((row) => (row.id === thread.id ? thread : row));
    };
    const looseRows = () => rowsOf(show()).match(/(?<= )(run|done)(?= )/g);
    update(20, idle("group-run", 4, { group: mixed }));
    expect(rowsOf(show(inboxClosed))).toContain("group-run");
    update(20, idle("run", 6));
    show();
    vi.advanceTimersByTime(2_000);
    expect(rowsOf(show(inboxClosed))).toBe(around(""));
    expect(looseRows()).toEqual(["run", "done"]);

    // The exposed keys place a move. Its server's clock runs behind the finish this client saw.
    const { orderKeys } = show().activityControls!;
    const keyFor = (id: string) => orderKeys!.get(threads.find((row) => row.id === id)!)!;
    const moved = {
      activeOrderKey: pinOrderKeyBetween(keyFor("done"), keyFor("old")),
      activeOrderAt: at(19),
    };
    update(21, idle("run", 6, moved));
    expect(looseRows()).toEqual(["done", "run"]);
    update(22, idle("run", 6, { ...moved, title: "Renamed", updatedAt: at(22) }));
    expect(looseRows()).toEqual(["done", "run"]);
    // A synced move must not backdate the live finish in project folders.
    update(22, idle("old", 20));
    expect.soft(rowsOf(show({ projectFolders }))).toContain(" run old ");
    // This request arrived after the move, but was asked before it.
    update(22, running("run", 6, moved));
    show();
    update(22, idle("run", 6, { ...moved, hasPendingUserInput: true, pendingUserInputAt: at(18) }));
    expect(looseRows()).toEqual(["done", "run"]);
    update(23, idle("run", 23, moved));
    expect(looseRows()).toEqual(["run", "done"]);
  });

  it("filters project folders before the preview and keeps the heading of an emptied one", () => {
    const threads = [
      running("run", 1),
      ...[2, 3, 4, 5, 6, 7, 8].map((minute) => idle(`idle-${minute}`, minute)),
      idle("other", 9, { projectId: other }),
    ];
    const tracker = createInboxReturnTracker();
    const show = (activityControls: Omit<ThreadListActivityControls, "inbox">) =>
      rowsOf(layoutOf(threads, tracker, { projectFolders, activityControls }));
    expect(show({ workingExpanded: false })).toBe(
      "(main+1) idle-8 idle-7 idle-6 idle-5 idle-4 idle-3 list-project-folder-more (other+0) other",
    );
    expect(show({ inboxExpanded: false })).toBe("(main+0) run (other+0)");
  });

  it("places the controls below pending tasks and folded pinned groups, also at zero", () => {
    const mixed = { id: "mixed", name: "Mixed" };
    const top = { id: "top", name: "Top" };
    const threads = [
      idle("pin", 1, { pinnedAt: at(1), group: top }),
      idle("pin-loose", 1, { pinnedAt: at(2) }),
      idle("older", 2, { group: mixed }),
      running("newest", 9, { group: mixed }),
      idle("loose", 5),
    ];
    const tracker = createInboxReturnTracker();
    const show = (
      listed: typeof threads,
      extra: Parameters<typeof layoutOf>[2] = {},
      pendingTasks = [{ key: "draft" }],
    ) => {
      const layout = layoutOf(listed, tracker, extra);
      const rows = buildThreadListRowItems({ ...layout, pendingTasks });
      return withThreadListActivityControls(rows, layout.activityControls);
    };
    const keysOf = (rows: ReturnType<typeof show>) => rows.map((row) => row.key.split(":").at(-1));
    const folded = new Set(["top", "mixed"]);

    const rows = show(threads, { toggledGroupKeys: folded });
    const index = rows.findIndex((row) => row.type === "list-activity-controls");
    expect(keysOf(rows.slice(0, index))).toEqual(["list-draft", "pin-loose", "top"]);
    expect(keysOf(rows.slice(index + 1))).toEqual(["mixed", "loose"]);

    const inFolders = show(threads, { projectFolders });
    expect(keysOf(inFolders).slice(3, 6)).toEqual(["pin", "list-activity-controls", "main"]);
    // The row above the controls draws no divider, though threads follow them.
    expect(show([idle("loose", 5)])[0]).toMatchObject({ showTrailingDivider: false });
    expect(show([], {}, [])).toMatchObject([{ inboxCount: 0, workingCount: 0 }]);
    expect(keysOf(show(threads, { searchQuery: "loose" }))).not.toContain("list-activity-controls");

    // The arrange sheet lists the same order while the list folds Inbox.
    tracker.observe(threads);
    const active = threads.filter((thread) => thread.pinnedAt == null);
    expect(sortActiveThreadsByActivity(active, tracker.orderKey).map((row) => row.id)).toEqual([
      "newest",
      "older",
      "loose",
    ]);
  });
});

it("swaps Snooze into full swipe without promoting the second button when snooze is gated", () => {
  const swipes = changeThreadSwipe(DEFAULT_THREAD_SWIPES, "full", "snooze");
  expect(swipes).toEqual({ full: "snooze", secondary: "settle" });
  const defaults = { primary: "settle", secondary: "snooze" } as const;
  expect(resolveThreadSwipeButtons(defaults, swipes, active!, true, true)).toEqual({
    primary: "snooze",
    secondary: "settle",
  });
  const copy = changeThreadSwipe(swipes, "secondary", "copy-thread");
  const gated = { primary: "settle", secondary: null } as const;
  expect(resolveThreadSwipeButtons(gated, copy, active!, true, true)).toEqual({
    primary: null,
    secondary: "copy-thread",
  });
  expect(resolveThreadSwipeButtons(gated, copy, active!, false, true)).toEqual({
    primary: null,
    secondary: null,
  });
  const wake = { primary: "unsnooze", secondary: null } as const;
  expect(resolveThreadSwipeButtons(wake, swipes, active!, true, true)).toEqual(wake);
});

describe("buildThreadListItems", () => {
  it("starts each shelf where its rows begin and keeps the open thread under a collapsed one", () => {
    const threads = [
      { ...settledOther!, settledOverride: "settled" as const },
      working!,
      active!,
      { ...settledOpen!, settledOverride: "settled" as const },
      { ...pinned!, pinnedAt: "2026-06-01T00:00:00.000Z" },
    ];
    const layout = buildThreadListItems({
      threads,
      environmentId: null,
      searchQuery: "",
      now: NOW,
      workingShelfEnabled: true,
      isWorking: (thread) => thread.id === working!.id,
      workingShelfExpanded: true,
      settledShelfExpanded: false,
      selectedThreadKey: `${settledOpen!.environmentId}:${settledOpen!.id}`,
    });

    expect(layout.items.map((item) => [item.thread.id, item.variant, item.pinned])).toEqual([
      [pinned!.id, "card", true],
      [active!.id, "card", false],
      [working!.id, "card", false],
      [settledOpen!.id, "slim", false],
    ]);
    expect(layout).toMatchObject({
      workingCount: 1,
      workingShelfHeaderIndex: 2,
      snoozedShelfHeaderIndex: null,
      settledCount: 2,
      settledShelfHeaderIndex: 3,
    });

    const rows = buildThreadListRowItems({
      ...layout,
      pendingTasks: [],
      workingShelfExpanded: true,
      settledShelfExpanded: false,
    });
    expect(rows.map((row) => (row.type === "list-thread" ? row.item.thread.id : row.type))).toEqual(
      [
        pinned!.id,
        active!.id,
        "list-working-shelf",
        working!.id,
        "list-settled-shelf",
        settledOpen!.id,
      ],
    );
  });

  it("lays out collapsible group headings and shares snooze wake labels", () => {
    const groupA = { id: "group-a", name: "Alpha" };
    const icon = { kind: "lucide", name: "bug", color: "red" } as const;
    const groupB = { id: "group-b", name: "Beta" };
    const wakeAt = "2026-06-03T09:00:00.000Z";
    const threads = [
      {
        ...settledOther!,
        id: ThreadId.make("archived"),
        archivedAt: NOW,
        group: { ...groupA, icon: { ...icon, name: "star" } },
      },
      {
        ...settledOther!,
        id: ThreadId.make("hidden"),
        environmentId: EnvironmentId.make("hidden"),
        group: { ...groupA, icon },
      },
      { ...active!, group: groupA, pullRequests: working!.pullRequests },
      {
        ...working!,
        group: groupA,
        pullRequests: [...working!.pullRequests, ...pinned!.pullRequests],
      },
      { ...pinned!, pinnedAt: null, group: null },
      {
        ...settledOther!,
        id: settledOpen!.id,
        snoozedUntil: wakeAt,
        group: groupB,
      },
      {
        ...settledOther!,
        snoozedUntil: wakeAt,
        group: groupB,
      },
    ];
    const selectedKey = `${settledOpen!.environmentId}:${settledOpen!.id}`;
    const layout = buildThreadListItems({
      threads,
      environmentId: active!.environmentId,
      searchQuery: "",
      now: NOW,
      snoozedShelfExpanded: true,
      selectedThreadKey: selectedKey,
      toggledGroupKeys: new Set([groupA.id]),
    });

    const rows = buildThreadListRowItems({
      ...layout,
      pendingTasks: [],
      snoozedShelfExpanded: true,
      snoozeLabelNow: NOW,
    });

    const heading = layout.groupHeadings![0]!.heading;

    expect(heading.group.icon).toEqual(icon);
    expect(threadGroupEditTargets(threads, groupA.id).map((thread) => thread.id)).toEqual([
      "hidden",
      active!.id,
      working!.id,
    ]);
    const draft = groupDraft(groupA, threads);
    expect(editedThreadGroup({ ...draft, name: "Renamed" })?.icon).toEqual(icon);
    expect(editedThreadGroup({ ...draft, iconName: undefined })).toEqual(groupA);
    const live = { ...groupA, name: "Remote", icon: { ...icon, name: "star" } };
    const members = [{ ...active!, group: live }];
    expect(threadGroupEdits({ ...draft, name: "Local" }, members)[0]?.group).toEqual({
      ...live,
      name: "Local",
    });
    expect(threadGroupEdits({ ...draft, iconName: undefined }, members)[0]?.group).toEqual({
      id: groupA.id,
      name: live.name,
    });
    expect(threadGroupHeadingsEqual(heading, { ...heading, group: groupA })).toBe(false);
    expect(rows[0]).toMatchObject({ heading: { pullRequestCount: 2 } });
    // Active groupA is toggled collapsed (no selected thread -> 0 rows under its heading).
    // Snoozed groupB starts collapsed, keeping only the selected thread with groupEnd/groupActive.
    expect(
      rows.map((row) =>
        row.type === "list-group"
          ? `group:${row.heading.section}:${row.heading.group.id}:${row.heading.collapsed}:${row.sharedWakeLabelText !== undefined}`
          : row.type === "list-thread"
            ? `${row.item.thread.id}:end=${row.item.groupEnd === true}:active=${row.item.groupActive === true}:wake=${row.snoozeWakeLabelText !== undefined}:div=${row.showTrailingDivider}`
            : row.type,
      ),
    ).toEqual([
      "group:active:group-a:true:false",
      `${pinned!.id}:end=false:active=false:wake=false:div=false`,
      "list-snoozed-shelf",
      "group:snoozed:group-b:true:true",
      `${settledOpen!.id}:end=true:active=true:wake=false:div=false`,
    ]);
  });

  it("sorts pinned and active threads once per shell update for move order and layout", () => {
    const at = (minute: number) => `2026-06-01T${String(minute).padStart(2, "0")}:00:00.000Z`;
    // Only the section sorts read order keys here, so key reads count sort passes.
    const keyReads = { pinned: 0, active: 0 };
    const threads = Array.from({ length: 12 }, (_, index) =>
      Object.defineProperties(
        {
          ...active!,
          id: ThreadId.make(`thread-${index}`),
          createdAt: at(index),
          updatedAt: at(index),
          pinnedAt: index < 4 ? at(index) : null,
          settledOverride: index >= 9 ? ("settled" as const) : null,
        },
        {
          pinOrderKey: { get: () => (keyReads.pinned++, null) },
          activeOrderKey: { get: () => (keyReads.active++, null) },
        },
      ),
    );
    const shellUpdate = (input: typeof threads) => {
      keyReads.pinned = 0;
      keyReads.active = 0;
      const order = [
        ...getThreadListOrderedSection({ threads: input, section: "pinned", now: NOW }),
        ...getThreadListOrderedSection({ threads: input, section: "active", now: NOW }),
      ];
      const layout = buildThreadListItems({
        threads: input,
        environmentId: null,
        searchQuery: "",
        now: NOW,
      });
      return { order, layout, reads: { ...keyReads } };
    };
    shellUpdate(threads);
    const updated = threads.map((thread) =>
      thread.id === "thread-6" ? { ...thread, title: "Renamed" } : thread,
    );
    const { order, layout, reads } = shellUpdate(updated);
    keyReads.active = 0;
    sortActiveThreadsByOrderKey(updated.slice(4, 9), undefined, updated);
    expect(
      [reads.pinned, reads.active],
      "order key reads by pinned and active sorts for one shell update",
    ).toEqual([0, keyReads.active]);
    expect(layout.items.slice(0, order.length).map((item) => item.thread)).toEqual(order);
  });
});

it("runs a group heading's Pin and Snooze on the group's current threads", () => {
  const group = { id: "group-a", name: "Alpha" };
  const pinnedAt = "2026-06-01T00:00:00.000Z";
  const threads = [
    { ...pinned!, pinnedAt, group },
    { ...active!, group },
    // Pinned on a machine the list filters out: it would keep the group in Pinned.
    { ...settledOther!, environmentId: EnvironmentId.make("hidden"), pinnedAt, group },
  ];
  const headingIn = (environmentId: EnvironmentId | null, list = threads) =>
    buildThreadListItems({ threads: list, environmentId, searchQuery: "", now: NOW })
      .groupHeadings![0]!.heading;
  const ids = (plan: ReturnType<typeof resolveThreadGroupHeadingAction>) =>
    "threads" in plan ? [plan.kind, plan.threads.map((thread) => thread.id)] : [plan.kind];

  const pinnedHeading = headingIn(active!.environmentId);
  expect(pinnedHeading.section).toBe("pinned");
  expect(
    ids(
      resolveThreadGroupHeadingAction({ heading: pinnedHeading, action: "pin", threads, now: NOW }),
    ),
  ).toEqual(["unpin", [pinned!.id, settledOther!.id]]);

  const unpinned = threads.slice(0, 2).map((thread) => ({ ...thread, pinnedAt: null }));
  const activeHeading = headingIn(null, unpinned);
  expect(
    ids(
      resolveThreadGroupHeadingAction({
        heading: activeHeading,
        action: "pin",
        threads: unpinned,
        now: NOW,
      }),
    ),
  ).toEqual(["pin", activeHeading.threadKeys.map((key) => key.split(":")[1])]);
  // A thread that left the group since the heading rendered is not changed.
  expect(
    ids(
      resolveThreadGroupHeadingAction({
        heading: activeHeading,
        action: "settle",
        threads: [unpinned[0]!, { ...unpinned[1]!, group: null }],
        now: NOW,
      }),
    ),
  ).toEqual(["settle", [unpinned[0]!.id]]);
  expect(
    resolveThreadGroupHeadingAction({
      heading: activeHeading,
      action: "snooze",
      threads: [unpinned[0]!, { ...unpinned[1]!, hasPendingApprovals: true }],
      now: NOW,
    }),
  ).toMatchObject({ kind: "cannot-snooze", thread: { id: active!.id } });
  expect(
    resolveThreadGroupHeadingAction({
      heading: activeHeading,
      action: "snooze",
      threads: [unpinned[0]!, { ...unpinned[1]!, pendingGuestMessageCount: 1 }],
      now: NOW,
    }),
  ).toMatchObject({
    kind: "cannot-snooze",
    reason: "A guest sent this thread a message. Review it before snoozing the thread.",
  });
});

describe("buildThreadListRowItems time labels", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("reads the clock and the shell's status on every build", () => {
    vi.useFakeTimers({ now: Date.parse(NOW) });
    const ago = (clock: string) => `2026-06-01T${clock}:00.000Z`;
    const thread = {
      ...settledOther!,
      latestRun: null,
      runtime: null,
      settledAt: ago("22:30"),
      latestUserMessageAt: null,
      updatedAt: ago("23:55"),
    };
    const row = (
      shell: ThreadListItem["thread"],
      extra: Partial<ThreadListItem> = {},
    ): ThreadListItem => ({
      thread: shell,
      variant: "card",
      snoozed: false,
      pinned: false,
      wokeAt: null,
      isLast: false,
      ...extra,
    });
    const labels = (items: ReadonlyArray<ThreadListItem>, resolve: M = mSource) =>
      buildThreadListRowItems({ items, pendingTasks: [], resolve }).map((entry) =>
        entry.type === "list-thread" ? entry.timeLabel : entry.type,
      );

    expect(
      labels([
        row(thread),
        row(thread, { variant: "slim" }),
        row(thread, { variant: "slim", snoozed: true }),
        row(thread, { wokeAt: ago("23:59") }),
        row({ ...thread, updatedAt: "", createdAt: "bad" }),
      ]),
    ).toEqual(["5m", "1h", "5m", "", ""]);

    vi.setSystemTime(Date.parse(NOW) + 60_000);
    expect(labels([row(thread)])).toEqual(["6m"]);
    expect(labels([row(thread)], ((message) => `x${mSource(message)}`) as M)).toEqual(["x6m"]);
    expect(labels([row({ ...thread, hasPendingApprovals: true })])).toEqual([""]);
  });

  const tickRows = (minute: number, threads: ReadonlyArray<ThreadListItem["thread"]>) => {
    const now = `2026-06-02T00:${String(minute).padStart(2, "0")}:00.000Z`;
    vi.setSystemTime(Date.parse(now));
    const items = threads.map((thread): ThreadListItem => ({
      thread,
      variant: thread.settledAt === null ? "card" : "slim",
      snoozed: thread.snoozedUntil != null,
      pinned: false,
      wokeAt: null,
      isLast: false,
    }));
    return buildThreadListRowItems({
      items,
      pendingTasks: [],
      snoozeLabelNow: now,
    });
  };
  const invalidatedRows = (
    before: ReturnType<typeof tickRows>,
    after: ReturnType<typeof tickRows>,
  ) => after.filter((row, index) => !threadListRowsAreEqual(before[index]!, row)).length;

  it("keeps snoozable rows with unchanged labels equal across minute ticks", () => {
    vi.useFakeTimers({ now: Date.parse(NOW) });
    const hoursAgo = (hours: number) =>
      `2026-06-01T${String(24 - hours).padStart(2, "0")}:00:00.000Z`;
    const quiet = { ...settledOther!, latestRun: null, runtime: null, latestUserMessageAt: null };
    const threads = Array.from({ length: 6 }, (_, index) => ({
      ...quiet,
      id: ThreadId.make(`quiet-${index}`),
      updatedAt: hoursAgo(2 + index),
      settledAt: index % 2 === 0 ? null : hoursAgo(3 + index),
    }));
    let previous = tickRows(0, threads);
    let invalidated = 0;
    for (let minute = 1; minute <= 10; minute += 1) {
      const next = tickRows(minute, threads);
      invalidated += invalidatedRows(previous, next);
      previous = next;
    }
    expect(invalidated, "rows invalidated by minute ticks with unchanged labels").toBe(0);
  });

  it("still invalidates rows whose time or wake label changes on a minute tick", () => {
    vi.useFakeTimers({ now: Date.parse(NOW) });
    const quiet = { ...settledOther!, latestRun: null, runtime: null, latestUserMessageAt: null };
    const threads = [
      {
        ...quiet,
        id: ThreadId.make("recent"),
        settledAt: null,
        updatedAt: "2026-06-01T23:55:00.000Z",
      },
      {
        ...quiet,
        id: ThreadId.make("waking"),
        settledAt: null,
        updatedAt: "2026-06-01T20:00:00.000Z",
        snoozedUntil: "2026-06-02T00:05:00.000Z",
      },
    ];
    const before = tickRows(0, threads);
    const after = tickRows(1, threads);
    expect(
      after.map((row) =>
        row.type === "list-thread" ? [row.timeLabel, row.snoozeWakeLabelText] : [],
      ),
    ).toEqual([
      ["6m", undefined],
      ["", "4m"],
    ]);
    expect(
      before.map((row) => (row.type === "list-thread" ? row.snoozeWakeLabelText : "")),
    ).toEqual([undefined, "5m"]);
    expect(invalidatedRows(before, after)).toBe(2);
  });
});
