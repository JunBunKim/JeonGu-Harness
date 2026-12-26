// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- real Windows processes and job objects; measurements are printed for the Stage 1 record.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodePerfHooks from "node:perf_hooks";
import * as NodeURL from "node:url";

import { it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import * as TestClock from "effect/testing/TestClock";
import * as FfiRs from "ffi-rs";
import { afterAll, beforeAll, describe, expect, onTestFinished, vi } from "vite-plus/test";

import {
  ANTIGRAVITY_JOB_LIMITS,
  JOB_LIMIT_FLAGS,
  JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
  makeWindowsJobManager,
  type WindowsJobManager,
  type WindowsJobNative,
  type WindowsJobSession,
  type WindowsJobStopDetails,
  type WindowsJobWarning,
  windowsJobNative,
  windowsKillJob,
} from "./windowsJob.ts";
import {
  NativeBinding,
  readWindowsProcessParents,
  readWindowsProcessTableNative,
} from "./windowsProcessTable.ts";

const MiB = 1024n * 1024n;
const LIMITS = ANTIGRAVITY_JOB_LIMITS;

// A model of the Win32 calls the job layer makes, so adoption safety can be checked exactly.

interface FakeProcess {
  readonly pid: number;
  readonly parentPid: number;
  readonly created: bigint;
  exited: bigint;
  readonly jobs: Set<FakeJob>;
  /** Started in a job of its own, like a packaged (MSIX) WindowsApps alias. */
  readonly foreign: boolean;
  /** What NtQueryInformationProcess reports, when it differs from the snapshot. */
  identity?: { readonly pid: number; readonly parentPid: number };
  image?: string;
  denyOpen?: boolean;
}

interface FakeJob {
  readonly id: number;
  flags: number;
  processBytes: bigint;
  jobBytes: bigint;
  peakProcessBytes: bigint;
  peakJobBytes: bigint;
  readonly members: Set<FakeProcess>;
  handles: number;
}

type FakeHandle =
  | { readonly kind: "process"; readonly process: FakeProcess }
  | { readonly kind: "job"; readonly job: FakeJob };

class FakeWindows implements WindowsJobNative {
  clock = 1_000n;
  nextPid = 100;
  readonly processes = new Map<number, FakeProcess>();
  readonly jobs: Array<FakeJob> = [];
  readonly handles = new Map<bigint, FakeHandle>();
  nextHandle = 1n;
  readonly calls: Array<string> = [];
  /** Snapshot rows that no longer name a live process (Toolhelp can list a pid that just exited). */
  readonly staleRows = new Map<number, number>();
  failSnapshot = false;
  /** Why the fast process list was unavailable, when the slower snapshot answered instead. */
  listFallback: string | undefined;
  setLimitsError = 0;
  assignError: ((process: FakeProcess, job: FakeJob) => number) | undefined;
  readonly throwOn = new Set<string>();
  /** Pids whose next GetProcessTimes fails. */
  readonly timesFailOnce = new Set<number>();
  /** IsProcessInJob fails for every process. */
  membershipUnknown = false;

  private hit(name: string) {
    this.calls.push(name);
    if (this.throwOn.has(name)) throw new Error(`${name} threw`);
  }

  private handleFor(value: FakeHandle) {
    const handle = this.nextHandle++;
    this.handles.set(handle, value);
    return handle;
  }

  spawn(
    parentPid: number,
    options: { foreign?: boolean; pid?: number; created?: bigint; image?: string } = {},
  ): FakeProcess {
    const parent = this.processes.get(parentPid);
    const process: FakeProcess = {
      pid: options.pid ?? this.nextPid++,
      parentPid,
      created: options.created ?? (this.clock += 10n),
      exited: 0n,
      jobs: options.foreign === true || parent === undefined ? new Set() : new Set(parent.jobs),
      foreign: options.foreign === true,
      ...(options.image !== undefined ? { image: options.image } : {}),
    };
    for (const job of process.jobs) job.members.add(process);
    this.processes.set(process.pid, process);
    return process;
  }

  exit(pid: number) {
    const process = this.processes.get(pid);
    if (process !== undefined && process.exited === 0n) process.exited = this.clock += 10n;
  }

  alive(pid: number) {
    return (this.processes.get(pid)?.exited ?? 1n) === 0n;
  }

  openHandleCount() {
    return this.handles.size;
  }

  jobOf(handle: bigint) {
    const value = this.handles.get(handle);
    if (value?.kind !== "job") throw new Error(`not a job handle: ${handle}`);
    return value.job;
  }

  createJob() {
    this.hit("CreateJobObjectW");
    const job: FakeJob = {
      id: this.jobs.length + 1,
      flags: 0,
      processBytes: 0n,
      jobBytes: 0n,
      peakProcessBytes: 0n,
      peakJobBytes: 0n,
      members: new Set(),
      handles: 1,
    };
    this.jobs.push(job);
    return this.handleFor({ kind: "job", job });
  }

  setLimits(job: bigint, flags: number, processBytes: bigint, jobBytes: bigint) {
    this.hit("SetInformationJobObject");
    if (this.setLimitsError !== 0) return this.setLimitsError;
    const target = this.jobOf(job);
    target.flags = flags;
    target.processBytes = processBytes;
    target.jobBytes = jobBytes;
    return 0;
  }

  queryLimits(job: bigint) {
    this.hit("QueryInformationJobObject");
    const target = this.jobOf(job);
    return {
      flags: target.flags,
      processMemoryLimit: target.processBytes,
      jobMemoryLimit: target.jobBytes,
      peakProcessMemoryUsed: target.peakProcessBytes,
      peakJobMemoryUsed: target.peakJobBytes,
    };
  }

  jobPids(job: bigint) {
    return [...this.jobOf(job).members]
      .filter((process) => process.exited === 0n)
      .map((p) => p.pid);
  }

  activeProcesses(job: bigint) {
    this.hit("QueryInformationJobObject");
    return [...this.jobOf(job).members].filter((process) => process.exited === 0n).length;
  }

  openProcess(pid: number) {
    this.hit("OpenProcess");
    const process = this.processes.get(pid);
    if (process === undefined || process.exited !== 0n || process.denyOpen === true) return 0n;
    return this.handleFor({ kind: "process", process });
  }

  private processOf(handle: bigint) {
    const value = this.handles.get(handle);
    if (value?.kind !== "process") throw new Error(`not a process handle: ${handle}`);
    return value.process;
  }

  processTimes(handle: bigint) {
    this.hit("GetProcessTimes");
    const process = this.processOf(handle);
    if (this.timesFailOnce.delete(process.pid)) return undefined;
    return { created: process.created, exited: process.exited };
  }

  processIdentity(handle: bigint) {
    this.hit("NtQueryInformationProcess");
    const process = this.processOf(handle);
    return process.identity ?? { pid: process.pid, parentPid: process.parentPid };
  }

  processImage(pid: number) {
    this.hit("QueryFullProcessImageNameW");
    return this.processes.get(pid)?.image;
  }

  isProcessInJob(handle: bigint, job: bigint) {
    this.hit("IsProcessInJob");
    if (this.membershipUnknown) return undefined;
    return this.processOf(handle).jobs.has(this.jobOf(job));
  }

  assign(job: bigint, handle: bigint) {
    this.hit("AssignProcessToJobObject");
    const process = this.processOf(handle);
    const target = this.jobOf(job);
    const injected = this.assignError?.(process, target) ?? 0;
    if (injected !== 0) return injected;
    // A process in a job of its own can only join an empty job, which then nests inside its own.
    if (process.foreign && target.members.size > 0) return 5;
    process.jobs.add(target);
    target.members.add(process);
    return 0;
  }

  hasExited(handle: bigint) {
    this.hit("WaitForSingleObject");
    return this.processOf(handle).exited !== 0n;
  }

  terminateJob(job: bigint) {
    this.hit("TerminateJobObject");
    for (const process of this.jobOf(job).members) this.exit(process.pid);
  }

  closeHandle(handle: bigint) {
    this.hit("CloseHandle");
    const value = this.handles.get(handle);
    if (value === undefined) throw new Error(`double close of ${handle}`);
    this.handles.delete(handle);
    if (value.kind === "job") {
      value.job.handles -= 1;
      if (value.job.handles === 0 && (value.job.flags & 0x2000) !== 0) {
        for (const process of value.job.members) this.exit(process.pid);
      }
    }
  }

  processParents(onFallback?: (reason: string) => void) {
    this.hit("CreateToolhelp32Snapshot");
    if (this.listFallback !== undefined) onFallback?.(this.listFallback);
    if (this.failSnapshot) return undefined;
    const parents = new Map<number, number>(this.staleRows);
    for (const process of this.processes.values()) {
      if (process.exited === 0n) parents.set(process.pid, process.parentPid);
    }
    return parents;
  }

  currentHandleCount() {
    return this.handles.size;
  }
}

const fakeManager = (
  fake: FakeWindows,
  warnings: Array<WindowsJobWarning> = [],
  stops?: Array<WindowsJobStopDetails>,
) =>
  makeWindowsJobManager({
    native: fake,
    // The tests drive every poll themselves.
    pollIntervalMs: 60_000,
    onWarning: (warning) => warnings.push(warning),
    ...(stops === undefined ? {} : { onStop: (details) => stops.push(details) }),
  });

const trackedPids = (session: WindowsJobSession) =>
  session
    .inspect()
    .tracked.map((entry) => entry.pid)
    .toSorted((a, b) => a - b);

describe("Windows job limits (modelled Win32)", () => {
  it("applies kill-on-close and 8 GiB / 16 GiB memory limits and polls only while capped", () => {
    const fake = new FakeWindows();
    const manager = fakeManager(fake);
    const root = fake.spawn(1);
    const session = manager.hold(root.pid, { limits: LIMITS });
    expect(session?.capped).toBe(true);
    const job = fake.jobOf(session!.inspect().mainJob);
    expect(JOB_LIMIT_FLAGS).toBe(0x2300);
    expect(job.flags).toBe(0x2300);
    expect(job.processBytes).toBe(8192n * MiB);
    expect(job.jobBytes).toBe(16384n * MiB);
    expect(manager.polling()).toBe(true);
    session!.end();
    expect(manager.polling()).toBe(false);
    expect(fake.alive(root.pid)).toBe(false);
  });

  it("sets kill-on-close on stock jobs without memory limits or poller, warns if refused, and skips killOnClose: false", () => {
    const fake = new FakeWindows();
    const warnings: Array<WindowsJobWarning> = [];
    const manager = fakeManager(fake, warnings);
    const root = fake.spawn(1);
    const child = fake.spawn(root.pid);
    const session = manager.hold(root.pid)!;
    expect(session.capped).toBe(false);
    expect(manager.polling()).toBe(false);
    expect(fake.jobs[0]).toMatchObject({
      flags: JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
      processBytes: 0n,
      jobBytes: 0n,
    });
    expect(fake.jobs[0]!.members.has(child)).toBe(true);
    const added = fake.spawn(1);
    const addedChild = fake.spawn(added.pid);
    expect(session.add(added.pid)).toBe(true);
    expect(session.pids()).toEqual([root.pid, child.pid, added.pid, addedChild.pid]);
    session.end();
    for (const { pid } of [child, added, addedChild]) expect(fake.alive(pid)).toBe(false);
    const late = fake.spawn(1);
    expect(session.add(late.pid)).toBe(false);
    expect(fake.alive(late.pid)).toBe(true);

    const term = manager.hold(fake.spawn(1).pid, { killOnClose: false })!;
    expect(fake.jobOf(term.inspect().mainJob).flags).toBe(0);
    term.end();

    const survivor = fake.spawn(1);
    const released = manager.hold(survivor.pid, { adoptExisting: false })!;
    const releasedJob = fake.jobOf(released.inspect().mainJob);
    released.release?.();
    expect(releasedJob.flags).toBe(0);
    expect(fake.alive(survivor.pid)).toBe(true);

    fake.setLimitsError = 87;
    const refused = fake.spawn(1);
    manager.hold(refused.pid)!.end();
    expect(
      warnings.some((w) => /kill-on-close/i.test(w.message) && w.details?.["win32Error"] === 87),
    ).toBe(true);
    expect(fake.alive(refused.pid)).toBe(false);
    expect(fake.openHandleCount()).toBe(0);
  });

  it("emits structured stop details with parent image and peak memory without blocking teardown", () => {
    const fake = new FakeWindows();
    const stops: Array<WindowsJobStopDetails> = [];
    const manager = fakeManager(fake, [], stops);
    const parent = fake.spawn(0, { pid: 1, image: "C:\\Program Files\\JeonGu\\JeonGu.exe" });
    const stockRoot = fake.spawn(parent.pid, { created: 134_106_000_000_000_000n });
    const stockChild = fake.spawn(stockRoot.pid, { created: stockRoot.created + 10n });
    const stockSession = manager.hold(stockRoot.pid)!;
    Object.assign(fake.jobOf(stockSession.inspect().mainJob), {
      peakProcessBytes: 128n * MiB,
      peakJobBytes: 256n * MiB,
    });
    stockSession.end();
    expect(stops[0]).toEqual({
      pid: stockRoot.pid,
      started: "2025-12-19T06:40:00.000Z",
      parent: parent.pid,
      parentImage: parent.image,
      pids: [stockRoot.pid, stockChild.pid],
      peakProcessMiB: 128,
      peakJobMiB: 256,
      capped: false,
    });

    const cappedRoot = fake.spawn(parent.pid);
    const cappedSession = manager.hold(cappedRoot.pid, { limits: LIMITS })!;
    Object.assign(fake.jobOf(cappedSession.inspect().mainJob), {
      peakProcessBytes: 512n * MiB,
      peakJobBytes: 1024n * MiB,
    });
    cappedSession.end();
    expect(stops[1]).toMatchObject({
      pid: cappedRoot.pid,
      started: String(cappedRoot.created),
      parent: parent.pid,
      parentImage: parent.image,
      pids: [cappedRoot.pid],
      peakProcessMiB: 512,
      peakJobMiB: 1024,
      capped: true,
    });

    const resilientRoot = fake.spawn(parent.pid);
    const resilient = manager.hold(resilientRoot.pid)!;
    fake.throwOn.add("QueryInformationJobObject");
    resilient.end();
    fake.throwOn.clear();
    expect(fake.alive(resilientRoot.pid)).toBe(false);
    expect(stops[2]).toMatchObject({ pid: resilientRoot.pid, capped: false });
    expect(stops[2]?.peakProcessMiB).toBeUndefined();
    expect(fake.openHandleCount()).toBe(0);
  });

  it("validates kernel identity in the first pass: recycled, older and post-exit pids stay out", () => {
    const fake = new FakeWindows();
    const manager = fakeManager(fake);
    const root = fake.spawn(1);
    const child = fake.spawn(root.pid);
    const grandchild = fake.spawn(child.pid);
    // A pid reused by a process another parent started; the snapshot still names our root.
    const recycled = fake.spawn(root.pid);
    recycled.identity = { pid: recycled.pid, parentPid: 4242 };
    // A process older than the root that only carries a reused parent pid.
    const older = fake.spawn(root.pid, { created: root.created - 1n });
    const session = manager.hold(root.pid, { limits: LIMITS })!;
    expect(trackedPids(session)).toEqual([root.pid, child.pid, grandchild.pid]);
    const job = fake.jobOf(session.inspect().mainJob);
    expect(job.members.has(grandchild)).toBe(true);
    expect(job.members.has(recycled)).toBe(false);
    expect(job.members.has(older)).toBe(false);
    session.end();
    expect(fake.alive(recycled.pid)).toBe(true);
    expect(fake.alive(older.pid)).toBe(true);
  });

  it("rejects a pid whose identity does not match the snapshot in the watcher too", () => {
    const fake = new FakeWindows();
    const manager = fakeManager(fake);
    const root = fake.spawn(1);
    const session = manager.hold(root.pid, { limits: LIMITS })!;
    const wrongPid = fake.spawn(root.pid, { foreign: true });
    wrongPid.identity = { pid: wrongPid.pid + 1, parentPid: root.pid };
    const wrongParent = fake.spawn(root.pid, { foreign: true });
    wrongParent.identity = { pid: wrongParent.pid, parentPid: 7 };
    const older = fake.spawn(root.pid, { foreign: true, created: root.created - 5n });
    manager.pollNow();
    expect(trackedPids(session)).toEqual([root.pid]);
    expect(fake.jobs).toHaveLength(1);
    session.end();
    for (const process of [wrongPid, wrongParent, older])
      expect(fake.alive(process.pid)).toBe(true);
  });

  it("adopts a packaged escapee into its own capped job and its later children stay there", () => {
    const fake = new FakeWindows();
    const manager = fakeManager(fake);
    const root = fake.spawn(1);
    const shell = fake.spawn(root.pid);
    const session = manager.hold(root.pid, { limits: LIMITS })!;
    const alias = fake.spawn(shell.pid, { foreign: true });
    manager.pollNow();
    const { escapeJobs } = session.inspect();
    expect(escapeJobs).toHaveLength(1);
    const escape = fake.jobOf(escapeJobs[0]!);
    expect(escape.flags).toBe(0x2300);
    expect(escape.processBytes).toBe(8192n * MiB);
    expect(escape.jobBytes).toBe(16384n * MiB);
    expect(escape.members.has(alias)).toBe(true);
    // The interpreter the alias starts after adoption inherits that job: no third job.
    const interpreter = fake.spawn(alias.pid);
    manager.pollNow();
    expect(session.inspect().escapeJobs).toHaveLength(1);
    expect(session.inspect().tracked.find((entry) => entry.pid === interpreter.pid)?.job).toBe(
      "escape",
    );
    // The launching shell dies (manage_task kill); the orphans still end with the session.
    fake.exit(shell.pid);
    manager.pollNow();
    session.end();
    expect(fake.alive(alias.pid)).toBe(false);
    expect(fake.alive(interpreter.pid)).toBe(false);
    expect(fake.openHandleCount()).toBe(0);
  });

  // T3 starts Claude's MCP servers itself, so they are the server's children, not the agent's.
  it("caps processes added later, with their descendants and escapees, and ends them together", () => {
    const fake = new FakeWindows();
    const manager = fakeManager(fake);
    const agent = fake.spawn(1);
    const session = manager.hold(agent.pid, { limits: LIMITS })!;
    const sibling = manager.hold(fake.spawn(1).pid, { limits: LIMITS })!;
    const launcher = fake.spawn(1);
    const started = fake.spawn(launcher.pid);
    const recycled = fake.spawn(launcher.pid);
    recycled.identity = { pid: recycled.pid, parentPid: 4242 };
    const packaged = fake.spawn(1, { foreign: true });

    expect(session.add(launcher.pid)).toBe(true);
    expect(session.add(launcher.pid)).toBe(true);
    expect(session.add(packaged.pid)).toBe(true);
    // Another session's process stays where it is.
    expect(sibling.add(launcher.pid)).toBe(false);
    expect(trackedPids(session)).toEqual([agent.pid, launcher.pid, started.pid, packaged.pid]);
    const view = session.inspect();
    expect(fake.jobOf(view.mainJob).members).toEqual(new Set([agent, launcher, started]));
    expect(view.escapeJobs.map((job) => fake.jobOf(job))).toMatchObject([
      { flags: 0x2300, processBytes: 8192n * MiB, jobBytes: 16384n * MiB },
    ]);
    const escapee = fake.spawn(started.pid, { foreign: true });
    manager.pollNow();
    expect(trackedPids(session)).toContain(escapee.pid);

    session.end();
    for (const { pid } of [agent, launcher, started, packaged, escapee]) {
      expect(fake.alive(pid)).toBe(false);
    }
    expect(fake.alive(recycled.pid)).toBe(true);
    const late = fake.spawn(1);
    expect(session.add(late.pid)).toBe(false);
    expect(fake.alive(late.pid)).toBe(true);
    sibling.end();
    expect(fake.openHandleCount()).toBe(0);
  });

  it("reads an added process's unknown start time later, and leaks no handle when it cannot join", () => {
    const fake = new FakeWindows();
    const warnings: Array<WindowsJobWarning> = [];
    const manager = fakeManager(fake, warnings);
    const session = manager.hold(fake.spawn(1).pid, { limits: LIMITS })!;
    const handles = fake.openHandleCount();
    const refused = fake.spawn(1);
    for (const call of ["OpenProcess", "IsProcessInJob", "AssignProcessToJobObject"]) {
      fake.throwOn.add(call);
      expect(session.add(refused.pid), call).toBe(false);
      fake.throwOn.clear();
      expect(warnings.at(-1)?.details, call).toMatchObject({ pid: refused.pid });
      expect(fake.openHandleCount(), call).toBe(handles);
    }

    const added = fake.spawn(1);
    const older = fake.spawn(added.pid, { created: added.created - 1n, foreign: true });
    const child = fake.spawn(added.pid, { foreign: true });
    fake.timesFailOnce.add(added.pid);
    expect(session.add(added.pid)).toBe(true);
    expect(trackedPids(session)).not.toContain(child.pid);
    manager.pollNow();
    expect(trackedPids(session)).toContain(child.pid);
    session.end();
    expect(fake.alive(child.pid)).toBe(false);
    expect(fake.alive(older.pid)).toBe(true);
    expect(fake.openHandleCount()).toBe(0);
  });

  it("rejects a child created after its tracked parent exited", () => {
    const fake = new FakeWindows();
    const manager = fakeManager(fake);
    const root = fake.spawn(1);
    const shell = fake.spawn(root.pid);
    const session = manager.hold(root.pid, { limits: LIMITS })!;
    fake.exit(shell.pid);
    // Only a pid mix-up can produce this: the parent cannot start anything after it exited.
    const impossible = fake.spawn(shell.pid, { foreign: true });
    manager.pollNow();
    expect(trackedPids(session)).not.toContain(impossible.pid);
    session.end();
    expect(fake.alive(impossible.pid)).toBe(true);
  });

  it("skips stale snapshot rows and candidates it cannot open, then picks them up when it can", () => {
    const fake = new FakeWindows();
    const manager = fakeManager(fake);
    const root = fake.spawn(1);
    const session = manager.hold(root.pid, { limits: LIMITS })!;
    fake.staleRows.set(9_999, root.pid);
    const locked = fake.spawn(root.pid, { foreign: true });
    locked.denyOpen = true;
    manager.pollNow();
    expect(trackedPids(session)).toEqual([root.pid]);
    locked.denyOpen = false;
    manager.pollNow();
    expect(trackedPids(session)).toEqual([root.pid, locked.pid]);
    session.end();
  });

  it("warns, rate-limited, when the process list cannot be read and recovers next tick", () => {
    const fake = new FakeWindows();
    const warnings: Array<WindowsJobWarning> = [];
    const manager = fakeManager(fake, warnings);
    const root = fake.spawn(1);
    fake.failSnapshot = true;
    const session = manager.hold(root.pid, { limits: LIMITS })!;
    manager.pollNow();
    manager.pollNow();
    expect(warnings.filter((warning) => /process list/i.test(warning.message))).toHaveLength(1);
    fake.failSnapshot = false;
    const alias = fake.spawn(root.pid, { foreign: true });
    manager.pollNow();
    expect(trackedPids(session)).toContain(alias.pid);
    session.end();
  });

  it("warns, rate-limited, when the slower process snapshot is in use, and still adopts", () => {
    const fake = new FakeWindows();
    const warnings: Array<WindowsJobWarning> = [];
    const manager = fakeManager(fake, warnings);
    const root = fake.spawn(1);
    fake.listFallback = "NTSTATUS 0xc0000003";
    const session = manager.hold(root.pid, { limits: LIMITS })!;
    const alias = fake.spawn(root.pid, { foreign: true });
    manager.pollNow();
    manager.pollNow();
    expect(warnings.map((warning) => warning.details)).toEqual([{ reason: "NTSTATUS 0xc0000003" }]);
    expect(trackedPids(session)).toContain(alias.pid);
    session.end();
  });

  it("prints warnings, rate-limited, for a manager given no sink, as windowsKillJob's is", () => {
    using warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const fake = new FakeWindows();
    fake.listFallback = "NTSTATUS 0xc0000003";
    const manager = makeWindowsJobManager({ native: fake });
    const servers = [fake.spawn(1), fake.spawn(1)].map((server) => manager.hold(server.pid)!);
    expect(warn.mock.calls).toEqual([
      [expect.stringContaining("Toolhelp"), { reason: "NTSTATUS 0xc0000003" }],
    ]);
    for (const server of servers) server.end();
  });

  it("warns when an escapee cannot be put in a job and retries it next tick", () => {
    const fake = new FakeWindows();
    const warnings: Array<WindowsJobWarning> = [];
    const manager = fakeManager(fake, warnings);
    const root = fake.spawn(1);
    const session = manager.hold(root.pid, { limits: LIMITS })!;
    const alias = fake.spawn(root.pid, { foreign: true });
    fake.assignError = (process) => (process === alias ? 5 : 0);
    manager.pollNow();
    expect(trackedPids(session)).toEqual([root.pid]);
    expect(warnings.some((warning) => /could not adopt/i.test(warning.message))).toBe(true);
    expect(session.inspect().escapeJobs).toHaveLength(0);
    fake.assignError = undefined;
    manager.pollNow();
    expect(trackedPids(session)).toContain(alias.pid);
    session.end();
    expect(fake.openHandleCount()).toBe(0);
  });

  it("falls back to an uncapped kill-on-stop job with a visible warning when limits are refused", () => {
    const fake = new FakeWindows();
    const warnings: Array<WindowsJobWarning> = [];
    const manager = fakeManager(fake, warnings);
    fake.setLimitsError = 87;
    const root = fake.spawn(1);
    const child = fake.spawn(root.pid);
    const session = manager.hold(root.pid, { limits: LIMITS });
    expect(session?.capped).toBe(false);
    expect(manager.polling()).toBe(false);
    const warning = warnings.find((entry) => /uncapped/i.test(entry.message));
    expect(warning?.details).toMatchObject({ win32Error: 87, pid: root.pid });
    // The refused job was closed; the session still ends its processes.
    expect(fake.jobs[0]!.handles).toBe(0);
    session!.end();
    expect(fake.alive(child.pid)).toBe(false);
    expect(fake.openHandleCount()).toBe(0);
  });

  it("returns no session and closes the job when the agent cannot join it", () => {
    const fake = new FakeWindows();
    const warnings: Array<WindowsJobWarning> = [];
    const manager = fakeManager(fake, warnings);
    const root = fake.spawn(1);
    fake.assignError = () => 5;
    expect(manager.hold(root.pid, { limits: LIMITS })).toBeUndefined();
    expect(warnings.some((warning) => warning.details?.["win32Error"] === 5)).toBe(true);
    expect(fake.openHandleCount()).toBe(0);
    expect(manager.polling()).toBe(false);
  });

  it("still closes every job and handle when a native teardown call throws", () => {
    const fake = new FakeWindows();
    const warnings: Array<WindowsJobWarning> = [];
    const manager = fakeManager(fake, warnings);
    const root = fake.spawn(1);
    const session = manager.hold(root.pid, { limits: LIMITS })!;
    fake.spawn(root.pid, { foreign: true });
    fake.spawn(root.pid, { foreign: true });
    manager.pollNow();
    expect(session.inspect().escapeJobs).toHaveLength(2);
    fake.throwOn.add("TerminateJobObject");
    session.end();
    session.end();
    expect(fake.openHandleCount()).toBe(0);
    expect(
      warnings.some((warning) =>
        /TerminateJobObject threw/.test(String(warning.details?.["error"])),
      ),
    ).toBe(true);
    // Kill-on-close still ended what TerminateJobObject did not.
    for (const process of fake.processes.values()) {
      if (process.pid !== 1) expect(process.exited).not.toBe(0n);
    }
  });

  it("survives a throwing poll and keeps polling", () => {
    const fake = new FakeWindows();
    const warnings: Array<WindowsJobWarning> = [];
    const manager = fakeManager(fake, warnings);
    const root = fake.spawn(1);
    const session = manager.hold(root.pid, { limits: LIMITS })!;
    fake.throwOn.add("CreateToolhelp32Snapshot");
    manager.pollNow();
    expect(warnings.length).toBeGreaterThan(0);
    fake.throwOn.delete("CreateToolhelp32Snapshot");
    const alias = fake.spawn(root.pid, { foreign: true });
    manager.pollNow();
    expect(trackedPids(session)).toContain(alias.pid);
    session.end();
  });

  it("closes exited handles after a grace tick and empty escape jobs right away", () => {
    const fake = new FakeWindows();
    const manager = fakeManager(fake);
    const root = fake.spawn(1);
    const session = manager.hold(root.pid, { limits: LIMITS })!;
    const alias = fake.spawn(root.pid, { foreign: true });
    manager.pollNow();
    expect(session.inspect().escapeJobs).toHaveLength(1);
    const before = fake.openHandleCount();
    fake.exit(alias.pid);
    manager.pollNow();
    expect(session.inspect().escapeJobs).toHaveLength(0);
    manager.pollNow();
    expect(trackedPids(session)).toEqual([root.pid]);
    expect(fake.openHandleCount()).toBe(before - 2);
    session.end();
    expect(fake.openHandleCount()).toBe(0);
  });

  it("isolates sibling sessions and keeps polling until the last capped one ends", () => {
    const fake = new FakeWindows();
    const manager = fakeManager(fake);
    const first = fake.spawn(1);
    const second = fake.spawn(1);
    const one = manager.hold(first.pid, { limits: LIMITS })!;
    const two = manager.hold(second.pid, { limits: LIMITS })!;
    const firstAlias = fake.spawn(first.pid, { foreign: true });
    const secondAlias = fake.spawn(second.pid, { foreign: true });
    manager.pollNow();
    expect(trackedPids(one)).toEqual([first.pid, firstAlias.pid]);
    expect(trackedPids(two)).toEqual([second.pid, secondAlias.pid]);
    // One snapshot per tick serves every capped session.
    const snapshots = fake.calls.filter((call) => call === "CreateToolhelp32Snapshot").length;
    manager.pollNow();
    expect(fake.calls.filter((call) => call === "CreateToolhelp32Snapshot").length).toBe(
      snapshots + 1,
    );
    one.end();
    expect(manager.polling()).toBe(true);
    expect(fake.alive(firstAlias.pid)).toBe(false);
    expect(fake.alive(secondAlias.pid)).toBe(true);
    two.end();
    expect(manager.polling()).toBe(false);
    expect(fake.openHandleCount()).toBe(0);
  });

  it("keeps tracking descendants after the agent itself exits early", () => {
    const fake = new FakeWindows();
    const manager = fakeManager(fake);
    const root = fake.spawn(1);
    const shell = fake.spawn(root.pid);
    const session = manager.hold(root.pid, { limits: LIMITS })!;
    fake.exit(root.pid);
    const alias = fake.spawn(shell.pid, { foreign: true });
    manager.pollNow();
    manager.pollNow();
    manager.pollNow();
    expect(trackedPids(session)).toEqual([shell.pid, alias.pid]);
    session.end();
    expect(fake.alive(alias.pid)).toBe(false);
  });

  // Build review round 1 (12 December 2026): each case below was reproduced against the first build.

  it("adopts nothing for an agent whose start time is unknown, even while another session polls", () => {
    const fake = new FakeWindows();
    const warnings: Array<WindowsJobWarning> = [];
    const manager = fakeManager(fake, warnings);
    const other = manager.hold(fake.spawn(1).pid, { limits: LIMITS })!;
    const root = fake.spawn(1);
    // Older than the agent, carrying its pid as a reused parent pid.
    const older = fake.spawn(root.pid, { created: root.created - 20n, foreign: true });
    fake.timesFailOnce.add(root.pid);
    const session = manager.hold(root.pid, { limits: LIMITS })!;
    expect(session.capped).toBe(true);
    expect(warnings.some((warning) => /start time/i.test(warning.message))).toBe(true);
    manager.pollNow();
    expect(trackedPids(session)).toEqual([root.pid]);
    // Once the start time can be read, real descendants are adopted and the older one still is not.
    const alias = fake.spawn(root.pid, { foreign: true });
    manager.pollNow();
    expect(trackedPids(session)).toEqual([root.pid, alias.pid]);
    session.end();
    expect(fake.alive(older.pid)).toBe(true);
    expect(fake.alive(alias.pid)).toBe(false);
    other.end();
    expect(fake.openHandleCount()).toBe(0);
  });

  it("checks kernel identity in the uncapped fallback's first pass", () => {
    const fake = new FakeWindows();
    const manager = fakeManager(fake);
    const root = fake.spawn(1);
    const child = fake.spawn(root.pid);
    const recycled = fake.spawn(root.pid);
    recycled.identity = { pid: recycled.pid, parentPid: 4242 };
    const older = fake.spawn(root.pid, { created: root.created - 1n });
    fake.setLimitsError = 87;
    const session = manager.hold(root.pid, { limits: LIMITS })!;
    expect(session.capped).toBe(false);
    const job = fake.jobOf(session.inspect().mainJob);
    expect(job.members.has(child)).toBe(true);
    expect(job.members.has(recycled)).toBe(false);
    expect(job.members.has(older)).toBe(false);
    session.end();
    expect(fake.alive(child.pid)).toBe(false);
    expect(fake.alive(recycled.pid)).toBe(true);
    expect(fake.alive(older.pid)).toBe(true);
    expect(fake.openHandleCount()).toBe(0);
  });

  it.each(["SetInformationJobObject", "AssignProcessToJobObject"])(
    "closes a half-made escape job when %s throws during adoption",
    (call) => {
      const fake = new FakeWindows();
      const warnings: Array<WindowsJobWarning> = [];
      const manager = fakeManager(fake, warnings);
      const root = fake.spawn(1);
      const session = manager.hold(root.pid, { limits: LIMITS })!;
      const alias = fake.spawn(root.pid, { foreign: true });
      if (call === "SetInformationJobObject") fake.throwOn.add(call);
      else
        fake.assignError = (_process, job) => {
          // The main job refuses as usual; the new escape job's assignment throws.
          if (job.id > 1) throw new Error(`${call} threw`);
          return 5;
        };
      for (let index = 0; index < 10; index++) manager.pollNow();
      fake.throwOn.clear();
      fake.assignError = undefined;
      expect(warnings.some((warning) => warning.details?.["error"] !== undefined)).toBe(true);
      session.end();
      expect(fake.openHandleCount()).toBe(0);
      expect(fake.alive(alias.pid)).toBe(true);
    },
  );

  it.each(["AssignProcessToJobObject", "OpenProcess"])(
    "returns no session and leaves no handle open when %s throws while holding",
    (call) => {
      const fake = new FakeWindows();
      const warnings: Array<WindowsJobWarning> = [];
      const manager = fakeManager(fake, warnings);
      const root = fake.spawn(1);
      fake.throwOn.add(call);
      expect(manager.hold(root.pid, { limits: LIMITS })).toBeUndefined();
      fake.throwOn.clear();
      expect(fake.openHandleCount()).toBe(0);
      expect(manager.polling()).toBe(false);
      expect(warnings.some((warning) => /without one/i.test(warning.message))).toBe(true);
    },
  );

  it("keeps the agent capped when reading its start time throws while holding", () => {
    const fake = new FakeWindows();
    const warnings: Array<WindowsJobWarning> = [];
    const manager = fakeManager(fake, warnings);
    const root = fake.spawn(1);
    fake.throwOn.add("GetProcessTimes");
    const session = manager.hold(root.pid, { limits: LIMITS })!;
    fake.throwOn.clear();
    expect(session.capped).toBe(true);
    expect(fake.jobOf(session.inspect().mainJob).members.has(root)).toBe(true);
    expect(warnings.some((warning) => /start time/i.test(warning.message))).toBe(true);
    session.end();
    expect(fake.alive(root.pid)).toBe(false);
    expect(fake.openHandleCount()).toBe(0);
  });

  it("falls back to the stock job when applying the limits throws", () => {
    const fake = new FakeWindows();
    const warnings: Array<WindowsJobWarning> = [];
    const manager = fakeManager(fake, warnings);
    const root = fake.spawn(1);
    fake.throwOn.add("SetInformationJobObject");
    const session = manager.hold(root.pid, { limits: LIMITS })!;
    fake.throwOn.clear();
    expect(session.capped).toBe(false);
    expect(warnings.some((warning) => /uncapped/i.test(warning.message))).toBe(true);
    session.end();
    expect(fake.alive(root.pid)).toBe(false);
    expect(fake.openHandleCount()).toBe(0);
  });

  it("closes its handles when the stock job's first steps throw", () => {
    const fake = new FakeWindows();
    const manager = fakeManager(fake);
    const root = fake.spawn(1);
    fake.spawn(root.pid);
    for (const call of [
      "AssignProcessToJobObject",
      "GetProcessTimes",
      "CreateToolhelp32Snapshot",
    ]) {
      fake.throwOn.add(call);
      manager.hold(root.pid)?.end();
      fake.throwOn.clear();
      expect(fake.openHandleCount(), call).toBe(0);
    }
  });

  it("warns, rate-limited, when job membership cannot be checked", () => {
    const fake = new FakeWindows();
    const warnings: Array<WindowsJobWarning> = [];
    const manager = fakeManager(fake, warnings);
    const root = fake.spawn(1);
    const session = manager.hold(root.pid, { limits: LIMITS })!;
    fake.spawn(root.pid, { foreign: true });
    fake.membershipUnknown = true;
    manager.pollNow();
    manager.pollNow();
    expect(warnings.filter((warning) => /membership/i.test(warning.message))).toHaveLength(1);
    session.end();
    expect(fake.openHandleCount()).toBe(0);
  });

  it("reports that the agent runs without a job when the fallback job cannot hold it either", () => {
    const fake = new FakeWindows();
    const warnings: Array<WindowsJobWarning> = [];
    const manager = fakeManager(fake, warnings);
    const root = fake.spawn(1);
    fake.setLimitsError = 87;
    fake.assignError = () => 5;
    expect(manager.hold(root.pid, { limits: LIMITS })).toBeUndefined();
    expect(
      warnings.some((warning) => /uncapped in a kill-on-stop job/i.test(warning.message)),
    ).toBe(false);
    const warning = warnings.find((entry) => /without one/i.test(entry.message));
    expect(warning?.details).toMatchObject({ win32Error: 87, assignError: 5 });
    expect(fake.openHandleCount()).toBe(0);
  });

  it.each([
    ["refuses", (): number => 5, { assignError: 5 }],
    [
      "throws",
      (): number => {
        throw new Error("AssignProcessToJobObject threw");
      },
      { error: "AssignProcessToJobObject threw" },
    ],
  ] as const)(
    "warns when the uncapped fallback cannot hold a verified child whose assignment %s",
    (_label, failure, expected) => {
      const fake = new FakeWindows();
      const warnings: Array<WindowsJobWarning> = [];
      const manager = fakeManager(fake, warnings);
      const root = fake.spawn(1);
      const stuck = fake.spawn(root.pid);
      const later = fake.spawn(root.pid);
      fake.setLimitsError = 87;
      fake.assignError = (process) => (process.pid === stuck.pid ? failure() : 0);
      const session = manager.hold(root.pid, { limits: LIMITS })!;
      fake.assignError = undefined;
      expect(session.capped).toBe(false);
      const warning = warnings.find((entry) => /outside its fallback job/i.test(entry.message));
      expect(warning?.details).toMatchObject({ pid: stuck.pid, rootPid: root.pid, ...expected });
      // One child that cannot join does not stop the pass for the others.
      expect(fake.jobOf(session.inspect().mainJob).members.has(later)).toBe(true);
      session.end();
      expect(fake.alive(later.pid)).toBe(false);
      expect(fake.openHandleCount()).toBe(0);
    },
  );

  it("warns when the uncapped fallback cannot read the process list or the agent's start time", () => {
    for (const fail of ["snapshot", "times"] as const) {
      const fake = new FakeWindows();
      const warnings: Array<WindowsJobWarning> = [];
      const manager = fakeManager(fake, warnings);
      const root = fake.spawn(1);
      fake.spawn(root.pid);
      fake.setLimitsError = 87;
      if (fail === "snapshot") fake.failSnapshot = true;
      else fake.timesFailOnce.add(root.pid);
      const session = manager.hold(root.pid, { limits: LIMITS })!;
      expect(session.capped, fail).toBe(false);
      const warning = warnings.find((entry) => /already started/i.test(entry.message));
      expect(warning?.details, fail).toMatchObject({ rootPid: root.pid });
      session.end();
      expect(fake.openHandleCount(), fail).toBe(0);
    }
  });

  it("keeps the stock job for other agents silent, as before", () => {
    const fake = new FakeWindows();
    const warnings: Array<WindowsJobWarning> = [];
    const manager = fakeManager(fake, warnings);
    const root = fake.spawn(1);
    const stuck = fake.spawn(root.pid);
    fake.assignError = (process) => (process.pid === stuck.pid ? 5 : 0);
    const session = manager.hold(root.pid)!;
    fake.failSnapshot = true;
    manager.hold(fake.spawn(1).pid)!.end();
    expect(warnings).toEqual([]);
    session.end();
    expect(fake.openHandleCount()).toBe(0);
  });
});

// Real Windows from here: job objects, WindowsApps aliases, memory refusal and kill-on-close.
const onWindows = HostProcess.Platform.defaultValue() === "win32";
// Multi-GiB commit and a full typecheck run only when asked for. Not T3CODE_*: the shared
// test setup strips that prefix from every test's environment.
const heavy = process.env.T3_WINDOWS_JOB_HEAVY_TESTS === "1";
const windowsApps = NodePath.join(process.env.LOCALAPPDATA ?? "", "Microsoft", "WindowsApps");

const firstOnPath = (name: string) => {
  try {
    return NodeChildProcess.execFileSync("where.exe", [name], { encoding: "utf8" })
      .split(/\r?\n/)[0]!
      .trim();
  } catch {
    return "";
  }
};

const aliasesPresent =
  onWindows &&
  ["py", "python"].every((name) =>
    firstOnPath(name).toLowerCase().startsWith(windowsApps.toLowerCase()),
  );

const PROBE_PY = String.raw`import ctypes, json, os, sys, time
out, go, plan, linger = sys.argv[1], sys.argv[2], sys.argv[3], float(sys.argv[4])
# A test that fails before writing the go file must not leave this probe waiting forever.
wait = float(sys.argv[5]) if len(sys.argv) > 5 else 120.0
def report(**row):
    row['pid'] = os.getpid()
    with open(out, 'a', encoding='utf-8') as f:
        f.write(json.dumps(row) + '\n')
report(event='started', exe=sys.executable)
k = ctypes.WinDLL('kernel32', use_last_error=True)
k.VirtualAlloc.restype = ctypes.c_void_p
k.VirtualAlloc.argtypes = [ctypes.c_void_p, ctypes.c_size_t, ctypes.c_uint32, ctypes.c_uint32]
k.VirtualFree.restype = ctypes.c_int
k.VirtualFree.argtypes = [ctypes.c_void_p, ctypes.c_size_t, ctypes.c_uint32]
if go != '-':
    deadline = time.monotonic() + wait
    while not os.path.exists(go):
        if time.monotonic() > deadline:
            report(event='abandoned')
            sys.exit(3)
        time.sleep(0.05)
for step in [s for s in plan.split(',') if s and s != 'none']:
    keep = step.endswith('k')
    mib = int(step.rstrip('k'))
    p = k.VirtualAlloc(None, mib * 1048576, 0x3000, 4)
    report(event='commit', mib=mib, ok=bool(p), error=ctypes.get_last_error())
    if p and not keep:
        k.VirtualFree(p, 0, 0x8000)
report(event='done')
time.sleep(linger)
`;

const COORDINATOR_PY = String.raw`import os, subprocess, sys, time
python, probe, outdir, go = sys.argv[1:5]
deadline = time.monotonic() + 120
while not os.path.exists(go):
    if time.monotonic() > deadline:
        sys.exit(3)
    time.sleep(0.05)
for i in range(3):
    out = os.path.join(outdir, 'child%d.jsonl' % i)
    subprocess.Popen([python, '-I', probe, out, '-', '5632k', '600'])
    while True:
        try:
            text = open(out, encoding='utf-8').read()
        except FileNotFoundError:
            text = ''
        if '"done"' in text:
            break
        time.sleep(0.05)
time.sleep(600)
`;

// An agent stand-in: starts sleepers the way agy's shell tool does, then idles.
const STAND_IN_MJS = String.raw`import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
const [outDir, python, probe, mode] = process.argv.slice(2);
// Windows PowerShell drops empty arguments to native programs: "none" is the empty plan.
const args = (name) => [probe, join(outDir, name + ".jsonl"), "-", "none", "600"];
const quoted = (name) => args(name).map((arg) => "'" + arg + "'").join(" ");
const options = { stdio: "ignore", windowsHide: true };
const shell = (command) =>
  spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], options).pid;
spawn(python, ["-I", ...args("direct")], options);
const shells = {};
if (mode === "all") {
  shells.nested = shell("& '" + python + "' -I " + quoted("nested"));
  shells.py = shell("py -I " + quoted("py"));
  shells.python = shell("python -I " + quoted("python"));
}
writeFileSync(join(outDir, "shells.json"), JSON.stringify(shells));
setInterval(() => {}, 1 << 30);
`;

const CHURN_MJS = String.raw`import { spawn } from "node:child_process";
const until = Date.now() + Number(process.argv[2]);
const options = { stdio: "ignore", windowsHide: true };
const cmd = setInterval(() => spawn("cmd.exe", ["/d", "/c", "exit 0"], options), 100);
const py = setInterval(() => spawn("py", ["-I", "-c", "pass"], options), 700);
const stop = setInterval(() => {
  if (Date.now() < until) return;
  clearInterval(cmd); clearInterval(py); clearInterval(stop);
  setTimeout(() => process.exit(0), 2500);
}, 50);
`;

const FAKE_SERVER_MJS = String.raw`import { spawn } from "node:child_process";
const [moduleUrl, standIn, outDir, python, probe] = process.argv.slice(2);
const { makeWindowsJobManager, ANTIGRAVITY_JOB_LIMITS } = await import(moduleUrl);
const child = spawn(process.execPath, [standIn, outDir, python, probe, "all"], {
  stdio: "ignore",
  windowsHide: true,
});
const manager = makeWindowsJobManager({
  onWarning: (warning) => console.log(JSON.stringify({ warning: warning.message })),
});
const session = manager.hold(child.pid, { limits: ANTIGRAVITY_JOB_LIMITS });
console.log(JSON.stringify({ held: session !== undefined, capped: session?.capped }));
setInterval(() => {
  const view = session.inspect();
  console.log(JSON.stringify({ tracked: view.tracked.map(({ pid, job }) => ({ pid, job })) }));
}, 200);
`;

interface Report {
  readonly event: string;
  readonly pid: number;
  readonly mib?: number;
  readonly ok?: boolean;
  readonly error?: number;
  readonly exe?: string;
}

const POLL = { timeout: 30_000, interval: 50 };
// The finish line's bound: what a session leaves behind is gone within 5 s.
const WITHIN_5S = { timeout: 5_000, interval: 50 };

let scratch = "";
let python = "";
const native = onWindows ? windowsJobNative() : undefined;
/** Every process this suite started, with a handle that pins its pid until the suite ends. */
const spawned = new Map<number, bigint>();
const remember = (pid: number) => spawned.set(pid, native!.openProcess(pid));
const sessions: Array<WindowsJobSession> = [];

const file = (name: string) => NodePath.join(scratch, name);
const reports = (path: string): Array<Report> => {
  try {
    return NodeFS.readFileSync(path, "utf8")
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as Report);
  } catch {
    return [];
  }
};

/**
 * The pid a probe reports once it runs, pinned with a handle before anything else is awaited, and
 * ended when the test finishes, whether or not any job adopted it.
 */
const startedPid = async (
  path: string,
  register: (cleanup: () => void) => void = onTestFinished,
) => {
  const started = () => reports(path).find((row) => row.event === "started");
  await expect.poll(started, POLL).toBeDefined();
  const pid = started()!.pid;
  let handle = spawned.get(pid);
  if (handle === undefined || handle === 0n) {
    handle = native!.openProcess(pid);
    if (handle === 0n) throw new Error(`cannot pin reported pid ${pid}`);
    spawned.set(pid, handle);
  }
  const pinned = handle;
  register(() => killTree(pid, pinned));
  return pid;
};

const finished = (path: string) =>
  expect.poll(() => reports(path).some((row) => row.event === "done"), POLL).toBe(true);

const exited = (child: NodeChildProcess.ChildProcess) =>
  new Promise<number | null>((resolve) => {
    if (child.exitCode !== null) resolve(child.exitCode);
    else child.once("exit", (code) => resolve(code));
  });

const launch = (command: string, args: ReadonlyArray<string>) => {
  const child = NodeChildProcess.spawn(command, args, { stdio: "ignore", windowsHide: true });
  if (child.pid === undefined) throw new Error(`could not start ${command}`);
  remember(child.pid);
  return child;
};

const capped = (manager: WindowsJobManager, pid: number) => {
  const session = manager.hold(pid, { limits: LIMITS });
  if (session === undefined) throw new Error(`could not hold pid ${pid}`);
  sessions.push(session);
  // A failed assertion must not leave a multi-GiB allocation running until the suite ends.
  onTestFinished(() => session.end());
  return session;
};

const realManager = (warnings: Array<WindowsJobWarning> = []) =>
  makeWindowsJobManager({ onWarning: (warning) => warnings.push(warning) });

/** A handle the test keeps on a process it waits on; never one the manager owns. */
const watch = (pid: number) => {
  const handle = native!.openProcess(pid);
  if (handle === 0n) throw new Error(`cannot open pid ${pid}`);
  return handle;
};

const gone = (handle: bigint) => native!.hasExited(handle);

const tracked = (session: WindowsJobSession, pid: number) =>
  session.inspect().tracked.find((entry) => entry.pid === pid);

/** Which of the session's jobs Windows itself says holds the pid, once the manager tracks it. */
const adoptedJob = (session: WindowsJobSession, pid: number) => {
  const entry = tracked(session, pid);
  if (entry === undefined) return undefined;
  const handle = native!.openProcess(pid);
  if (handle === 0n) return undefined;
  try {
    const view = session.inspect();
    const jobs = entry.job === "main" ? [view.mainJob] : view.escapeJobs;
    return jobs.some((job) => native!.isProcessInJob(handle, job) === true) ? entry.job : undefined;
  } finally {
    native!.closeHandle(handle);
  }
};

/** Positive adoption confirmation before anything depends on it. */
const confirmAdopted = async (session: WindowsJobSession, pid: number) => {
  await expect.poll(() => adoptedJob(session, pid), POLL).toBeDefined();
  return adoptedJob(session, pid)!;
};

/** Committable memory left on the machine, from the OS's own count. */
const freeCommitBytes = () =>
  BigInt(
    NodeChildProcess.execFileSync(
      "powershell.exe",
      ["-NoProfile", "-Command", "(Get-CimInstance Win32_OperatingSystem).FreeVirtualMemory"],
      { encoding: "utf8" },
    ).trim(),
  ) * 1024n;

/**
 * The most a probe plan (`7168,9216`, `1024k,9216`) has committed at once, for `copies` probes
 * holding it together. A `k` step stays committed; any other step is released after it.
 */
function peakAttemptMiB(plan: string, copies = 1) {
  let kept = 0;
  let peak = 0;
  for (const step of plan.split(",")) {
    const mib = Number(step.replace(/k$/, ""));
    peak = Math.max(peak, kept + mib);
    if (step.endsWith("k")) kept += mib;
  }
  return peak * copies;
}

// Room left after the attempt, so a refusal can only come from the job and the PC stays usable.
const COMMIT_RESERVE_MIB = 4096n;

/** How much commit is missing to attempt `attemptMiB` with the reserve; 0n when there is room. */
function headroomShortfallMiB(freeBytes: bigint, attemptMiB: number) {
  const missing = BigInt(attemptMiB) + COMMIT_RESERVE_MIB - freeBytes / MiB;
  return missing > 0n ? missing : 0n;
}

const requireHeadroom = (attemptMiB: number) => {
  const free = freeCommitBytes();
  const missing = headroomShortfallMiB(free, attemptMiB);
  if (missing > 0n) {
    throw new Error(
      `not enough free system commit to run this check conclusively: ${free / MiB} MiB free, ${attemptMiB} MiB attempt plus ${COMMIT_RESERVE_MIB} MiB reserve needed`,
    );
  }
};

/** Ends a tree only while the handle this suite opened at launch says it still runs. */
const killTree = (pid: number, handle: bigint) => {
  // Without a handle the pid may already name someone else's process.
  if (handle === 0n || native!.hasExited(handle)) return;
  try {
    NodeChildProcess.execFileSync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], {
      stdio: "ignore",
    });
  } catch {}
};

interface ProcessRow {
  readonly pid: number;
  readonly ppid: number;
  readonly name: string;
}

const LIST_ADDRESS = 0x2c6_d6f2_1000n;

/** SYSTEM_BASICPROCESS_INFORMATION records as Windows 11 build 26200 writes them. */
const processList = (rows: ReadonlyArray<ProcessRow>) => {
  const sizes = rows.map(({ name }) => {
    const capacity = name === "" ? 0 : Math.ceil((name.length * 2 + 2) / 8) * 8;
    return { capacity, size: 48 + capacity };
  });
  const list = Buffer.alloc(sizes.reduce((total, { size }) => total + size, 0));
  let offset = 0;
  rows.forEach(({ pid, ppid, name }, index) => {
    const { capacity, size } = sizes[index]!;
    list.writeUInt32LE(index === rows.length - 1 ? 0 : size, offset);
    list.writeBigUInt64LE(BigInt(pid), offset + 8);
    list.writeBigUInt64LE(BigInt(ppid), offset + 16);
    list.writeUInt16LE(name.length * 2, offset + 32);
    list.writeUInt16LE(capacity, offset + 34);
    if (name !== "") list.writeBigUInt64LE(LIST_ADDRESS + BigInt(offset + 48), offset + 40);
    list.write(name, offset + 48, "utf16le");
    offset += size;
  });
  return list;
};

const PROCESS_ROWS: ReadonlyArray<ProcessRow> = [
  { pid: 4, ppid: 0, name: "System" },
  { pid: 9000, ppid: 4, name: "pwsh.exe" },
  { pid: 9001, ppid: 9000, name: "한글 node.exe" },
];
const SNAPSHOT_ROW: ProcessRow = { pid: 77, ppid: 4, name: "snapshot.exe" };
const LISTED = processList([{ pid: 0, ppid: 0, name: "" }, ...PROCESS_ROWS]);
/** The first record with a parent and a name, after the idle process and System. */
const PWSH = 48 + 64;

interface ListResponse {
  readonly status?: number;
  readonly list?: Buffer;
  /** The size reported back; the list's own by default. */
  readonly needed?: number;
}

/** An ffi-rs whose class 252 answers with `respond` and whose Toolhelp snapshot has one process. */
const fakeProcessBinding = (respond: (size: number) => ListResponse) => {
  const calls: Array<string> = [];
  function load<
    T extends FfiRs.FieldType,
    E = undefined,
    R extends boolean | undefined = undefined,
  >(call: FfiRs.FFIParams<T, E, R>): ReturnType<typeof FfiRs.load<T, E, R>>;
  function load(
    call: FfiRs.FFIParams<FfiRs.FieldType, boolean | undefined, boolean | undefined>,
  ): bigint | number | { value: number; errnoCode: number; errnoMessage: string } {
    calls.push(call.funcName);
    if (call.funcName === "NtQuerySystemInformation") {
      const [infoClass, buffer, size, returned] = call.paramsValue;
      expect(infoClass).toBe(252);
      if (!Buffer.isBuffer(buffer) || !Buffer.isBuffer(returned)) throw new Error("bad arguments");
      expect(size).toBe(buffer.length);
      const response = respond(buffer.length);
      const { status = 0, list = Buffer.alloc(0) } = response;
      returned.writeUInt32LE(response.needed ?? list.length);
      if (status === 0) list.copy(buffer);
      return status;
    }
    if (call.funcName === "CreateToolhelp32Snapshot") return 1n;
    if (call.funcName === "CloseHandle") return 1;
    const first = call.funcName === "Process32FirstW";
    const entry = call.paramsValue[1];
    if (first && Buffer.isBuffer(entry)) {
      entry.writeUInt32LE(SNAPSHOT_ROW.pid, 8);
      entry.writeUInt32LE(SNAPSHOT_ROW.ppid, 32);
      entry.write(`${SNAPSHOT_ROW.name}\0`, 44, "utf16le");
    }
    return { value: first ? 1 : 0, errnoCode: first ? 0 : 18, errnoMessage: "" };
  }
  const binding: typeof FfiRs = { ...FfiRs, load };
  const warnings: Array<unknown> = [];
  return {
    binding,
    warnings,
    count: (name: string) => calls.filter((call) => call === name).length,
    table: readWindowsProcessTableNative().pipe(
      Effect.provideService(NativeBinding, binding),
      Effect.provideService(HostProcess.Platform, "win32"),
      Effect.provideService(HostProcess.Architecture, "x64"),
      Effect.provide(Logger.layer([Logger.make(({ message }) => warnings.push(message))])),
    ),
  };
};

describe("Windows process list (modelled Win32)", () => {
  it.effect("grows its buffer when the list does not fit, then reuses it", () =>
    Effect.gen(function* () {
      let tooSmall: number | undefined;
      const fake = fakeProcessBinding((size) => {
        tooSmall ??= size;
        return size === tooSmall ? { status: 0xc0000004, needed: size + 8 } : { list: LISTED };
      });
      expect(yield* fake.table).toEqual(PROCESS_ROWS);
      expect(fake.count("NtQuerySystemInformation")).toBe(2);
      expect(readWindowsProcessParents(undefined, fake.binding)).toEqual(
        new Map(PROCESS_ROWS.map(({ pid, ppid }) => [pid, ppid])),
      );
      expect(fake.count("NtQuerySystemInformation")).toBe(3);
      expect(fake.count("CreateToolhelp32Snapshot")).toBe(0);
      expect(fake.warnings).toEqual([]);
    }),
  );

  const corrupt = (change: (list: Buffer) => void) => {
    const list = Buffer.from(LISTED);
    change(list);
    return list;
  };
  it.effect.each<[string, ListResponse]>([
    ["a size that never fits", { status: 0xc0000004 }],
    ["an empty list", {}],
    ["only the idle process", { list: processList([{ pid: 0, ppid: 0, name: "" }]) }],
    ["a truncated record", { list: LISTED.subarray(0, PWSH + 40) }],
    ["a next offset inside its own record", { list: corrupt((l) => l.writeUInt32LE(8, PWSH)) }],
    ["a next offset past the end", { list: corrupt((l) => l.writeUInt32LE(0xfffffff8, PWSH)) }],
    ["a pid wider than 32 bits", { list: corrupt((l) => l.writeUInt32LE(1, PWSH + 12)) }],
    ["an odd name length", { list: corrupt((l) => l.writeUInt16LE(15, PWSH + 32)) }],
    ["a name longer than its capacity", { list: corrupt((l) => l.writeUInt16LE(26, PWSH + 32)) }],
    [
      "a name running past its record",
      {
        list: corrupt((l) => {
          l.writeUInt16LE(400, PWSH + 32);
          l.writeUInt16LE(400, PWSH + 34);
        }),
      },
    ],
    [
      "a name stored elsewhere",
      { list: corrupt((l) => l.writeBigUInt64LE(LIST_ADDRESS, PWSH + 40)) },
    ],
  ])("uses the Toolhelp snapshot on %s", ([, response]) =>
    Effect.gen(function* () {
      expect(yield* fakeProcessBinding(() => response).table).toEqual([SNAPSHOT_ROW]);
    }),
  );

  it.effect("warns once a minute while the Toolhelp snapshot is in use", () =>
    Effect.gen(function* () {
      const fake = fakeProcessBinding(() => ({ status: 0xc0000022 }));
      yield* fake.table;
      yield* fake.table;
      expect(fake.warnings).toHaveLength(1);
      yield* TestClock.adjust("1 minute");
      yield* fake.table;
      expect(fake.warnings).toHaveLength(2);
      const reasons: Array<string> = [];
      expect(readWindowsProcessParents((reason) => reasons.push(reason), fake.binding)).toEqual(
        new Map([[SNAPSHOT_ROW.pid, SNAPSHOT_ROW.ppid]]),
      );
      expect(reasons).toEqual(["NTSTATUS 0xc0000022"]);
    }),
  );

  it.effect.each([
    { status: 0xc0000002, queries: 1 },
    { status: 0xc0000003, queries: 1 },
    { status: 0xc0000022, queries: 3 },
  ])(
    "after status $status asks for class 252 $queries time(s) in three reads",
    ({ status, queries }) =>
      Effect.gen(function* () {
        const fake = fakeProcessBinding(() => ({ status }));
        for (let read = 0; read < 3; read++) expect(yield* fake.table).toEqual([SNAPSHOT_ROW]);
        expect(fake.count("NtQuerySystemInformation")).toBe(queries);
        expect(fake.count("CreateToolhelp32Snapshot")).toBe(3);
      }),
  );
});

describe("multi-GiB check guard", () => {
  it("needs room for the whole attempted commit plus a reserve, so only the job can refuse it", () => {
    expect(peakAttemptMiB("7168,9216")).toBe(9216);
    expect(peakAttemptMiB("1024,9216")).toBe(9216);
    expect(peakAttemptMiB("1024k,9216")).toBe(10_240);
    expect(peakAttemptMiB("5632k", 3)).toBe(16_896);
    // Reproduced in review: 6 GiB free let a 9 GiB alias request run; 15.5 GiB let 16.5 GiB run.
    expect(headroomShortfallMiB(6144n * MiB, 9216)).toBeGreaterThan(0n);
    expect(headroomShortfallMiB(15_872n * MiB, 16_896)).toBeGreaterThan(0n);
    expect(headroomShortfallMiB(20_992n * MiB, 16_896)).toBe(0n);
  });
});

const SLEEPERS = ["direct", "nested", "py", "python"] as const;
const SINGLE_PLAN = "7168,9216";
const ALIAS_PLAN = "1024,9216";
// coordinator.py: three probes, each keeping 5.5 GiB.
const CHILD_PLAN = "5632k";
const expectedJob = (name: string) => (name === "py" || name === "python" ? "escape" : "main");

describe.runIf(onWindows)("Windows job limits (real Windows)", () => {
  beforeAll(() => {
    scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-winjob-"));
    NodeFS.writeFileSync(file("probe.py"), PROBE_PY);
    NodeFS.writeFileSync(file("coordinator.py"), COORDINATOR_PY);
    NodeFS.writeFileSync(file("stand-in.mjs"), STAND_IN_MJS);
    NodeFS.writeFileSync(file("churn.mjs"), CHURN_MJS);
    NodeFS.writeFileSync(file("fake-server.mjs"), FAKE_SERVER_MJS);
    // The interpreter itself, not an alias: what a direct child or nested shell would run.
    python = NodeChildProcess.execFileSync(
      "py",
      ["-I", "-c", "import sys; print(sys.executable)"],
      { encoding: "utf8" },
    ).trim();
  });

  afterAll(() => {
    for (const session of sessions) session.end();
    for (const [pid, handle] of spawned) {
      killTree(pid, handle);
      if (handle !== 0n) native!.closeHandle(handle);
    }
    if (scratch !== "") NodeFS.rmSync(scratch, { recursive: true, force: true });
  });

  it("never tree-kills a pid it could not pin with a handle", async () => {
    const child = launch(python, [
      "-I",
      file("probe.py"),
      file("unpinned.jsonl"),
      "-",
      "none",
      "60",
    ]);
    const handle = watch(child.pid!);
    killTree(child.pid!, 0n);
    // Long enough for a taskkill that did run to have ended the probe.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
    expect(gone(handle)).toBe(false);
    killTree(child.pid!, handle);
    await expect.poll(() => gone(handle), WITHIN_5S).toBe(true);
    native!.closeHandle(handle);
  });

  it("gives up waiting for its go file after its deadline, without allocating", async () => {
    const out = file("abandoned.jsonl");
    const child = launch(python, [
      "-I",
      file("probe.py"),
      out,
      file("abandoned.go"),
      "64",
      "0",
      "1",
    ]);
    const handle = watch(child.pid!);
    await expect.poll(() => gone(handle), WITHIN_5S).toBe(true);
    native!.closeHandle(handle);
    expect(reports(out).map((row) => row.event)).toEqual(["started", "abandoned"]);
  });

  it("pins the interpreter a probe reports and ends it when the test finishes", async () => {
    const out = file("pinned.jsonl");
    launch(python, ["-I", file("probe.py"), out, file("pinned.go"), "none", "60"]);
    const cleanups: Array<() => void> = [];
    const pid = await startedPid(out, (cleanup) => cleanups.push(cleanup));
    expect(spawned.get(pid)).toBeGreaterThan(0n);
    expect(cleanups).toHaveLength(1);
    const handle = watch(pid);
    for (const cleanup of cleanups) cleanup();
    await expect.poll(() => gone(handle), WITHIN_5S).toBe(true);
    native!.closeHandle(handle);
  });

  it("reads back kill-on-close with 8 GiB per process and 16 GiB per job", async () => {
    const stops: Array<WindowsJobStopDetails> = [];
    const manager = makeWindowsJobManager({ onStop: (details) => stops.push(details) });
    const child = launch(python, ["-I", file("probe.py"), file("limits.jsonl"), "-", "none", "60"]);
    const session = capped(manager, child.pid!);
    expect(native!.queryLimits(session.inspect().mainJob)).toMatchObject({
      flags: 0x2300,
      processMemoryLimit: 8192n * MiB,
      jobMemoryLimit: 16384n * MiB,
    });
    const handle = watch(child.pid!);
    session.end();
    await expect.poll(() => gone(handle), WITHIN_5S).toBe(true);
    native!.closeHandle(handle);
    expect(manager.polling()).toBe(false);
    expect(stops[0]).toMatchObject({ pid: child.pid, parent: process.pid, capped: true });
    expect(stops[0]?.started).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(stops[0]?.parentImage?.toLowerCase()).toContain("node");
    expect(stops[0]?.peakJobMiB).toBeGreaterThan(0);
  });

  it("nests an added process's own job in the capped job, and ending it spares the agent", async () => {
    const sleep = ["-e", "setInterval(() => {}, 1 << 30)"];
    const agent = launch(process.execPath, sleep).pid!;
    const session = capped(realManager(), agent);
    const server = launch(process.execPath, sleep).pid!;
    expect(session.add(server)).toBe(true);
    const own = windowsKillJob(server);
    if (own === undefined) throw new Error("the added process could not join a job of its own");
    onTestFinished(() => own.stop());
    expect(session.pids()).toEqual(expect.arrayContaining([agent, server]));
    expect(own.pids()).toContain(server);
    expect(own.pids()).not.toContain(agent);
    expect(adoptedJob(session, server)).toBe("main");

    own.stop();
    await expect.poll(() => gone(spawned.get(server)!), WITHIN_5S).toBe(true);
    expect(gone(spawned.get(agent)!)).toBe(false);
    session.end();
    await expect.poll(() => gone(spawned.get(agent)!), WITHIN_5S).toBe(true);
  });

  it.runIf(aliasesPresent)(
    "ends direct, nested and bare py/python sleepers after their shells die, sparing a sibling session",
    async () => {
      const manager = realManager();
      const dirA = NodeFS.mkdtempSync(file("a-"));
      const dirB = NodeFS.mkdtempSync(file("b-"));
      const standIn = file("stand-in.mjs");
      const a = launch(process.execPath, [standIn, dirA, python, file("probe.py"), "all"]);
      const one = capped(manager, a.pid!);
      const b = launch(process.execPath, [standIn, dirB, python, file("probe.py"), "single"]);
      const two = capped(manager, b.pid!);

      const pids = new Map<string, number>();
      for (const name of SLEEPERS) {
        pids.set(name, await startedPid(NodePath.join(dirA, `${name}.jsonl`)));
      }
      const siblingPid = await startedPid(NodePath.join(dirB, "direct.jsonl"));
      // The actual interpreters, confirmed in our jobs; the bare aliases in escape jobs.
      for (const name of SLEEPERS) {
        expect(await confirmAdopted(one, pids.get(name)!), name).toBe(expectedJob(name));
        const interpreter = reports(NodePath.join(dirA, `${name}.jsonl`))[0]!;
        expect(interpreter.exe?.toLowerCase()).toContain("pythoncore");
      }
      expect(await confirmAdopted(two, siblingPid)).toBe("main");

      const handles = new Map([...pids].map(([name, pid]) => [name, watch(pid)]));
      const sibling = watch(siblingPid);
      // manage_task("kill") ends only the launching shells.
      const shellPids = Object.values(
        JSON.parse(NodeFS.readFileSync(NodePath.join(dirA, "shells.json"), "utf8")) as Record<
          string,
          number
        >,
      );
      const shells = shellPids.map(watch);
      for (const pid of shellPids) process.kill(pid);
      await expect.poll(() => shells.every(gone), POLL).toBe(true);
      manager.pollNow();
      for (const [name, handle] of handles)
        expect(gone(handle), `${name} outlives its shell`).toBe(false);

      one.end();
      await expect.poll(() => [...handles.values()].every(gone), WITHIN_5S).toBe(true);
      expect(gone(sibling)).toBe(false);
      expect(manager.polling()).toBe(true);
      two.end();
      await expect.poll(() => gone(sibling), WITHIN_5S).toBe(true);
      expect(manager.polling()).toBe(false);
      for (const handle of [...handles.values(), ...shells, sibling]) native!.closeHandle(handle);
    },
  );

  it.runIf(aliasesPresent)(
    "kills main-job and adopted escape-job processes within 5 s when the server dies without ending them",
    async () => {
      const dir = NodeFS.mkdtempSync(file("crash-"));
      const moduleUrl = NodeURL.pathToFileURL(
        NodePath.join(import.meta.dirname, "windowsJob.ts"),
      ).href;
      const server = NodeChildProcess.spawn(
        process.execPath,
        [file("fake-server.mjs"), moduleUrl, file("stand-in.mjs"), dir, python, file("probe.py")],
        { stdio: ["ignore", "pipe", "inherit"], windowsHide: true },
      );
      remember(server.pid!);
      let latest: Array<{ pid: number; job: string }> = [];
      let held: { held: boolean; capped: boolean } | undefined;
      let buffered = "";
      server.stdout.setEncoding("utf8");
      server.stdout.on("data", (chunk: string) => {
        buffered += chunk;
        const lines = buffered.split("\n");
        buffered = lines.pop()!;
        for (const line of lines) {
          const message = JSON.parse(line) as {
            held?: boolean;
            capped?: boolean;
            tracked?: Array<{ pid: number; job: string }>;
          };
          if (message.tracked !== undefined) latest = message.tracked;
          if (message.held !== undefined) {
            held = { held: message.held, capped: message.capped === true };
          }
        }
      });
      const pids = new Map<string, number>();
      for (const name of SLEEPERS) {
        pids.set(name, await startedPid(NodePath.join(dir, `${name}.jsonl`)));
      }
      expect(held).toEqual({ held: true, capped: true });
      for (const name of SLEEPERS) {
        await expect
          .poll(() => latest.find((row) => row.pid === pids.get(name))?.job, POLL)
          .toBe(expectedJob(name));
      }
      const handles = [...pids.values()].map(watch);
      expect(handles.some(gone)).toBe(false);
      // The server dies with its job handles open: no TerminateJobObject runs.
      server.kill("SIGKILL");
      await expect.poll(() => handles.every(gone), WITHIN_5S).toBe(true);
      for (const handle of handles) native!.closeHandle(handle);
    },
  );

  it("leaves an independently started daemon alone across a capped session", async () => {
    const portFile = file("daemon.port");
    const daemon = launch(process.execPath, [
      "-e",
      `require("node:http").createServer((q, s) => { s.writeHead(q.url === "/api/health" ? 200 : 404); s.end("ok"); }).listen(0, "127.0.0.1", function () { require("node:fs").writeFileSync(${JSON.stringify(portFile)}, String(this.address().port)); });`,
    ]);
    const readPort = () => {
      try {
        return Number(NodeFS.readFileSync(portFile, "utf8")) || undefined;
      } catch {
        return undefined;
      }
    };
    await expect.poll(readPort, POLL).toBeDefined();
    const port = readPort()!;
    const health = () =>
      new Promise<number>((resolve) => {
        NodeHttp.get({ host: "127.0.0.1", port, path: "/api/health" }, (response) => {
          response.resume();
          resolve(response.statusCode ?? 0);
        }).on("error", () => resolve(0));
      });
    expect(await health()).toBe(200);
    const daemonHandle = watch(daemon.pid!);
    const manager = realManager();
    const dir = NodeFS.mkdtempSync(file("daemon-"));
    const standIn = launch(process.execPath, [
      file("stand-in.mjs"),
      dir,
      python,
      file("probe.py"),
      "single",
    ]);
    const session = capped(manager, standIn.pid!);
    await confirmAdopted(session, await startedPid(NodePath.join(dir, "direct.jsonl")));
    expect(native!.isProcessInJob(daemonHandle, session.inspect().mainJob)).toBe(false);
    expect(tracked(session, daemon.pid!)).toBeUndefined();
    session.end();
    await exited(standIn);
    expect(gone(daemonHandle)).toBe(false);
    expect(await health()).toBe(200);
    native!.closeHandle(daemonHandle);
  });

  it("keeps event-loop delay, RSS and handle counts bounded under churn and repeated sessions", async () => {
    const warnings: Array<WindowsJobWarning> = [];
    const manager = realManager(warnings);
    // Warm up the native bindings before taking a baseline.
    native!.processParents();
    const handlesBefore = native!.currentHandleCount()!;
    const rssBefore = process.memoryUsage.rss();
    const delay = NodePerfHooks.monitorEventLoopDelay({ resolution: 10 });
    delay.enable();
    const churners = [0, 1, 2].map(() => launch(process.execPath, [file("churn.mjs"), "6000"]));
    const churnSessions = churners.map((child) => capped(manager, child.pid!));
    await Promise.all(churners.map(exited));
    manager.pollNow();
    manager.pollNow();
    for (const session of churnSessions) session.end();
    expect(manager.polling()).toBe(false);
    for (let cycle = 0; cycle < 20; cycle++) {
      const child = launch(python, ["-I", "-c", "import time; time.sleep(30)"]);
      const session = capped(manager, child.pid!);
      manager.pollNow();
      session.end();
      await exited(child);
    }
    delay.disable();
    const handlesAfter = native!.currentHandleCount()!;
    const rssAfter = process.memoryUsage.rss();
    const p99 = delay.percentile(99) / 1e6;
    console.log(
      JSON.stringify({
        eventLoopDelayP99Ms: p99,
        eventLoopDelayMaxMs: delay.max / 1e6,
        handlesBefore,
        handlesAfter,
        rssGrowthMiB: (rssAfter - rssBefore) / 2 ** 20,
        warnings: warnings.map((warning) => warning.message),
      }),
    );
    expect(p99).toBeLessThan(150);
    expect(handlesAfter - handlesBefore).toBeLessThan(64);
    expect(rssAfter - rssBefore).toBeLessThan(128 * 2 ** 20);
    expect(manager.polling()).toBe(false);
  });

  it("leaks neither memory nor handles over a thousand process snapshots", () => {
    native!.processParents();
    const handlesBefore = native!.currentHandleCount()!;
    const rssBefore = process.memoryUsage.rss();
    let rows = 0;
    for (let index = 0; index < 1_000; index++) rows = native!.processParents()?.size ?? 0;
    const rssGrowth = process.memoryUsage.rss() - rssBefore;
    console.log(JSON.stringify({ rows, rssGrowthMiB: rssGrowth / 2 ** 20 }));
    expect(rows).toBeGreaterThan(10);
    expect(rssGrowth).toBeLessThan(64 * 2 ** 20);
    expect(native!.currentHandleCount()! - handlesBefore).toBeLessThan(8);
  });

  describe.runIf(heavy)("multi-GiB commit (T3_WINDOWS_JOB_HEAVY_TESTS=1)", () => {
    it("refuses one contained process more than 8 GiB while 7 GiB succeeds", async () => {
      requireHeadroom(peakAttemptMiB(SINGLE_PLAN));
      const manager = realManager();
      const out = file("single.jsonl");
      const go = file("single.go");
      const child = launch(python, ["-I", file("probe.py"), out, go, SINGLE_PLAN, "60"]);
      const session = capped(manager, child.pid!);
      const pid = await startedPid(out);
      expect(await confirmAdopted(session, pid)).toBe("main");
      NodeFS.writeFileSync(go, "");
      await finished(out);
      expect(
        reports(out)
          .filter((row) => row.event === "commit")
          .map((row) => [row.mib, row.ok]),
      ).toEqual([
        [7168, true],
        [9216, false],
      ]);
      // The refused process is still running, and so is this test's process.
      expect(child.exitCode).toBeNull();
      session.end();
    });

    it("refuses the third 5.5 GiB child once the job passes 16 GiB", async () => {
      requireHeadroom(peakAttemptMiB(CHILD_PLAN, 3));
      const manager = realManager();
      const dir = NodeFS.mkdtempSync(file("three-"));
      const go = NodePath.join(dir, "go");
      const coordinator = launch(python, [
        "-I",
        file("coordinator.py"),
        python,
        file("probe.py"),
        dir,
        go,
      ]);
      const session = capped(manager, coordinator.pid!);
      expect(await confirmAdopted(session, coordinator.pid!)).toBe("main");
      NodeFS.writeFileSync(go, "");
      const results = [];
      for (let index = 0; index < 3; index++) {
        const out = NodePath.join(dir, `child${index}.jsonl`);
        await finished(out);
        const commit = reports(out).find((row) => row.event === "commit")!;
        results.push(commit.ok);
        expect(await confirmAdopted(session, commit.pid)).toBe("main");
      }
      expect(results).toEqual([true, true, false]);
      expect(coordinator.exitCode).toBeNull();
      // Windows counts the refused request in the peak before rolling it back.
      const peak = native!.queryLimits(session.inspect().mainJob)!;
      console.log(JSON.stringify({ peakJobMiB: Number(peak.peakJobMemoryUsed / MiB) }));
      session.end();
    });

    it.runIf(aliasesPresent).each(["py", "python"])(
      "refuses a confirmed-adopted bare %s interpreter more than 8 GiB",
      async (alias) => {
        requireHeadroom(peakAttemptMiB(ALIAS_PLAN));
        const manager = realManager();
        const out = file(`alias-${alias}.jsonl`);
        const go = file(`alias-${alias}.go`);
        const shell = launch("powershell.exe", [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `${alias} -I '${file("probe.py")}' '${out}' '${go}' '${ALIAS_PLAN}' 60`,
        ]);
        const session = capped(manager, shell.pid!);
        const pid = await startedPid(out);
        expect(await confirmAdopted(session, pid)).toBe("escape");
        NodeFS.writeFileSync(go, "");
        await finished(out);
        expect(
          reports(out)
            .filter((row) => row.event === "commit")
            .map((row) => [row.mib, row.ok]),
        ).toEqual([
          [1024, true],
          [9216, false],
        ]);
        expect(shell.exitCode).toBeNull();
        session.end();
      },
    );

    it("runs a real apps/server typecheck inside the capped job", async () => {
      requireHeadroom(8_192);
      const manager = realManager();
      const serverDir = NodePath.resolve(import.meta.dirname, "..", "..");
      const tsgo = NodePath.resolve(
        serverDir,
        "..",
        "..",
        "node_modules",
        "@effect",
        "tsgo",
        "dist",
        "effect-tsgo.cjs",
      );
      const child = NodeChildProcess.spawn(process.execPath, [tsgo, "tsrs", "--noEmit"], {
        cwd: serverDir,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      remember(child.pid!);
      const session = capped(manager, child.pid!);
      let output = "";
      child.stdout.on("data", (chunk) => (output += chunk));
      child.stderr.on("data", (chunk) => (output += chunk));
      const code = await exited(child);
      const peak = native!.queryLimits(session.inspect().mainJob)!;
      console.log(
        JSON.stringify({
          typecheckExit: code,
          peakProcessMiB: Number(peak.peakProcessMemoryUsed / MiB),
          peakJobMiB: Number(peak.peakJobMemoryUsed / MiB),
          errors: output.split("\n").filter((line) => / error TS/.test(line)),
        }),
      );
      expect(code).toBe(0);
      expect(peak.flags).toBe(0x2300);
      expect(peak.peakJobMemoryUsed).toBeGreaterThan(256n * MiB);
      session.end();
    });
  });
});
