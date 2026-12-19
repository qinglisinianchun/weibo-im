/** Terminal rendering helpers. Chinese names are common here, so widths are cell-aware. */

const WIDE_CODEPOINT_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x1100, 0x115f],
  [0x2e80, 0x303e],
  [0x3041, 0x33ff],
  [0x3400, 0x4dbf],
  [0x4e00, 0x9fff],
  [0xa000, 0xa4cf],
  [0xa960, 0xa97f],
  [0xac00, 0xd7a3],
  [0xf900, 0xfaff],
  [0xfe10, 0xfe19],
  [0xfe30, 0xfe6f],
  [0xff00, 0xff60],
  [0xffe0, 0xffe6],
  [0x1f300, 0x1f64f],
  [0x1f900, 0x1f9ff],
  [0x20000, 0x3fffd],
];

function isWideCodePoint(codePoint: number): boolean {
  for (const [start, end] of WIDE_CODEPOINT_RANGES) {
    if (codePoint >= start && codePoint <= end) {
      return true;
    }
  }
  return false;
}

export function displayWidth(text: string): number {
  let width = 0;
  for (const character of text) {
    const codePoint = character.codePointAt(0);
    if (codePoint === undefined) {
      continue;
    }
    width += isWideCodePoint(codePoint) ? 2 : 1;
  }
  return width;
}

/** Collapses newlines and tabs so a message body never breaks the table layout. */
export function toSingleLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export function truncateToWidth(text: string, maxWidth: number): string {
  if (displayWidth(text) <= maxWidth) {
    return text;
  }
  let width = 0;
  let result = "";
  for (const character of text) {
    const codePoint = character.codePointAt(0);
    const characterWidth = codePoint !== undefined && isWideCodePoint(codePoint) ? 2 : 1;
    if (width + characterWidth > maxWidth - 1) {
      break;
    }
    width += characterWidth;
    result += character;
  }
  return result + "…";
}

function padToWidth(text: string, targetWidth: number): string {
  const padding = targetWidth - displayWidth(text);
  return padding > 0 ? text + " ".repeat(padding) : text;
}

export function renderTable(headers: string[], rows: string[][]): string {
  if (rows.length === 0) {
    return "";
  }
  const columnWidths = headers.map((header, columnIndex) => {
    let width = displayWidth(header);
    for (const row of rows) {
      width = Math.max(width, displayWidth(row[columnIndex] ?? ""));
    }
    return width;
  });

  const lines: string[] = [];
  const renderRow = (cells: string[]): string =>
    cells
      .map((cell, columnIndex) =>
        columnIndex === cells.length - 1 ? cell : padToWidth(cell, columnWidths[columnIndex])
      )
      .join("  ")
      .trimEnd();

  lines.push(renderRow(headers));
  for (const row of rows) {
    lines.push(renderRow(row));
  }
  return lines.join("\n") + "\n";
}

/** UTC on purpose: the reader is usually an agent, and the output has to be reproducible. */
export function formatUtcTimestamp(unixSeconds: number): string {
  if (!Number.isFinite(unixSeconds) || unixSeconds <= 0) {
    return "-";
  }
  const isoText = new Date(unixSeconds * 1000).toISOString();
  return isoText.slice(0, 16).replace("T", " ");
}

export function toIsoTimestamp(unixSeconds: number): string | null {
  if (!Number.isFinite(unixSeconds) || unixSeconds <= 0) {
    return null;
  }
  return new Date(unixSeconds * 1000).toISOString();
}
