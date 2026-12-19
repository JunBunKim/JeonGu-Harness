function collapseLineCarriageReturns(line: string): string {
  if (!line.includes("\r")) return line;
  let end = line.length;
  while (end > 0) {
    const cr = line.lastIndexOf("\r", end - 1);
    if (cr < 0) return line.slice(0, end);
    if (cr + 1 < end) return line.slice(cr + 1, end);
    end = cr;
  }
  return "";
}

/** Collapses bare `\r` progress overwrites within each line while keeping `\r\n` as line breaks. */
export function collapseCarriageReturns(text: string): string {
  if (!text.includes("\r")) return text;
  return text.split(/\r?\n/).map(collapseLineCarriageReturns).join("\n");
}
