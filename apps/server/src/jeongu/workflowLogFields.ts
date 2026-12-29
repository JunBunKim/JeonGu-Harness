/** An id short enough to put on a log line. */
export const boundLogId = (id: string): string =>
  id.length <= 64 ? id : `${id.slice(0, 64)}...(${id.length})`;

export const getFsErrorCode = (error: unknown): string | undefined =>
  (error as NodeJS.ErrnoException | null)?.code;
