export const LEGACY_MOCK_SOUP_ALLOWLIST_CEILING = 432;

export function findAllowlistAdditions(
  baseEntries: ReadonlyArray<string>,
  nextEntries: ReadonlyArray<string>,
): Array<string> {
  const allowed = new Set(baseEntries);
  return nextEntries.filter((entry) => !allowed.has(entry));
}
