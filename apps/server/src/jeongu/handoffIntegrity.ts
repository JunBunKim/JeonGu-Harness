const normPosix = (value: string): string => {
  const parts: Array<string> = [];
  for (const seg of value.split("/"))
    if (seg === "..") parts.pop();
    else if (seg && seg !== ".") parts.push(seg);
  return `/${parts.join("/")}`;
};

export function normalizeWorkspacePath(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("\0")) return null;
  const slashed = trimmed.replace(/^[/\\]{2}\?[/\\](?=[a-zA-Z]:[/\\])/, "").replaceAll("\\", "/");
  const drive = /^([a-zA-Z]:)(\/.*)$/.exec(slashed);
  if (drive) return `${drive[1]!.toLowerCase()}${normPosix(drive[2]!).toLowerCase()}`;
  const unc = /^\/\/([^/]+)\/([^/]+)(\/.*)?$/.exec(slashed);
  if (unc) {
    const rest = normPosix(unc[3] ?? "/");
    return `//${unc[1]!.toLowerCase()}/${unc[2]!.toLowerCase()}${rest === "/" ? "" : rest.toLowerCase()}`;
  }
  return trimmed.startsWith("/") && !trimmed.startsWith("//") ? normPosix(trimmed) : null;
}
