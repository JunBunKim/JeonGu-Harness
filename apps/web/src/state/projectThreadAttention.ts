import { useAtomValue } from "@effect/atom-react";
import * as Equal from "effect/Equal";
import * as Atom from "effect/reactivity/Atom";

import {
  type Attention,
  countThreadAttention,
  type ThreadAttention,
  threadAttention,
} from "../components/jeongu/jeonguScopeRail.logic";
import { useNowAfterDeadlines } from "../hooks/useDeadline";
import { environmentThreadShells } from "./threads";

// Read from the rows the sidebar already keeps, and equal while only a running thread's progress
// moves, so streaming never redraws the bar.
const threadAttentionAtom = Atom.make((get) =>
  get(environmentThreadShells.quietThreadShellsAtom).flatMap(
    (thread) => threadAttention(thread) ?? [],
  ),
).pipe(Atom.withEquality<ReadonlyArray<ThreadAttention>>(Equal.equals));

/** Threads waiting for the user and working, by `environmentId:projectId`. */
export function useProjectThreadAttention(): ReadonlyMap<string, Attention> {
  const threads = useAtomValue(threadAttentionAtom);
  const now = useNowAfterDeadlines(threads.flatMap(({ asleepUntil }) => asleepUntil ?? []));
  return countThreadAttention(threads, now);
}
