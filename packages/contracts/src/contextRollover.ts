/** How much context a session may hold before its provider compacts it, or T3 rolls it over. */
const DRIVER_CONTEXT_LIMITS: Readonly<Record<string, number>> = {
  claudeAgent: 300_000,
  codex: 180_000,
  antigravity: 200_000,
};
const DEFAULT_CONTEXT_LIMIT = 200_000;
const MODEL_WINDOW_CAP_RATIO = 0.75;

const isPositiveFinite = (value: number | undefined): value is number =>
  typeof value === "number" && Number.isFinite(value) && value > 0;

export function resolveContextLimit(driver: string, modelContextWindow?: number): number {
  const base = DRIVER_CONTEXT_LIMITS[driver] ?? DEFAULT_CONTEXT_LIMIT;
  return isPositiveFinite(modelContextWindow)
    ? Math.min(base, Math.max(1, Math.floor(modelContextWindow * MODEL_WINDOW_CAP_RATIO)))
    : base;
}
