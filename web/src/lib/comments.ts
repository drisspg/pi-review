import type { DraftComment, FocusArea, OpenResponse, PullReviewComment, Target, Thread } from "../types";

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
  threadsByTarget: Map<string, Thread[]>;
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

export function buildDiffAnnotationIndex(comments: PullReviewComment[], drafts: DraftComment[], threads: Record<string, Thread>, focusAreas: FocusArea[]): DiffAnnotationIndex {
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

  const threadsByTarget = new Map<string, Thread[]>();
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
