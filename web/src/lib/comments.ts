import type { DraftComment, FocusArea, OpenResponse, PullFile, PullReviewComment, Target, Thread } from "../types";

import { groupReplyThreads } from "../../../src/review-threads";
import { parsePatchRows } from "./diff";
import { textHash } from "./hash";

/** A finding may span multiple hunks or unchanged lines outside the GitHub patch. */
export function focusCommentAnchor(area: Pick<FocusArea, "path" | "startLine" | "endLine">, patch?: string): Omit<DraftComment, "id" | "body"> | null {
  const rows = parsePatchRows(patch).filter(row => row.hunk && row.newLine != null && row.newLine >= area.startLine && row.newLine <= area.endLine);
  const first = rows[0];
  const last = rows.at(-1);
  if (first?.newLine == null || !last) return null;
  if (area.startLine !== area.endLine && first.newLine === area.startLine && last.newLine === area.endLine && first.hunk === last.hunk) {
    return { path: area.path, side: "RIGHT", startLine: area.startLine, line: area.endLine };
  }
  return { path: area.path, side: "RIGHT", line: first.newLine };
}

export type DiffAnnotationIndex = {
  commentThreadsByFile: Map<string, PullReviewComment[][]>;
  commentThreadsByTarget: Map<string, PullReviewComment[][]>;
  draftsByTarget: Map<string, DraftComment[]>;
  focusAreasByTarget: Map<string, FocusArea[]>;
  /** Every line thread ending on the row, oldest first: a range and its last line are separate threads. */
  threadsByTarget: Map<string, LineThread[]>;
  openThreadRangeTargets: Set<string>;
};

export function targetKey(target: Target): string {
  return `${target.path}:${target.side}:${target.startLine ?? target.line ?? "file"}:${target.line ?? "file"}`;
}

export function commentThreadDomId(rootId: number): string {
  return `github-thread-${rootId}`;
}

export function diffAnnotationTargetKey(target: Pick<Target, "path" | "side" | "line">): string {
  return `${target.path}:${target.side}:${target.line ?? "file"}`;
}

export function commentTarget(comment: PullReviewComment): Target {
  return { path: comment.path, startLine: comment.line == null ? null : comment.start_line ?? comment.line, line: comment.line ?? null, side: comment.side ?? comment.original_side ?? "RIGHT", hunk: "" };
}

export function commentLocationLabel(comment: PullReviewComment): string {
  return comment.line == null && comment.original_line != null
    ? `${comment.path}:${comment.original_line} · Outdated`
    : targetLabel(commentTarget(comment));
}

/**
 * Long threads show the opening comment and the newest three, like GitHub; the middle folds behind
 * one button. Folding a single comment would save nothing, so fewer than two never fold.
 */
export function foldTimeline<T>(comments: readonly T[], expanded: boolean): { head: T[]; hidden: number; tail: T[] } {
  const hidden = comments.length - 4;
  if (expanded || hidden < 2) return { head: [...comments], hidden: 0, tail: [] };
  return { head: comments.slice(0, 1), hidden, tail: comments.slice(-3) };
}

/** A GitHub comment edit that GitHub accepted; `kind` names the list in the PR review data holding it. */
export type CommentEdit = { kind: "issue" | "review" | "review-summary"; id: number; body: string };

type PrComments = Pick<OpenResponse, "comments" | "issueComments" | "reviewSummaries">;

/** The PR review data with an accepted edit applied, so every view of that comment shows the posted body. */
export function applyCommentEdit<T extends PrComments>(review: T, edit: CommentEdit): T {
  const withBody = <C extends { id: number; body: string }>(comments: C[]): C[] => comments.map((comment) => comment.id === edit.id ? { ...comment, body: edit.body } : comment);
  switch (edit.kind) {
    case "review": return { ...review, comments: withBody(review.comments) };
    case "issue": return { ...review, issueComments: withBody(review.issueComments) };
    case "review-summary": return { ...review, reviewSummaries: withBody(review.reviewSummaries) };
  }
}

/** One card per GitHub thread (reply chain), never merging separate threads that share a line. */
export function groupReviewComments(comments: PullReviewComment[]): PullReviewComment[][] {
  return groupReplyThreads(comments);
}

export function buildDiffAnnotationIndex(comments: PullReviewComment[], drafts: DraftComment[], threads: Record<string, LineThread>, focusAreas: FocusArea[]): DiffAnnotationIndex {
  const commentThreadsByFile = new Map<string, PullReviewComment[][]>();
  const commentThreadsByTarget = new Map<string, PullReviewComment[][]>();
  for (const commentThread of groupReviewComments(comments)) {
    const target = commentTarget(commentThread[0]);
    commentThreadsByFile.set(target.path, [...(commentThreadsByFile.get(target.path) ?? []), commentThread]);
    if (target.line != null) {
      const key = diffAnnotationTargetKey(target);
      commentThreadsByTarget.set(key, [...(commentThreadsByTarget.get(key) ?? []), commentThread]);
    }
  }

  const draftsByTarget = new Map<string, DraftComment[]>();
  for (const draft of drafts) {
    const key = diffAnnotationTargetKey(draft);
    draftsByTarget.set(key, [...(draftsByTarget.get(key) ?? []), draft]);
  }

  const focusAreasByTarget = new Map<string, FocusArea[]>();
  for (const area of focusAreas) {
    const key = diffAnnotationTargetKey({ path: area.path, side: "RIGHT", line: area.startLine });
    focusAreasByTarget.set(key, [...(focusAreasByTarget.get(key) ?? []), area]);
  }

  const threadsByTarget = new Map<string, LineThread[]>();
  const openThreadRangeTargets = new Set<string>();
  for (const thread of Object.values(threads)) {
    const key = diffAnnotationTargetKey(thread.target);
    threadsByTarget.set(key, [...(threadsByTarget.get(key) ?? []), thread]);
    if (thread.collapsed || thread.target.startLine == null || thread.target.line == null) continue;
    for (let line = thread.target.startLine; line <= thread.target.line; line += 1) openThreadRangeTargets.add(diffAnnotationTargetKey({ ...thread.target, line }));
  }

  return { commentThreadsByFile, commentThreadsByTarget, draftsByTarget, focusAreasByTarget, threadsByTarget, openThreadRangeTargets };
}

export function targetLabel(target: Pick<Target, "path" | "line" | "startLine">): string {
  return `${target.path}:${target.line == null ? "file" : target.startLine != null && target.startLine !== target.line ? `${target.startLine}-${target.line}` : target.line}`;
}

/** A line thread with the key its comment text is kept under. */
export type LineThread = Thread & { commentKey: string };

/**
 * A line comment's place when it was written: `version` names the file's patch, `code` is the line before, the first
 * and last commented line, and the line after (null where the patch shows none). `repeated`: the patch had that code
 * more than once, so once it changes nothing tells the copies apart.
 */
type CommentedLines = { path: string; side: Target["side"]; startLine: number | null; line: number | null; version: string | null; code: (string | null)[] | null; repeated: boolean };

type PatchIndex = {
  version: string;
  /** The rows a comment can be on, by side and line number. */
  lines: Map<string, { text: string; hunk: string }>;
  /** Every line the patch shows of the old (LEFT) and the new (RIGHT) file; an unchanged line is in both. */
  text: Map<string, string>;
  keys: Map<string, string>;
};
const patchIndexes = new WeakMap<PullFile, PatchIndex>();

function patchIndex(file: PullFile): PatchIndex {
  const known = patchIndexes.get(file);
  if (known != null) return known;
  const index: PatchIndex = { version: textHash(file.patch ?? ""), lines: new Map(), text: new Map(), keys: new Map() };
  for (const { oldLine, newLine, text: row, hunk } of parsePatchRows(file.patch)) {
    const text = row.slice(1);
    if (newLine != null) index.text.set(`RIGHT:${newLine}`, text);
    if (oldLine != null) index.text.set(`LEFT:${oldLine}`, text);
    if (newLine != null) index.lines.set(`RIGHT:${newLine}`, { text, hunk });
    else if (oldLine != null) index.lines.set(`LEFT:${oldLine}`, { text, hunk });
  }
  patchIndexes.set(file, index);
  return index;
}

/** What `CommentedLines.code` holds for these lines; null when the patch does not show them. */
function commentedCode(file: PullFile, side: Target["side"], startLine: number, line: number): (string | null)[] | null {
  const { lines, text } = patchIndex(file);
  if (!lines.has(`${side}:${startLine}`) || !lines.has(`${side}:${line}`)) return null;
  return [startLine - 1, startLine, line, line + 1].map((number) => text.get(`${side}:${number}`)?.slice(0, 200) ?? null);
}

/** The last line numbers of every place in the file with this code. */
function placesOf(file: PullFile, side: Target["side"], span: number, code: (string | null)[]): number[] {
  const { lines } = patchIndex(file);
  return [...lines].flatMap(([name, { text }]) => {
    if (text.slice(0, 200) !== code[2] || !name.startsWith(side)) return [];
    const line = Number(name.slice(side.length + 1));
    return commentedCode(file, side, line - span, line)?.every((text, index) => text === code[index]) ? [line] : [];
  });
}

/** Names a line comment by place and code: once other code has that line number, a comment there is a different one. */
export function lineCommentKey({ path, side, line, startLine }: Omit<Target, "hunk">, files: PullFile[]): string {
  const start = startLine ?? line;
  const file = line == null ? undefined : files.find((candidate) => candidate.filename === path);
  if (file == null || line == null || start == null) return `line:${JSON.stringify([path, side, start, line, null, null, false])}`;
  const { keys, version } = patchIndex(file);
  const name = `${side}:${start}:${line}`;
  const known = keys.get(name);
  if (known != null) return known;
  const code = commentedCode(file, side, start, line);
  const repeated = code != null && placesOf(file, side, line - start, code).length > 1;
  const key = `line:${JSON.stringify([path, side, start, line, version, code, repeated])}`;
  keys.set(name, key);
  return key;
}

export function commentedLines(commentKey: string): CommentedLines | null {
  if (!commentKey.startsWith("line:")) return null;
  const [path, side, startLine, line, version, code, repeated] = JSON.parse(commentKey.slice("line:".length)) as [string, Target["side"], number | null, number | null, string | null, (string | null)[] | null, boolean];
  return { path, side, startLine, line, version, code, repeated };
}

/** Where the commented lines are in these files: at their number while the file's patch is the same, else at the one place with that code. */
function findCommentedLines({ path, side, startLine, line, version, code, repeated }: CommentedLines, files: PullFile[]): Target | null {
  const file = files.find((candidate) => candidate.filename === path);
  if (file == null) return null;
  if (line == null || startLine == null) return file.patch == null ? { path, side, line: null, hunk: "" } : null;
  if (code == null) return null;
  const span = line - startLine;
  const ends = version === patchIndex(file).version ? [line] : repeated ? [] : placesOf(file, side, span, code);
  if (ends.length !== 1) return null;
  return { path, side, line: ends[0], ...(span === 0 ? {} : { startLine: ends[0] - span }), hunk: patchIndex(file).lines.get(`${side}:${ends[0]}`)?.hunk ?? "" };
}

/**
 * The line threads to show: the opened ones, plus a folded one for each unsent line comment without one, so no text
 * is kept without a sign of it. `unplaced` are the comments whose lines are gone or cannot be told apart.
 */
export function placeLineComments(threads: Record<string, Thread>, unsentKeys: readonly string[], files: PullFile[]): { threads: Record<string, LineThread>; unplaced: string[] } {
  const placed: Record<string, LineThread> = Object.fromEntries(Object.entries(threads).map(([key, thread]) => [key, { ...thread, commentKey: lineCommentKey(thread.target, files) }]));
  const shown = new Set(Object.values(placed).map((thread) => thread.commentKey));
  const unplaced: string[] = [];
  for (const commentKey of unsentKeys) {
    const lines = shown.has(commentKey) ? null : commentedLines(commentKey);
    if (lines == null) continue;
    const target = findCommentedLines(lines, files);
    const key = target == null ? "" : targetKey(target);
    const thread = placed[key];
    if (target == null || (thread != null && unsentKeys.includes(thread.commentKey))) unplaced.push(commentKey);
    else placed[key] = { ...(thread ?? { key, target, collapsed: true }), commentKey };
  }
  return { threads: placed, unplaced };
}

/** Threads to keep as they are when `next` files replace `previous`: a comment that is no longer surely on its lines shows up where they went. */
export function keepUnmovedThreads(threads: Record<string, Thread>, previous: PullFile[], next: PullFile[]): Record<string, Thread> {
  return Object.fromEntries(Object.entries(threads).filter(([, { terminalOpen, target }]) => {
    const key = lineCommentKey(target, previous);
    if (terminalOpen === true || key === lineCommentKey(target, next)) return true;
    const lines = commentedLines(key);
    const found = lines && findCommentedLines(lines, next);
    return found != null && targetKey(found) === targetKey(target);
  }));
}
