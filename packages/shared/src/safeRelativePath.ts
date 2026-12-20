const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const DRIVE_PREFIX = /^[A-Za-z]:/;

/**
 * True only when `raw` is a clean project-relative path that stays strictly inside the project
 * root. Rejects rooted paths (`/x`, `\x`), drive letters (`C:...`), UNC prefixes (`\\...`),
 * control characters, and `..` segments both raw and after iterative URL decoding.
 */
export function isSafeRelativeSourcePath(raw: unknown): raw is string {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed !== raw) return false;
  if (CONTROL_CHARS.test(raw)) return false;

  const variants = new Set<string>([raw]);
  let current = raw;
  for (let i = 0; i < 3; i++) {
    try {
      const decoded = decodeURIComponent(current);
      if (decoded === current) break;
      variants.add(decoded);
      current = decoded;
    } catch {
      return false;
    }
  }

  for (const candidate of variants) {
    if (CONTROL_CHARS.test(candidate)) return false;
    if (candidate.startsWith("/") || candidate.startsWith("\\")) return false;
    if (candidate === "~" || candidate.startsWith("~/") || candidate.startsWith("~\\"))
      return false;
    if (DRIVE_PREFIX.test(candidate)) return false;
    if (candidate.startsWith("//") || candidate.startsWith("\\\\")) return false;
    const segments = candidate.split(/[\\/]+/);
    if (segments.some((seg) => seg === "..")) return false;
  }

  return true;
}
