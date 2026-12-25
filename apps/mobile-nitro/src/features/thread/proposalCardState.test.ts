import { CommandId, EnvironmentId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { ProposalCardAnswerError } from "@t3tools/contracts/proposalCard";
import { describe, expect, it, vi } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { proposalAnswerStateAtom, runProposalCardAnswer } from "./proposalCardState.ts";

const ENV = EnvironmentId.make("e-1");
const ITEM = TurnItemId.make("proposal-card:1");

describe("proposalCardState", () => {
  it("guards blocked or inherited presses, sends per-press commandId, and persists refusals and interrupted drops", async () => {
    const registry = AtomRegistry.make();
    const stateAtom = proposalAnswerStateAtom(ENV, ITEM, false);
    const inheritedAtom = proposalAnswerStateAtom(ENV, ITEM, true);
    const blocked = vi.fn();

    expect(await runProposalCardAnswer(registry, stateAtom, false, blocked, () => "0")).toBe(false);
    expect(await runProposalCardAnswer(registry, inheritedAtom, true, blocked, () => "0")).toBe(
      false,
    );
    expect(blocked).not.toHaveBeenCalled();

    const sent: Array<CommandId> = [];
    let n = 0;
    const sendWith = (
      result: AsyncResult.Success<void, unknown> | AsyncResult.Failure<void, unknown>,
    ) =>
      runProposalCardAnswer(
        registry,
        stateAtom,
        true,
        async (commandId) => {
          sent.push(commandId);
          return result;
        },
        () => `c-${++n}`,
      );

    const refusal = new ProposalCardAnswerError({ reason: "already_answered" });
    expect(await sendWith(AsyncResult.fail(refusal))).toBe(true);
    expect(registry.get(stateAtom)).toEqual({ submitting: false, error: refusal.message });

    expect(await sendWith(AsyncResult.failure(Cause.interrupt()))).toBe(true);
    expect(registry.get(stateAtom)).toEqual({
      submitting: false,
      error: "Couldn't confirm before the connection dropped. Check this card once reconnected.",
    });
    expect(registry.get(inheritedAtom)).toEqual({ submitting: false, error: null });

    expect(await sendWith(AsyncResult.success(undefined))).toBe(true);
    expect(registry.get(stateAtom)).toEqual({ submitting: false, error: null });
    expect(sent).toEqual(["c-1", "c-2", "c-3"].map((id) => CommandId.make(id)));
  });
});
