import type { HostDiskSnapshot, HostResourcesSnapshot } from "@t3tools/contracts/resourceTelemetry";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { deadlineStore } from "./clock.ts";
import { EnvironmentRpcUnavailableError, isLostTransportCause } from "./rpc/client.ts";

export const percentOf = (fraction: number) => Math.round(Math.max(0, Math.min(1, fraction)) * 100);

const percentUsed = (used: number, total: number) => (total > 0 ? percentOf(used / total) : 0);

const WINDOWS_DRIVE_ROOT = /^([A-Za-z]):\\?$/;

function formatHostDiskName(disk: Pick<HostDiskSnapshot, "mount" | "label">): string {
  const driveMatch = WINDOWS_DRIVE_ROOT.exec(disk.mount);
  if (driveMatch) {
    const drive = `${driveMatch[1]!.toUpperCase()}:`;
    return disk.label ? `${disk.label} (${drive})` : drive;
  }
  return disk.label ?? disk.mount;
}

interface DiskUsage {
  readonly freeBytes: number;
  readonly usedBytes: number;
  readonly totalBytes: number;
  readonly usedPercent: number;
}

interface HostDiskEntry extends DiskUsage {
  readonly mount: string;
  readonly displayName: string;
  readonly isT3Storage: boolean;
}

export interface HostStorageSummary {
  readonly primary: DiskUsage;
  readonly primarySource: "t3" | "disks";
  /** All mounted local disks reported by the server, sorted with T3 storage first. */
  readonly disks: ReadonlyArray<HostDiskEntry>;
  readonly combined: DiskUsage | null;
}

export function summarizeHostStorage(
  snapshot: Pick<HostResourcesSnapshot, "diskFreeBytes" | "diskTotalBytes" | "disks">,
): HostStorageSummary | null {
  const disks: Array<HostDiskEntry> = [];
  let wslDriveCount = 0;
  let totalAllBytes = 0;
  let freeAllBytes = 0;
  for (const entry of snapshot.disks ?? []) {
    if (entry.totalBytes <= 0) continue;
    if (entry.isWslDrive) wslDriveCount++;
    const freeBytes = Math.min(entry.totalBytes, Math.max(0, entry.freeBytes));
    const usedBytes = entry.totalBytes - freeBytes;
    totalAllBytes += entry.totalBytes;
    freeAllBytes += freeBytes;
    disks.push({
      mount: entry.mount,
      displayName: formatHostDiskName(entry),
      freeBytes,
      usedBytes,
      totalBytes: entry.totalBytes,
      usedPercent: percentUsed(usedBytes, entry.totalBytes),
      isT3Storage: entry.isT3Storage === true,
    });
  }
  const usedAllBytes = Math.max(0, totalAllBytes - freeAllBytes);
  // A Windows drive can contain the WSL virtual disk. Mount data cannot tell us which one.
  const mixed = wslDriveCount > 0 && wslDriveCount < disks.length;
  const combined = mixed
    ? null
    : {
        freeBytes: freeAllBytes,
        usedBytes: usedAllBytes,
        totalBytes: totalAllBytes,
        usedPercent: percentUsed(usedAllBytes, totalAllBytes),
      };

  const diskFree = snapshot.diskFreeBytes ?? null;
  const diskTotal = snapshot.diskTotalBytes ?? null;
  if (diskFree !== null && diskTotal !== null && diskTotal > 0) {
    const primaryFree = Math.min(diskTotal, Math.max(0, diskFree));
    const primaryUsed = diskTotal - primaryFree;
    return {
      primary: {
        freeBytes: primaryFree,
        usedBytes: primaryUsed,
        totalBytes: diskTotal,
        usedPercent: percentUsed(primaryUsed, diskTotal),
      },
      primarySource: "t3",
      disks,
      combined,
    };
  }

  if (disks.length > 0 && totalAllBytes > 0) {
    return {
      primary: combined ?? disks[0]!,
      primarySource: "disks",
      disks,
      combined,
    };
  }

  return null;
}

export interface HostResourcesReading {
  readonly snapshot: HostResourcesSnapshot;
  /** The machine stopped answering, and this is the last sample it sent. */
  readonly stale: boolean;
}

type HostResourcesResult = AsyncResult.AsyncResult<HostResourcesSnapshot, unknown>;
type HostResourcesSample = AsyncResult.Success<HostResourcesSnapshot, unknown>;

interface HostResourcesReadingState {
  readonly reading: HostResourcesReading | null;
  /** The latest sample once it was hidden. Only a newer sample shows a reading again. */
  readonly retired: HostResourcesSample | null;
  /** When a stale reading has to be hidden, in client epoch ms, and the sample it shows. */
  readonly expiry: { readonly at: number; readonly sample: HostResourcesSample } | null;
}

const STALE_READING_MAX_AGE_MS = 60_000;

const isEnvironmentRpcUnavailable = Schema.is(EnvironmentRpcUnavailableError);

/** The machine did not answer in time. Every other failure is an answer, such as a refusal. */
const isTransientCause = (cause: Cause.Cause<unknown>) =>
  cause.reasons.length > 0 &&
  cause.reasons.every(
    (reason) =>
      isLostTransportCause(Cause.fromReasons([reason])) ||
      (reason._tag === "Fail" &&
        (Cause.isTimeoutError(reason.error) || isEnvironmentRpcUnavailable(reason.error))),
  );

const hideHostResourcesSample = (sample: HostResourcesSample): HostResourcesReadingState => ({
  reading: null,
  retired: sample,
  expiry: null,
});

function nextHostResourcesReading(
  retired: HostResourcesSample | null,
  result: HostResourcesResult,
  connected: boolean,
): HostResourcesReadingState {
  const latest =
    result._tag === "Success"
      ? result
      : result._tag === "Failure"
        ? Option.getOrNull(result.previousSuccess)
        : null;
  if (latest === null) return { reading: null, retired, expiry: null };
  const hidden = hideHostResourcesSample(latest);
  // Compared by content: a refetch copies the result, and an equal answer reuses the old snapshot.
  const isRetired = latest.timestamp === retired?.timestamp && latest.value === retired.value;
  if (!connected || isRetired) return hidden;
  if (result._tag !== "Failure") {
    return { reading: { snapshot: latest.value, stale: false }, retired: null, expiry: null };
  }
  // `timestamp` is this client's clock; the snapshot's `sampledAt` is the host's, which can be off.
  const expiry = { at: latest.timestamp + STALE_READING_MAX_AGE_MS + 1, sample: latest };
  if (!isTransientCause(result.cause)) return hidden;
  return { reading: { snapshot: latest.value, stale: true }, retired: null, expiry };
}

/**
 * What to show of a polled machine: its live sample, or its last one marked stale while the
 * machine is slow to answer. A reading never outlives its connection.
 */
export function createHostResourcesReadingAtom(options: {
  readonly resultAtom: Atom.Atom<HostResourcesResult>;
  readonly connectedAtom: Atom.Atom<boolean>;
}): Atom.Atom<HostResourcesReading | null> {
  const stateAtom = Atom.make((get): HostResourcesReadingState => {
    const previous = Option.getOrNull(get.self<HostResourcesReadingState>());
    // Read first, so a new connection is seen before the answer it lets through.
    const connected = get(options.connectedAtom);
    const state = nextHostResourcesReading(
      previous?.retired ?? null,
      get(options.resultAtom),
      connected,
    );
    if (state.expiry === null) return state;
    const deadline = deadlineStore(state.expiry.at);
    const unsubscribe = deadline.subscribe(() => get.refreshSelf());
    // Asked after subscribing: a deadline that passed on the way here never notifies.
    if (deadline.getSnapshot()) {
      unsubscribe();
      return hideHostResourcesSample(state.expiry.sample);
    }
    get.addFinalizer(unsubscribe);
    return state;
  }).pipe(Atom.setIdleTTL(0));
  return Atom.make((get) => get(stateAtom).reading).pipe(Atom.setIdleTTL(0));
}
