const DRIVER_ROLLOVER_DEFAULTS: Readonly<Record<string, number>> = {
  claudeAgent: 300_000,
  codex: 180_000,
  antigravity: 200_000,
};
const DEFAULT_ROLLOVER_THRESHOLD = 200_000;
const MODEL_WINDOW_CAP_RATIO = 0.75;

const isPositiveFinite = (value: number | undefined): value is number =>
  typeof value === "number" && Number.isFinite(value) && value > 0;

export function resolveRolloverThreshold(driver: string, modelContextWindow?: number): number {
  const base = DRIVER_ROLLOVER_DEFAULTS[driver] ?? DEFAULT_ROLLOVER_THRESHOLD;
  return isPositiveFinite(modelContextWindow)
    ? Math.min(base, Math.max(1, Math.floor(modelContextWindow * MODEL_WINDOW_CAP_RATIO)))
    : base;
}
