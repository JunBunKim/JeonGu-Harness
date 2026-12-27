import { makeMethods } from "@effect/vitest";
import { it as base } from "vite-plus/test";

/**
 * `it` for files whose tests mostly wait for Git or other processes: the tests of each block overlap.
 *
 * It ignores `{ concurrent: false }`. A test that replaces anything process-wide must use the `it` of
 * "@effect/vitest" to run alone. So must `it.layer`, with `{ buildPerTest: true, concurrent: true }`,
 * or its tests share one TestClock.
 */
export const it = makeMethods(base.concurrent as typeof base);
