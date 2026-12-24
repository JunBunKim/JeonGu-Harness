import { useAtom, useAtomValue } from "@effect/atom-react";
import { readWorkflowQuestion } from "@t3tools/client-runtime/workflows";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { WorkflowOpenQuestion } from "@t3tools/contracts/workflow";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import { useEffect } from "react";
import { useStableCallback } from "../../hooks/useStableCallback";
import { randomUUID } from "../../lib/utils";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { environmentSession, useEnvironmentSessionId } from "../../state/session";
import {
  projectFileComparisonKey,
  useSavedProjectFileRevisions,
  useSavedProjectFileTimestamps,
  useUnsavedProjectFileKeys,
} from "../files/projectFilesQueryState";
import { hasPendingReviewFiles, reviewFilesSaveToken } from "./ReviewFilePanel";
import { parseReviewCardData, type ReviewCardData } from "./reviewCard.logic";

// Old hosts reissue the session object on refresh. Never put a credential in a key.
export type LegacySession = { key: string; matches: (value: unknown) => boolean } | null;
export const legacySessionAtom = Atom.family((id: EnvironmentId | null) =>
  Atom.readable((get): LegacySession => {
    if (id === null) return null;
    const previous = Option.getOrNull(get.self<LegacySession>());
    const prepared = Option.getOrNull(get(environmentSession.preparedConnectionValueAtom(id)));
    if (!prepared) return previous;
    const grant = prepared.httpAuthorization;
    const identity =
      grant?._tag === "Bearer" ? grant.token : (grant?.accessToken ?? prepared.target);
    if (previous?.matches(identity)) return previous;
    return { key: randomUUID(), matches: (value) => value === identity };
  }),
);

type Snapshot = WorkflowOpenQuestion | number | null;
type Observation =
  | { kind: "blocked" }
  | { kind: "observed"; hash: string; saves: number }
  | { kind: "refresh"; hash: string; saves: number; previous: Snapshot };
const reviewObservationsAtom = Atom.family((session: string | object) => {
  const notes = Atom.make<ReadonlyMap<string, Observation>>(new Map());
  return typeof session === "string" ? Atom.keepAlive(notes) : notes;
});
const keyOf = (q: WorkflowOpenQuestion) => JSON.stringify([q.runId, q.name, q.askedAt, q.askingId]);

function savedSinceAsk(
  timestamps: ReadonlyMap<string, number>,
  environmentId: EnvironmentId,
  review: ReviewCardData,
  askedAt: string,
) {
  // The browser and host clocks may disagree. An unparseable asking has no safe cutoff.
  const cutoff = Date.parse(askedAt) - 60_000;
  const saved = (path: string) => {
    const at = timestamps.get(projectFileComparisonKey(environmentId, review.projectRoot, path));
    return at !== undefined && (Number.isNaN(cutoff) || at >= cutoff);
  };
  return (
    review.items.some(
      (i) => (i.pathSafe && saved(i.path)) || (i.beforeSafe && i.before && saved(i.before)),
    ) || review.pinnedInputs.some((i) => i.pathSafe && saved(i.path))
  );
}

const liveSnapshot = (q: WorkflowOpenQuestion) => q;
export function useReviewCoverageTracker(
  environmentId: EnvironmentId,
  questions: readonly WorkflowOpenQuestion[],
  snapshot: (q: WorkflowOpenQuestion) => Snapshot = liveSnapshot,
) {
  const sessionId = useEnvironmentSessionId(environmentId);
  const legacy = useAtomValue(legacySessionAtom(sessionId ? null : environmentId));
  const session = sessionId
    ? JSON.stringify([environmentId, sessionId])
    : (legacy ?? environmentSession.sessionStateAtom(environmentId));
  const [observed, setObserved] = useAtom(reviewObservationsAtom(session));
  const revisions = useSavedProjectFileRevisions();
  const timestamps = useSavedProjectFileTimestamps();
  const unsaved = useUnsavedProjectFileKeys();
  const pending = (card: ReviewCardData | null) =>
    hasPendingReviewFiles(unsaved, environmentId, card);
  const token = (card: ReviewCardData) => reviewFilesSaveToken(revisions, environmentId, card);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- synchronize all server revisions with the shared session registry
  useEffect(() => {
    setObserved((current) => {
      let next: Map<string, Observation> | undefined;
      for (const q of questions) {
        const hash = readWorkflowQuestion(q).revisionHash;
        if (!hash) continue;
        const key = keyOf(q);
        const prior = current.get(key);
        if (prior?.kind === "blocked" || (prior?.kind === "observed" && prior.hash === hash))
          continue;
        if (prior?.kind === "refresh") {
          const fresh = snapshot(q);
          if (prior.hash !== hash || fresh === null || fresh === prior.previous) continue;
        }
        const card = parseReviewCardData(q.request);
        if (!card) continue;
        const saves = token(card);
        if (prior && (prior.saves !== saves || (prior.kind === "refresh" && pending(card))))
          continue;
        const stale =
          !prior && saves > 0 && savedSinceAsk(timestamps, environmentId, card, q.askedAt);
        if (!next) next = new Map(current);
        next.set(key, { kind: "observed", hash, saves: stale ? 0 : saves });
      }
      return next ?? current;
    });
  }, [questions, snapshot, timestamps, environmentId, pending, token, setObserved]);

  const isReviewCoverageInvalidated = (q: WorkflowOpenQuestion, card: ReviewCardData) => {
    const last = observed.get(keyOf(q));
    return (
      last?.kind !== "observed" ||
      last.hash !== readWorkflowQuestion(q).revisionHash ||
      last.saves !== token(card) ||
      pending(card)
    );
  };
  const block = (q: WorkflowOpenQuestion) => {
    const marker = { kind: "blocked" } as const;
    setObserved((current) => new Map(current).set(keyOf(q), marker));
    return marker;
  };
  const latestSnapshot = useStableCallback((q: WorkflowOpenQuestion) =>
    snapshot(questions.find((other) => keyOf(other) === keyOf(q)) ?? q),
  );
  const startRehash = (q: WorkflowOpenQuestion, card: ReviewCardData) => {
    const marker = block(q);
    const key = keyOf(q);
    const saves = token(card);
    return (hash: string) => {
      const previous = latestSnapshot(q) ?? snapshot(q);
      setObserved((current) =>
        current.get(key) === marker
          ? new Map(current).set(key, { kind: "refresh", hash, saves, previous })
          : current,
      );
    };
  };
  return { isReviewCoverageInvalidated, pending, block, startRehash };
}

export function useLiveReviewCoverage(environmentId: EnvironmentId) {
  const live = useEnvironmentQuery(serverEnvironment.workflowsLive({ environmentId, input: {} }));
  return useReviewCoverageTracker(environmentId, live.data?.questions ?? []);
}
