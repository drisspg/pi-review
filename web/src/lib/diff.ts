import type { DiffRow, DragSelection, Target } from "../types";

type PatchSetSection = {
  path: string;
  title: string;
  rows: DiffRow[];
};

function diffRowWithSyntax(row: DiffRow, tripleString: string | null): DiffRow {
  return tripleString == null ? row : { ...row, syntaxContext: "string" };
}

function nextPythonTripleString(line: string, active: string | null): string | null {
  let index = 0;
  let current = active;
  for (;;) {
    const tripleDouble = line.indexOf('"""', index);
    const tripleSingle = line.indexOf("'''", index);
    const nextIndex = [tripleDouble, tripleSingle].filter((value) => value >= 0).sort((left, right) => left - right)[0];
    if (nextIndex == null) return current;
    const token = nextIndex === tripleDouble ? '"""' : "'''";
    if (nextIndex > 0 && line[nextIndex - 1] === "\\") {
      index = nextIndex + token.length;
      continue;
    }
    if (current == null) current = token;
    else if (current === token) current = null;
    index = nextIndex + token.length;
  }
}

/** Python-only for now: seed texts let a hunk that starts mid-docstring highlight as a string. */
export type PatchSeedTexts = { oldText?: string | null; newText?: string | null };

/** Triple-quote state just before `line` (1-based), scanning the file from the top. */
export function tripleStringStateBefore(text: string | null | undefined, line: number): string | null {
  if (text == null || line <= 1) return null;
  let state: string | null = null;
  const lines = text.split("\n");
  for (let index = 0; index < Math.min(line - 1, lines.length); index += 1) state = nextPythonTripleString(lines[index], state);
  return state;
}

function rowHasKind(row: DiffRow, kind: string): boolean {
  return row.kind.split(" ").includes(kind);
}

function rowsWithFullHunks(rows: DiffRow[]): DiffRow[] {
  const nextRows = [...rows];
  for (let index = 0; index < nextRows.length; index += 1) {
    if (!rowHasKind(nextRows[index], "hunk")) continue;
    const nextHunkOffset = nextRows.slice(index + 1).findIndex((row) => rowHasKind(row, "hunk"));
    const blockEnd = nextHunkOffset === -1 ? nextRows.length : index + 1 + nextHunkOffset;
    const hunk = nextRows.slice(index, blockEnd).map((row) => row.text).join("\n");
    for (let rowIndex = index; rowIndex < blockEnd; rowIndex += 1) nextRows[rowIndex] = { ...nextRows[rowIndex], hunk };
    index = blockEnd - 1;
  }
  return nextRows;
}

export function parsePatchRows(patch: string | undefined, seeds?: PatchSeedTexts): DiffRow[] {
  if (patch == null) return [];
  const rows: DiffRow[] = [];
  let oldLine = 0;
  let newLine = 0;
  let currentHunk = "";
  let oldTripleString: string | null = null;
  let newTripleString: string | null = null;
  for (const line of patch.split("\n")) {
    const hunk = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk != null) {
      oldLine = Number.parseInt(hunk[1], 10);
      newLine = Number.parseInt(hunk[2], 10);
      currentHunk = line;
      oldTripleString = tripleStringStateBefore(seeds?.oldText, oldLine);
      newTripleString = tripleStringStateBefore(seeds?.newText, newLine);
      rows.push({ kind: "hunk", oldLine: null, newLine: null, text: line, hunk: currentHunk });
    } else if (line.startsWith("+")) {
      const row = diffRowWithSyntax({ kind: "added", oldLine: null, newLine, text: line, hunk: currentHunk }, newTripleString);
      newTripleString = nextPythonTripleString(line.slice(1), newTripleString);
      rows.push(row);
      newLine += 1;
    } else if (line.startsWith("-")) {
      const row = diffRowWithSyntax({ kind: "removed", oldLine, newLine: null, text: line, hunk: currentHunk }, oldTripleString);
      oldTripleString = nextPythonTripleString(line.slice(1), oldTripleString);
      rows.push(row);
      oldLine += 1;
    } else if (line.startsWith(" ")) {
      const row = diffRowWithSyntax({ kind: "context", oldLine, newLine, text: line, hunk: currentHunk }, oldTripleString ?? newTripleString);
      oldTripleString = nextPythonTripleString(line.slice(1), oldTripleString);
      newTripleString = nextPythonTripleString(line.slice(1), newTripleString);
      rows.push(row);
      oldLine += 1;
      newLine += 1;
    } else {
      rows.push({ kind: "meta", oldLine: null, newLine: null, text: line, hunk: currentHunk });
    }
  }
  return rowsWithFullHunks(rows);
}

export function parsePatchSetSections(patch: string | undefined): PatchSetSection[] {
  const contentRows = parsePatchRows(patch).filter((row) => row.newLine != null && ["added", "context"].includes(row.kind));
  const sections: PatchSetSection[] = [];
  let current: PatchSetSection | null = null;
  let currentHunk = "";
  let innerOldLine: number | null = null;
  let innerNewLine: number | null = null;
  let innerOldTripleString: string | null = null;
  let innerNewTripleString: string | null = null;
  let sawInnerDiff = false;

  for (const row of contentRows) {
    const text = row.text.slice(1);
    const diffTitle = patchSetDiffTitle(text);
    if (diffTitle != null) {
      current = { path: diffTitle, title: diffTitle, rows: [] };
      sections.push(current);
      currentHunk = "";
      innerOldTripleString = null;
      innerNewTripleString = null;
      sawInnerDiff = true;
    } else if (current == null) {
      current = { path: "", title: "Patch overview", rows: [] };
      sections.push(current);
    }

    const hunk = text.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk != null) {
      currentHunk = text;
      innerOldLine = Number.parseInt(hunk[1], 10);
      innerNewLine = Number.parseInt(hunk[2], 10);
      innerOldTripleString = null;
      innerNewTripleString = null;
    }
    const displayLine = patchSetDisplayLine(text, innerOldLine, innerNewLine);
    const syntaxContext = patchSetSyntaxContext(text, innerOldTripleString, innerNewTripleString);
    current.rows.push({ ...row, kind: patchSetRowKind(text), oldLine: displayLine.oldLine, newLine: displayLine.newLine, text, hunk: currentHunk, syntaxContext, targetLine: row.newLine, targetSide: "RIGHT" });
    if (displayLine.consumesOld) innerOldLine = (innerOldLine ?? 0) + 1;
    if (displayLine.consumesNew) innerNewLine = (innerNewLine ?? 0) + 1;
    if (text.startsWith("+") && !text.startsWith("+++ ")) innerNewTripleString = nextPythonTripleString(text.slice(1), innerNewTripleString);
    else if (text.startsWith("-") && !text.startsWith("--- ")) innerOldTripleString = nextPythonTripleString(text.slice(1), innerOldTripleString);
    else if (text.startsWith(" ")) {
      innerOldTripleString = nextPythonTripleString(text.slice(1), innerOldTripleString);
      innerNewTripleString = nextPythonTripleString(text.slice(1), innerNewTripleString);
    }
  }

  return sawInnerDiff ? sections.map((section) => ({ ...section, rows: rowsWithFullHunks(section.rows) })) : [];
}

function patchSetSyntaxContext(text: string, oldTripleString: string | null, newTripleString: string | null): "string" | undefined {
  if (text.startsWith("+") && !text.startsWith("+++ ")) return newTripleString == null ? undefined : "string";
  if (text.startsWith("-") && !text.startsWith("--- ")) return oldTripleString == null ? undefined : "string";
  if (text.startsWith(" ")) return oldTripleString == null && newTripleString == null ? undefined : "string";
  return undefined;
}

function patchSetDisplayLine(text: string, oldLine: number | null, newLine: number | null): { oldLine: number | null; newLine: number | null; consumesOld: boolean; consumesNew: boolean } {
  if (text.match(/^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/) != null) return { oldLine: null, newLine: null, consumesOld: false, consumesNew: false };
  if (text.startsWith("+") && !text.startsWith("+++ ")) return { oldLine: null, newLine, consumesOld: false, consumesNew: true };
  if (text.startsWith("-") && !text.startsWith("--- ")) return { oldLine, newLine: null, consumesOld: true, consumesNew: false };
  if (text.startsWith(" ")) return { oldLine, newLine, consumesOld: true, consumesNew: true };
  return { oldLine: null, newLine: null, consumesOld: false, consumesNew: false };
}

function patchSetDiffTitle(text: string): string | null {
  const match = text.match(/^diff --git a\/(.+?) b\/(.+)$/);
  return match == null ? null : match[2];
}

function patchSetRowKind(text: string): string {
  if (text.match(/^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/) != null) return "hunk patchset-hunk";
  if (text.startsWith("--- ") || text.startsWith("+++ ")) return "meta patchset-meta";
  if (text.startsWith("+")) return "added";
  if (text.startsWith("-")) return "removed";
  if (text.startsWith(" ")) return "context";
  return "meta patchset-meta";
}

export function contextRowsFromText(fileText: string, startLine: number, endLine: number): DiffRow[] {
  return contextRows(fileLines(fileText), startLine, endLine);
}

function fileLines(text: string): string[] {
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

function contextRows(lines: string[], startLine: number, endLine: number, oldOffset?: number): DiffRow[] {
  const rows: DiffRow[] = [];
  let tripleString: string | null = null;
  for (let line = 1; line <= Math.min(endLine, lines.length); line += 1) {
    const rowText = ` ${lines[line - 1] ?? ""}`;
    if (line >= Math.max(1, startLine)) rows.push(diffRowWithSyntax({ kind: "context expanded-context", oldLine: oldOffset == null ? null : line + oldOffset, newLine: line, text: rowText, hunk: "" }, tripleString));
    tripleString = nextPythonTripleString(lines[line - 1] ?? "", tripleString);
  }
  return rows;
}

function hunkBounds(header: DiffRow | undefined) {
  const match = header?.text.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
  if (!match) return null;
  const oldCount = Number(match[2] ?? 1);
  const newCount = Number(match[4] ?? 1);
  // A zero-length range names the line *before* the insertion/deletion point.
  const oldStart = Number(match[1]) + (oldCount === 0 ? 1 : 0);
  const newStart = Number(match[3]) + (newCount === 0 ? 1 : 0);
  return { newStart, oldEnd: oldStart + oldCount, newEnd: newStart + newCount };
}

export function contextGap(previous: DiffRow | undefined, next: DiffRow | undefined) {
  const before = hunkBounds(previous);
  const after = hunkBounds(next);
  const start = before?.newEnd ?? 1;
  return { start, end: after == null ? Infinity : after.newStart - 1, oldOffset: before == null ? 0 : before.oldEnd - start };
}

export type ContextGap = ReturnType<typeof contextGap>;
export type ExpandedGap = { below: DiffRow[]; above: DiffRow[]; fileEnd: number };

export function remainingContext(gap: ContextGap, expanded?: ExpandedGap) {
  return { start: gap.start + (expanded?.below.length ?? 0), end: Math.min(gap.end, expanded?.fileEnd ?? Infinity) - (expanded?.above.length ?? 0) };
}

/** Both controls reveal opposite ends of the same unchanged gap; never let their rows overlap. */
export function expandContextGap(text: string, gap: ContextGap, expanded: ExpandedGap | undefined, direction: "above" | "below"): ExpandedGap {
  const lines = fileLines(text);
  const current = expanded ?? { below: [], above: [], fileEnd: lines.length };
  const { start, end } = remainingContext(gap, current);
  const chunkSize = 10;
  if (direction === "below") {
    return { ...current, below: [...current.below, ...contextRows(lines, start, Math.min(end, start + chunkSize - 1), gap.oldOffset)] };
  }
  return { ...current, above: [...contextRows(lines, Math.max(start, end - chunkSize + 1), end, gap.oldOffset), ...current.above] };
}

export function isTargetInSelection(target: Target | null, selection: DragSelection | null): boolean {
  if (target == null || selection == null || target.line == null || selection.start.line == null || selection.current.line == null) return false;
  if (target.path !== selection.start.path || target.side !== selection.start.side) return false;
  const start = Math.min(selection.start.line, selection.current.line);
  const end = Math.max(selection.start.line, selection.current.line);
  return target.line >= start && target.line <= end;
}

export function targetFromRow(row: HTMLElement | null): Target | null {
  if (row == null) return null;
  const line = Number.parseInt(row.dataset.line ?? "", 10);
  const path = row.dataset.path;
  const side = row.dataset.side;
  if (path == null || !Number.isInteger(line) || (side !== "RIGHT" && side !== "LEFT")) return null;
  return { path, line, side, hunk: row.dataset.hunk ?? "" };
}

export function targetFromPoint(clientX: number, clientY: number): Target | null {
  return targetFromRow(document.elementFromPoint(clientX, clientY)?.closest<HTMLElement>(".diff-row[data-path]") ?? null);
}
