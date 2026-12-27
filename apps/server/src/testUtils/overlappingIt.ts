import { makeMethods } from "@effect/vitest";
import { it as base } from "vite-plus/test";

/**
 * `it` for files whose tests mostly wait for Git or other processes: the tests of each block overlap.
 * `it.layer` also needs `{ buildPerTest: true, concurrent: true }`, or its tests share one TestClock.
 * A test that replaces anything process-wide uses the usual `it`, which runs alone.
 */
export const it = makeMethods(base.concurrent as typeof base);
