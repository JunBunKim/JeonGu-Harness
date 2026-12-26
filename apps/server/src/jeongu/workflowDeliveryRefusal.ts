// oxlint-disable effecttsgo/node-builtin-import -- finds the journal an interrupted delivery left in the staging folder.
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";
import type { WorkflowReviewCardData } from "@t3tools/contracts/workflow";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { type InRun, RunContext, step } from "../workflows/workflow.ts";
import {
  DELIVERY_OFF,
  DELIVERY_UNREAD,
  deliveryHadFailed,
  deliveryNotUndone,
  deliveryOff,
} from "./workflowDeliveryReason.ts";
import { hashFileStreaming } from "./workflowReview.ts";
import { stagingFsInternals as S } from "./workflowStagingFs.ts";
import * as C from "./workflowStagingPromoteCore.ts";
import * as Ops from "./workflowStagingPromoteOps.ts";

type Settled = { ok: true; value: C.PromoteResult } | { ok: false; code: string; subject: string };
const refused = (subject: string): Settled => ({ ok: false, code: DELIVERY_OFF, subject });
const RETRY =
  "JeonGu could not read or move a file while undoing a delivery that was cut off part-way. Resume to try again";

/** A file's hash; null when nothing readable is there. Fails only when a later try may read it. */
const hashAt = async (r: string, rel: string) => {
  try {
    if (!C.isReg(await Ops.lstatIn(r, rel))) return null;
    return await hashFileStreaming(await S.walk(r, rel, "fopt"));
  } catch (e) {
    if (C.canRetry(e)) throw e;
    return null;
  }
};

/** The files whose original nothing proves: no hash was kept, or the backup is gone or differs. */
const unproven = async (
  r: string,
  wal: C.PromoteWal,
  { touched, partial }: Awaited<ReturnType<typeof Ops.inspectActiveWal>>,
) => {
  const found: C.PromoteTarget[] = [];
  // Files were placed in order, so only the first one not begun can have lost its original unseen.
  let next = true;
  for (const t of wal.entries) {
    const hit = touched.find(([entry]) => entry === t);
    const began = Boolean(hit || (!t.noop && (t.st || t.own)));
    const blocked = partial.includes(t.d);
    const now: string | null = next && !began && !t.noop && !blocked ? await hashAt(r, t.d) : null;
    if (typeof t.exp === "string") {
      const backup = hit?.[2] && !blocked ? await hashAt(r, hit[2]) : null;
      if (hit && backup !== t.exp) found.push(t);
    } else if (t.exp === undefined && (began || (next && !t.noop && now === null))) found.push(t);
    next &&= Boolean(t.noop || t.st === 2 || (now !== null && now === t.h));
  }
  return found;
};

type DeliveryInput = {
  readonly projectRoot: string;
  readonly runId?: string;
  readonly stepName?: string;
  readonly review: WorkflowReviewCardData;
  readonly approvedRevisionHash: string;
  readonly targets?: readonly { readonly stagedPath: string; readonly targetPath: string }[];
};

/** Whether a finished delivery is the one asked for: the same approval, of the same files. */
const isAsked = (id: string, wal: C.PromoteWal, input: DeliveryInput) => {
  if (wal.done?.revisionHash !== input.approvedRevisionHash.trim()) return false;
  try {
    return Ops.sameTargets(wal.entries, C.resolvePromoteTargets(id, input.review, input.targets));
  } catch {
    return false;
  }
};

/** Puts back what a delivery cut off by a restart had moved. It never places a draft's file. */
const undoInterrupted = async (
  r: string,
  id: string,
  stepName: string,
  input: DeliveryInput,
): Promise<Settled> => {
  const stageAbs = await S.walk(r, `${S.STAGING}/${id}`, "dreq");
  const key = NodeCrypto.createHash("sha256").update(stepName).digest("hex").slice(0, 12);
  const walAbs = NodePath.join(stageAbs, `.promote-${key}.json`);
  const wal = await C.readPromoteWal(walAbs, id, stepName);
  // Every file was in place and only the step's own record was cut off, so it says what happened.
  if (wal?.done && isAsked(id, wal, input)) {
    await Ops.cleanSnapsBestEffort(stageAbs, wal.entries);
    return { ok: true, value: wal.done };
  }
  if (!wal || wal.done || wal.rolledBack || wal.failed?.[0] === "REVISION_MISMATCH") {
    return refused(deliveryOff(id));
  }
  const intent = { meta: wal.meta, entries: wal.entries };
  const seen = await Ops.inspectActiveWal(r, stageAbs, intent, { readOnly: true });
  const { touched, partial } = seen;
  const unsure = await unproven(r, intent, seen);
  const proven = touched.filter(([t]) => !unsure.includes(t));
  // By file, where its original was found, which the backup it was meant for must not hide.
  const left = new Map<string, string[]>(unsure.map(({ d }) => [d, []]));
  for (const rel of partial) {
    const kept = wal.entries.find(({ d }) => {
      const backups = [`${wal.meta[4]}/${d}`, Ops.recBakRel(wal.meta[4], d)];
      return rel === d || backups.some((b) => rel === b || rel === C.backupHoldRel(b));
    });
    const at = left.get(kept?.d ?? rel) ?? [];
    if (kept && rel !== kept.d) at.push(rel);
    left.set(kept?.d ?? rel, at);
  }
  if (!proven.length && !left.size) return refused(deliveryOff(id));
  const why = left.size
    ? S.teamErr(
        "ROLLBACK_INCOMPLETE",
        [...left]
          .map(([d, at]) => `${d} (any original is ${at.join(" or ") || `${wal.meta[4]}/${d}`})`)
          .join(", "),
      )
    : S.teamErr(DELIVERY_OFF, id);
  return Ops.rollbackPromotion({ r, stageAbs, walAbs, id }, intent, proven, why).catch((e) => {
    if (!S.isTeamErr(e)) throw e;
    if (e.code === DELIVERY_OFF) {
      const undone =
        "A delivery that was cut off part-way was undone: your files are as they were.";
      return refused(deliveryOff(id, undone));
    }
    if (e.code === "ROLLBACK_INCOMPLETE") {
      return refused(deliveryOff(id, deliveryNotUndone(e.subject)));
    }
    throw S.teamErr(DELIVERY_OFF, `${RETRY}: ${e.subject}`, e.cause);
  });
};

/**
 * Refuses to place a draft in the project, whoever asks and whatever was approved, and ends the
 * run. Only a delivery that began before this was refused does anything: one that finished replays
 * its result, and one that was cut off is undone where its record proves what the original was.
 */
export const promoteStagedReviewOutputs = Effect.fn("team.promoteStaged")(function* (
  input: DeliveryInput,
): Effect.fn.Return<C.PromoteResult, never, InRun> {
  const { runId: id, store, refusal } = yield* RunContext;
  const refuse = (reason: string) => {
    // The first reason stands: a second call by a script that caught it knows less.
    refusal.reason ??= reason;
    return Effect.die(S.teamErr(DELIVERY_OFF, refusal.reason));
  };
  const stepName = input.stepName ?? "promote-staged";
  const began = (yield* store.steps(id)).some((row) => row.name === stepName);
  // No delivery ever began under another run's id either.
  if (!began || (input.runId ?? id).trim() !== id) return yield* refuse(deliveryOff(id));
  const settle = S.withLockedRoot(
    // The review names the project that was approved. Any other folder is not this delivery's.
    () => S.safeRoot(input.projectRoot, input.review.projectRoot),
    DELIVERY_OFF,
    `${RETRY}.`,
    (r) =>
      Effect.uninterruptible(
        S.wrapFs(() => undoInterrupted(r, id, stepName, input), DELIVERY_OFF, `${RETRY}.`),
      ),
  ).pipe(
    // Only what a later try can get past pauses the run.
    Effect.catchTags({
      WorkflowTeamError: (e) =>
        C.canRetry(e.cause) ? Effect.fail(e) : Effect.succeed(refused(DELIVERY_UNREAD)),
    }),
    Effect.map((settled): Schema.Json => settled as unknown as Schema.Json),
  );
  const box = (yield* step(
    stepName,
    { returns: Schema.Json, retry: { times: 0 } },
    settle,
  )) as unknown as Settled;
  if (box.ok) return box.value;
  return yield* refuse(
    box.code === DELIVERY_OFF ? box.subject : deliveryHadFailed(id, box.code, box.subject),
  );
});
