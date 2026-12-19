const RESERVED_PREFIXES = ["project:", "room:"] as const;
const PROMPT_SUMMARY_MAX = 512;

export const isReservedWorkflowTag = (tag: string): boolean => {
  const lower = tag.trim().toLowerCase();
  return RESERVED_PREFIXES.some((prefix) => lower.startsWith(prefix));
};

const normalizeReservedTag = (tag: string): string | null => {
  const trimmed = tag.trim();
  const lower = trimmed.toLowerCase();
  for (const prefix of RESERVED_PREFIXES) {
    if (!lower.startsWith(prefix)) continue;
    const value = trimmed.slice(prefix.length).trim();
    return value ? `${prefix}${value}` : null;
  }
  return null;
};

export const extractReservedWorkflowTags = (tags: unknown): ReadonlyArray<string> =>
  Array.isArray(tags)
    ? mergeReservedWorkflowTags(tags.filter((v): v is string => typeof v === "string"))
    : [];

export const stripReservedWorkflowTags = (tags: ReadonlyArray<string>): ReadonlyArray<string> =>
  tags.filter((tag) => !isReservedWorkflowTag(tag));

export const mergeReservedWorkflowTags = (
  ...lists: ReadonlyArray<ReadonlyArray<string> | undefined>
): ReadonlyArray<string> => {
  const seen = new Set<string>();
  for (const list of lists) {
    for (const raw of list ?? []) {
      const norm = normalizeReservedTag(raw);
      if (norm !== null) seen.add(norm);
    }
  }
  return [...seen];
};

export const summarizeWorkflowPrompt = (
  raw: string | null | undefined,
  cut: (text: string, maxLength: number) => string,
): string | undefined => {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return trimmed.length <= PROMPT_SUMMARY_MAX
    ? trimmed
    : `${cut(trimmed, PROMPT_SUMMARY_MAX - 1)}…`;
};

export const extractPromptFromInputJson = (inputJson: string | null): string | undefined => {
  if (inputJson === null) return undefined;
  try {
    const parsed: unknown = JSON.parse(inputJson);
    if (typeof parsed === "string") return parsed;
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      const prompt = (parsed as Record<string, unknown>)["prompt"];
      return typeof prompt === "string" ? prompt : undefined;
    }
    return undefined;
  } catch {
    return undefined;
  }
};
