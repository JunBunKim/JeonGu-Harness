import { makeMethods } from "@effect/vitest";
import { it as base } from "vite-plus/test";

const overlapping = makeMethods(base.concurrent as typeof base);

/**
 * `it` for files whose tests mostly wait for Git or other processes: the tests of each block overlap.
 *
 * It ignores `{ concurrent: false }`, so a test that replaces anything process-wide must use the `it`
 * of "@effect/vitest" to run alone. `layer` is `never` because its tests would share one TestClock:
 * use that `it.layer` with `{ buildPerTest: true, concurrent: true }`.
 */
export const it = overlapping as typeof overlapping & { readonly layer: never };
