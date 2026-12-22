import type { DraftComment, FocusArea, OpenResponse, PullFile, PullReviewComment, Target, Thread } from "../types";

import { groupReplyThreads } from "../../../src/review-threads";
import { parsePatchRows } from "./diff";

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

type CommentedLines = { path: string; side: Target["side"]; startLine: number | null; line: number | null; code: string | null };

const patchLinesByFile = new WeakMap<PullFile, Map<string, { text: string; hunk: string }>>();

function patchLines(file: PullFile): Map<string, { text: string; hunk: string }> {
  const known = patchLinesByFile.get(file);
  if (known != null) return known;
  const lines = new Map<string, { text: string; hunk: string }>();
  for (const { oldLine, newLine, text, hunk } of parsePatchRows(file.patch)) {
    if (newLine != null) lines.set(`RIGHT:${newLine}`, { text: text.slice(1), hunk });
    else if (oldLine != null) lines.set(`LEFT:${oldLine}`, { text: text.slice(1), hunk });
  }
  patchLinesByFile.set(file, lines);
  return lines;
}

/** The first and last commented line, enough to recognise them once they move; null for lines the patch does not show. */
function commentedCode(file: PullFile | undefined, side: Target["side"], startLine: number, line: number): string | null {
  if (file == null) return null;
  const first = patchLines(file).get(`${side}:${startLine}`);
  const last = patchLines(file).get(`${side}:${line}`);
  return first == null || last == null ? null : [first, last].map(({ text }) => text.slice(0, 200)).join("\n");
}

/** Names a line comment by place and code: once other code has that line number, a comment there is a different one. */
export function lineCommentKey({ path, side, line, startLine }: Omit<Target, "hunk">, files: PullFile[]): string {
  const start = startLine ?? line;
  const code = line == null || start == null ? null : commentedCode(files.find((file) => file.filename === path), side, start, line);
  return `line:${JSON.stringify([path, side, start, line, code])}`;
}

export function commentedLines(commentKey: string): CommentedLines | null {
  if (!commentKey.startsWith("line:")) return null;
  const [path, side, startLine, line, code] = JSON.parse(commentKey.slice("line:".length)) as [string, Target["side"], number | null, number | null, string | null];
  return { path, side, startLine, line, code };
}

/** Where the commented lines are in these files: at their old number, or at the only other place with that code. */
function findCommentedLines({ path, side, startLine, line, code }: CommentedLines, files: PullFile[]): Target | null {
  const file = files.find((candidate) => candidate.filename === path);
  if (file == null) return null;
  if (line == null || startLine == null) return file.patch == null ? { path, side, line: null, hunk: "" } : null;
  if (code == null) return null;
  const span = line - startLine;
  const matches = (end: number) => commentedCode(file, side, end - span, end) === code;
  const ends = matches(line) ? [line] : [...patchLines(file).keys()].filter((name) => name.startsWith(side)).map((name) => Number(name.slice(side.length + 1))).filter(matches);
  if (ends.length !== 1) return null;
  return { path, side, line: ends[0], ...(span === 0 ? {} : { startLine: ends[0] - span }), hunk: patchLines(file).get(`${side}:${ends[0]}`)?.hunk ?? "" };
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

/** Threads to keep as they are when `next` files replace `previous`: a comment whose lines changed shows up where they went. */
export function keepUnmovedThreads(threads: Record<string, Thread>, previous: PullFile[], next: PullFile[]): Record<string, Thread> {
  return Object.fromEntries(Object.entries(threads).filter(([, { terminalOpen, target }]) => terminalOpen === true || lineCommentKey(target, previous) === lineCommentKey(target, next)));
}
