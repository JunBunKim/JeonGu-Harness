import { toServerClock } from "@t3tools/client-runtime/clock";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { shellSnapshotSequence } from "@t3tools/client-runtime/state/shell";
import { threadFamilyRead } from "@t3tools/client-runtime/state/threads";
import type { WorkFamily, WorkSessionPort } from "@t3tools/client-runtime/work/session";
import type { ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { appAtomRegistry, subscribeAtomChanges } from "../rpc/atomRegistry";
import { orchestrationEnvironment } from "./orchestration";
import { environmentPresentations } from "./presentation";
import { environmentShell } from "./shell";
import { environmentThreadDetails, environmentThreadShells, threadFamilies } from "./threads";

const outputKey = (ref: ScopedThreadRef, itemId: TurnItemId) =>
  JSON.stringify([ref.environmentId, ref.threadId, itemId]);

const openCommandOutputsAtom = Atom.make<ReadonlySet<string>>(new Set<string>()).pipe(
  Atom.keepAlive,
  Atom.withLabel("web-open-command-outputs"),
);

const openCommandOutputAtomFamily = Atom.family((key: string) =>
  Atom.make((get) => {
    const { registry } = get;
    registry.set(openCommandOutputsAtom, new Set(registry.get(openCommandOutputsAtom)).add(key));
    get.addFinalizer(() => {
      const next = new Set(registry.get(openCommandOutputsAtom));
      next.delete(key);
      registry.set(openCommandOutputsAtom, next);
    });
    return null;
  }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`web-open-command-output:${key}`)),
);

/** Mounted by an expanded command row, so Work can tell which outputs the user has open. */
export const openCommandOutputAtom = (ref: ScopedThreadRef, itemId: TurnItemId) =>
  openCommandOutputAtomFamily(outputKey(ref, itemId));

/** The row's own stream while its row is open. Reading this never opens one or keeps one open. */
const listenedCommandOutputAtomFamily = Atom.family((key: string) => {
  const [environmentId, threadId, itemId] = JSON.parse(key) as [
    ScopedThreadRef["environmentId"],
    ThreadId,
    TurnItemId,
  ];
  const outputAtom = orchestrationEnvironment.v2.commandOutput({
    environmentId,
    input: { threadId, itemId },
  });
  return Atom.make((get) => (get(openCommandOutputsAtom).has(key) ? get(outputAtom) : null)).pipe(
    Atom.setIdleTTL(0),
    Atom.withLabel(`web-listened-command-output:${key}`),
  );
});

const NO_SHELLS: ReadonlyArray<OrchestrationV2ThreadShell> = [];
const NOTHING_HIDDEN = () => false;

/** Work's only way to the app's state. Every watch joins a stream or read the app already shares. */
export function createWorkPort(
  threadRef: ScopedThreadRef,
  /** The window that shows the panel; a pop-out has its own. */
  view: Window,
  options: Pick<WorkSessionPort, "announce" | "resolve">,
): WorkSessionPort {
  const { environmentId, threadId } = threadRef;
  const refOf = (id: ThreadId) => scopeThreadRef(environmentId, id);
  const watchAll =
    (atoms: ReadonlyArray<Atom.Atom<unknown>>) =>
    (onChange: () => void): (() => void) => {
      const releases = atoms.map((atom) => subscribeAtomChanges(atom, onChange));
      return () => {
        for (const release of releases) release();
      };
    };
  const phaseAtom = environmentPresentations.connectionPhaseAtom(environmentId);
  const shellAtom = environmentThreadShells.quietThreadShellAtom(threadRef);
  const descendantsAtom = environmentThreadShells.descendantSubagentsAtom(threadRef);
  const familyAtom = threadFamilies.familyAtom(environmentId, threadId);
  const hiddenAtom = environmentThreadShells.hiddenThreadKeysAtom;
  let hidden: ReadonlySet<string> | null = null;
  let isHidden: (id: ThreadId) => boolean = NOTHING_HIDDEN;

  return {
    ...options,
    environmentId,
    threadId,
    watchConnection: watchAll([phaseAtom]),
    isConnected: () => appAtomRegistry.get(phaseAtom) === "connected",
    watchVisibility: (onChange) => {
      view.document.addEventListener("visibilitychange", onChange);
      return () => view.document.removeEventListener("visibilitychange", onChange);
    },
    isVisible: () => view.document.visibilityState !== "hidden",
    watchThread: (id, onChange) =>
      watchAll([
        environmentThreadDetails.quietThreadAtom(refOf(id)),
        environmentThreadDetails.statusAtom(refOf(id)),
        environmentThreadDetails.errorOptionAtom(refOf(id)),
        environmentThreadDetails.historyAtom(refOf(id)),
      ])(onChange),
    readThread: (id) => {
      const state = appAtomRegistry.get(environmentThreadDetails.stateAtom(refOf(id)));
      return {
        structure:
          appAtomRegistry.get(environmentThreadDetails.quietThreadAtom(refOf(id)))?.projection ??
          null,
        projection: Option.getOrNull(state.data),
        status: state.status,
        failed: Option.isSome(state.error),
        sequence: state.sequence,
        history: state.history,
      };
    },
    watchSummaries: watchAll([
      shellAtom,
      descendantsAtom,
      environmentShell.statusAtom(environmentId),
      hiddenAtom,
    ]),
    readSummaries: () => {
      const hiddenKeys = appAtomRegistry.get(hiddenAtom);
      if (hiddenKeys !== hidden) {
        hidden = hiddenKeys;
        isHidden =
          hiddenKeys.size === 0 ? NOTHING_HIDDEN : (id) => hiddenKeys.has(threadKey(refOf(id)));
      }
      const shell = appAtomRegistry.get(environmentShell.stateValueAtom(environmentId));
      return {
        leadShell: appAtomRegistry.get(shellAtom)?.source ?? null,
        descendants: appAtomRegistry.get(descendantsAtom),
        sequence: shellSnapshotSequence(shell) ?? 0,
        live: shell.status === "live",
        isHidden,
      };
    },
    openFamily: (onChange) => {
      const releaseRows = threadFamilies.mount(appAtomRegistry, environmentId, threadId);
      const releaseRead = subscribeAtomChanges(familyAtom, onChange);
      return () => {
        releaseRead();
        releaseRows();
      };
    },
    readFamily: (): WorkFamily => {
      const result = appAtomRegistry.get(familyAtom);
      const read = threadFamilyRead(result);
      return {
        read,
        threads:
          read === "settled" && AsyncResult.isSuccess(result) ? result.value.threads : NO_SHELLS,
      };
    },
    watchCommandOutput: (id, itemId, onChange) =>
      subscribeAtomChanges(listenedCommandOutputAtomFamily(outputKey(refOf(id), itemId)), onChange),
    readCommandOutput: (id, itemId) => {
      const result = appAtomRegistry.get(
        listenedCommandOutputAtomFamily(outputKey(refOf(id), itemId)),
      );
      // An open stream waits for as long as it runs, so having a value is what says it arrived.
      const output = result !== null && AsyncResult.isSuccess(result) ? result.value : null;
      return { following: output?.running === true, text: output?.output.text ?? "" };
    },
    hostNowMs: () => toServerClock(environmentId, Date.now()),
    monotonicMs: () => performance.now(),
    wait: (ms, run) => {
      // oxlint-disable-next-line t3code/no-imperative-timers-in-web -- the session's one clock for ages and missed updates, held only while Work is open
      const timer = setTimeout(run, ms);
      return () => clearTimeout(timer);
    },
  };
}

/** Reads the lead's family again after a failed read, when the viewer asks. */
export const retryWorkFamily = ({ environmentId, threadId }: ScopedThreadRef) =>
  threadFamilies.refresh(appAtomRegistry, environmentId, threadId);
