import assert from "node:assert/strict";
import test from "node:test";

import { applyCommentEdit, buildDiffAnnotationIndex, diffAnnotationTargetKey, focusCommentAnchor, foldTimeline, keepUnmovedThreads, lineCommentKey, placeLineComments, type LineThread } from "../../web/src/lib/comments.js";
import type { DraftComment, FocusArea, PullFile, PullReviewComment, Thread } from "../../web/src/types.js";

const lineKey = (line: number) => diffAnnotationTargetKey({ path: "src/a.ts", side: "RIGHT", line });

function reviewComment(overrides: Partial<PullReviewComment>): PullReviewComment {
  return { id: 1, path: "src/a.ts", line: 10, side: "RIGHT", body: "comment", html_url: "comment", ...overrides };
}

test("diff annotation index groups comments and indexes row annotations", () => {
  const comments = [reviewComment({}), reviewComment({ id: 2, in_reply_to_id: 1, body: "reply" })];
  const drafts: DraftComment[] = [{ id: "draft", path: "src/a.ts", line: 10, side: "RIGHT", body: "draft" }];
  const focusAreas: FocusArea[] = [{ id: "focus", path: "src/a.ts", startLine: 10, endLine: 12, title: "Focus", body: "body" }];
  const thread: LineThread = { key: "thread", target: { path: "src/a.ts", startLine: 9, line: 11, side: "RIGHT", hunk: "" }, collapsed: false, commentKey: "line" };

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
  const thread: LineThread = { key: "thread", target: { path: "src/a.ts", startLine: 9, line: 11, side: "RIGHT", hunk: "" }, collapsed: true, commentKey: "line" };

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

/** A file whose patch adds these lines, the first as line 1. */
const added = (...lines: string[]) => [{ filename: "src/a.ts", patch: [`@@ -0,0 +1,${lines.length} @@`, ...lines.map((line) => `+${line}`)].join("\n") } as PullFile];
const at = (line: number, startLine?: number) => ({ path: "src/a.ts", side: "RIGHT" as const, line, startLine, hunk: "" });
const placedLines = (threads: Record<string, Thread>, keys: string[], files: PullFile[]) => {
  const { threads: placed, unplaced } = placeLineComments(threads, keys, files);
  return { lines: Object.values(placed).map(({ target, commentKey, collapsed }) => [target.startLine ?? target.line, target.line, commentKey, collapsed]), unplaced };
};

test("an unsent line comment follows its code to a new line number", () => {
  const before = added("one", "two", "three");
  const line = lineCommentKey(at(2), before);
  const range = lineCommentKey(at(3, 2), before);
  assert.deepEqual(placedLines({}, [line, range], before), { lines: [[2, 2, line, true], [2, 3, range, true]], unplaced: [] });
  assert.deepEqual(placedLines({}, [line, range], added("new", "one", "two", "three")), { lines: [[3, 3, line, true], [3, 4, range, true]], unplaced: [] });
});

test("an unsent line comment is unplaced once its code is gone, ambiguous or in another file", () => {
  const key = lineCommentKey(at(2), added("one", "two"));
  for (const files of [added("one", "other"), added("two", "one", "two", "x").map((file) => ({ ...file, patch: file.patch?.replace("+one", "+two").replace("+two\n+two", "+two\n+y") })), []]) {
    assert.deepEqual(placedLines({}, [key], files), { lines: [], unplaced: [key] });
  }
});

test("a comment on the line that took an unsent comment's number starts empty", () => {
  const after = added("new", "one", "two");
  const moved = lineCommentKey(at(2), added("one", "two"));
  const thread: Thread = { key: "src/a.ts:RIGHT:2:2", target: at(2), collapsed: false };
  const { lines } = placedLines({ [thread.key]: thread }, [moved], after);
  assert.deepEqual(lines, [[2, 2, lineCommentKey(at(2), after), false], [3, 3, moved, true]]);
});

test("opening the line an unsent comment moved to shows its text, unless that line has a text of its own", () => {
  const after = added("new", "one", "two");
  const moved = lineCommentKey(at(2), added("one", "two"));
  const own = lineCommentKey(at(3), after);
  const threads = { "src/a.ts:RIGHT:3:3": { key: "src/a.ts:RIGHT:3:3", target: at(3), collapsed: false } };
  assert.deepEqual(placedLines(threads, [moved], after), { lines: [[3, 3, moved, false]], unplaced: [] });
  assert.deepEqual(placedLines(threads, [own, moved], after), { lines: [[3, 3, own, false]], unplaced: [moved] });
});

test("new commits close only the comment boxes whose lines changed", () => {
  const box = (line: number, terminalOpen = false): Thread => ({ key: String(line), target: at(line), collapsed: false, terminalOpen });
  const threads = { 1: box(1), 2: box(2), 4: box(4), 5: box(5, true), 40: box(40) };
  const before = added("one", "two", "three", "four", "five");
  assert.deepEqual(Object.keys(keepUnmovedThreads(threads, before, before)), ["1", "2", "4", "5", "40"]);
  // Line 40 is outside the patch, so nothing tells whether it is still the same line.
  assert.deepEqual(Object.keys(keepUnmovedThreads(threads, before, added("one", "two", "three", "new", "four", "five"))), ["1", "2", "5"]);
});

test("an unsent line comment goes to the line with its surroundings, not to the same text at its old number", () => {
  const g = ["def g(x):", "    return x", "g(1)"];
  const key = lineCommentKey(at(5), added("import os", "", "", ...g));
  const after = added("import os", "", "", "def f(x):", "    return x", "f(1)", ...g);
  assert.deepEqual(placedLines({}, [key], after), { lines: [[8, 8, key, true]], unplaced: [] });
  // The box that was open on line 5 does not stay there with the text.
  const open = { "src/a.ts:RIGHT:5:5": { key: "src/a.ts:RIGHT:5:5", target: at(5), collapsed: false } };
  assert.deepEqual(keepUnmovedThreads(open, added("import os", "", "", ...g), after), {});
});

test("an unsent line comment is unplaced when its surroundings do not single out one line", () => {
  const block = ["if x:", "    return x", "end"];
  const once = added("top", ...block, "bottom");
  const twice = added("top", ...block, ...block);
  const written = lineCommentKey(at(3), once);
  assert.deepEqual(placedLines({}, [written], twice).unplaced, [written], "copied: the old number is only one of two places");
  assert.deepEqual(placedLines({}, [written], added("top", "if x:", "    return x", "other")).unplaced, [written], "a line next to it changed");

  const repeated = lineCommentKey(at(3), twice);
  assert.deepEqual(placedLines({}, [repeated], twice), { lines: [[3, 3, repeated, true]], unplaced: [] }, "nothing changed, so its number is right");
  assert.deepEqual(placedLines({}, [repeated], once).unplaced, [repeated], "either copy may be the one that is left");
});

test("an unsent comment on a removed line is told apart by the lines around it in the old file", () => {
  const file = (...lines: string[]) => [{ filename: "src/a.ts", patch: ["@@ -1,9 +1,9 @@", ...lines].join("\n") } as PullFile];
  const left = (line: number) => ({ ...at(line), side: "LEFT" as const });
  const [f, g] = [[" def f(x):", "-    return x", " f(1)"], [" def g(x):", "-    return x", " g(1)"]];
  const key = lineCommentKey(left(5), file(...f, ...g));
  assert.deepEqual(placedLines({}, [key], file(...f, " new", ...g)), { lines: [[6, 6, key, true]], unplaced: [] });
});

test("a comment on a line outside the patch stays where it is written, and is unplaced once that line is not open", () => {
  const files = added("one");
  const thread: Thread = { key: "src/a.ts:RIGHT:40:40", target: at(40), collapsed: false };
  const key = lineCommentKey(at(40), files);
  assert.deepEqual(placedLines({ [thread.key]: thread }, [key], files), { lines: [[40, 40, key, false]], unplaced: [] });
  assert.deepEqual(placedLines({}, [key], files), { lines: [], unplaced: [key] });
});
