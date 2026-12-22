import assert from "node:assert/strict";
import test from "node:test";

import { applyCommentEdit, buildDiffAnnotationIndex, diffAnnotationTargetKey, focusCommentAnchor, foldTimeline } from "../../web/src/lib/comments.js";
import type { DraftComment, FocusArea, PullReviewComment, Thread } from "../../web/src/types.js";

const lineKey = (line: number) => diffAnnotationTargetKey({ path: "src/a.ts", side: "RIGHT", line });

function reviewComment(overrides: Partial<PullReviewComment>): PullReviewComment {
  return { id: 1, path: "src/a.ts", line: 10, side: "RIGHT", body: "comment", html_url: "comment", ...overrides };
}

test("diff annotation index groups comments and indexes row annotations", () => {
  const comments = [reviewComment({}), reviewComment({ id: 2, in_reply_to_id: 1, body: "reply" })];
  const drafts: DraftComment[] = [{ id: "draft", path: "src/a.ts", line: 10, side: "RIGHT", body: "draft" }];
  const focusAreas: FocusArea[] = [{ id: "focus", path: "src/a.ts", startLine: 10, endLine: 12, title: "Focus", body: "body" }];
  const thread: Thread = { key: "thread", target: { path: "src/a.ts", startLine: 9, line: 11, side: "RIGHT", hunk: "" }, collapsed: false, draft: "", messages: [] };

  const index = buildDiffAnnotationIndex(comments, drafts, { thread }, focusAreas);

  assert.deepEqual(index.commentThreadsByFile.get("src/a.ts")?.map((group) => group.map((comment) => comment.id)), [[1, 2]]);
  assert.deepEqual(index.commentThreadsByTarget.get(lineKey(10))?.map((group) => group.map((comment) => comment.id)), [[1, 2]]);
  assert.deepEqual(index.draftsByTarget.get(lineKey(10))?.map((draft) => draft.id), ["draft"]);
  assert.deepEqual(index.focusAreasByTarget.get(lineKey(10))?.map((area) => area.id), ["focus"]);
  assert.deepEqual(index.threadsByTarget.get(lineKey(11)), [thread]);
  assert.deepEqual([9, 10, 11, 12].map((line) => index.openThreadRangeTargets.has(lineKey(line))), [true, true, true, false]);
});

test("focus drafts use a reviewable HEAD range, or one line inside the finding", () => {
  const patch = "@@ -3,2 +3,2 @@\n before\n-old\n+new\n@@ -10 +10 @@\n-other\n+changed";
  const target = (startLine: number, endLine: number) => focusCommentAnchor({ path: "a.ts", startLine, endLine }, patch);
  assert.deepEqual(target(3, 4), { path: "a.ts", startLine: 3, line: 4, side: "RIGHT" });
  assert.deepEqual(target(4, 4), { path: "a.ts", line: 4, side: "RIGHT" });
  assert.deepEqual(target(4, 10), { path: "a.ts", line: 4, side: "RIGHT" });
  assert.deepEqual(target(1, 3), { path: "a.ts", line: 3, side: "RIGHT" });
  assert.equal(target(5, 9), null);
});

test("diff annotation index excludes collapsed thread ranges", () => {
  const thread: Thread = { key: "thread", target: { path: "src/a.ts", startLine: 9, line: 11, side: "RIGHT", hunk: "" }, collapsed: true, draft: "", messages: [] };

  const index = buildDiffAnnotationIndex([], [], { thread }, []);

  assert.deepEqual(index.threadsByTarget.get(lineKey(11)), [thread]);
  assert.equal(index.openThreadRangeTargets.size, 0);
});

test("outdated threads remain with their file but never annotate a current row", () => {
  const root = reviewComment({ line: null, original_line: 10 });
  const reply = reviewComment({ id: 2, in_reply_to_id: root.id });
  const index = buildDiffAnnotationIndex([root, reply], [], {}, []);
  assert.deepEqual(index.commentThreadsByFile.get(root.path), [[root, reply]]);
  assert.equal(index.commentThreadsByTarget.size, 0);
});

test("two GitHub threads on one line stay separate cards", () => {
  const index = buildDiffAnnotationIndex([reviewComment({ id: 1 }), reviewComment({ id: 2 }), reviewComment({ id: 3, in_reply_to_id: 1 })], [], {}, []);
  assert.deepEqual(index.commentThreadsByTarget.get(lineKey(10))?.map((thread) => thread.map((comment) => comment.id)), [[1, 3], [2]]);
});

test("an accepted comment edit changes only that comment in its own list", () => {
  const review = { comments: [reviewComment({ id: 7 }), reviewComment({ id: 8 })], issueComments: [{ id: 7, body: "issue", html_url: "issue" }], reviewSummaries: [{ id: 7, body: "summary", html_url: "summary", state: "COMMENTED" }] };
  const edited = applyCommentEdit(review, { kind: "review", id: 7, body: "edited" });
  assert.deepEqual(edited.comments.map((comment) => comment.body), ["edited", "comment"]);
  assert.equal(edited.issueComments, review.issueComments);
  assert.equal(edited.reviewSummaries, review.reviewSummaries);
  assert.equal(applyCommentEdit(review, { kind: "issue", id: 7, body: "edited" }).issueComments[0].body, "edited");
  assert.equal(applyCommentEdit(review, { kind: "review-summary", id: 7, body: "edited" }).reviewSummaries[0].body, "edited");
});

test("long timelines fold their middle, and the button count matches what is hidden", () => {
  const ids = (n: number) => Array.from({ length: n }, (_, i) => i + 1);
  for (const n of [1, 4, 5]) assert.deepEqual(foldTimeline(ids(n), false), { head: ids(n), hidden: 0, tail: [] }, `${n} comments never fold`);
  assert.deepEqual(foldTimeline(ids(6), false), { head: [1], hidden: 2, tail: [4, 5, 6] });
  const folded = foldTimeline(ids(9), false);
  assert.equal(folded.head.length + folded.hidden + folded.tail.length, 9);
  assert.deepEqual(folded.tail, [7, 8, 9], "the newest comments, where mentions land, stay visible");
  assert.deepEqual(foldTimeline(ids(9), true).head, ids(9));
});
