import assert from "node:assert/strict";
import test from "node:test";

import { draftWatchUrl, mergeDrafts, mergeField, resumeDrafts } from "../../web/src/lib/draft-sync.js";
import type { DraftComment, DraftReview } from "../../web/src/types.js";

const draft = (id: string, body = id): DraftComment => ({ id, path: "a.ts", line: 1, side: "RIGHT", body });
const seen = (...ids: string[]) => new Set(ids);

test("a page watches its own pull request", () => {
  assert.equal(draftWatchUrl("http://127.0.0.1:1/?embed=herdr#/review", "github.com/o/r#1"), "ws://127.0.0.1:1/api/draft-review/watch?prKey=github.com%2Fo%2Fr%231");
});

test("drafts written elsewhere join edits here that are not saved yet", () => {
  const saved = [draft("kept"), draft("edited"), draft("removed"), draft("pi-deleted"), draft("pi-deleted-edited")];
  const local = [draft("kept"), draft("edited", "new text"), draft("pi-deleted"), draft("pi-deleted-edited", "still typing"), draft("added")];
  const incoming = [draft("kept", "Pi's wording"), draft("edited"), draft("removed"), draft("pi-new")];
  assert.deepEqual(mergeDrafts([saved], local, incoming, seen(...saved.map(({ id }) => id), "added")),
    [draft("kept", "Pi's wording"), draft("edited", "new text"), draft("pi-new"), draft("pi-deleted-edited", "still typing"), draft("added")]);
});

test("a late echo of the page's own save undoes neither an edit nor a removal", () => {
  // Typed "ab" (sent), then went back to "a"; the server's answer to "ab" is still on its way.
  assert.deepEqual(mergeDrafts([[draft("x", "a")], [draft("x", "ab")]], [draft("x", "a")], [draft("x", "ab")], seen("x")), [draft("x", "a")]);
  // Added and saved, then removed before the page heard back.
  assert.deepEqual(mergeDrafts([[], [draft("x")]], [], [draft("x")], seen("x")), []);
});

test("an announcement of what the page already shows changes nothing; any difference makes a new array, so the page saves", () => {
  const local = [draft("a")];
  // The server may order a draft's keys differently.
  assert.equal(mergeDrafts([[]], local, [{ body: "a", side: "RIGHT", line: 1, path: "a.ts", id: "a", startLine: null }], seen("a")), local);
  const missing = mergeDrafts([[]], local, [], seen("a"));
  assert.deepEqual(missing, local);
  assert.notEqual(missing, local);
});

test("an ended review takes the drafts it published, saved or not, and leaves newer wording", () => {
  const ended = [draft("saved"), draft("not saved"), draft("edited since")];
  const local = [...ended.slice(0, 2), draft("edited since", "reworded"), draft("added since")];
  assert.deepEqual(mergeDrafts([[draft("saved"), draft("edited since")]], local, [], seen(...local.map(({ id }) => id)), ended), [draft("edited since", "reworded"), draft("added since")]);
  assert.deepEqual(mergeDrafts([[draft("saved")]], [draft("saved")], [draft("saved")], seen("saved"), ended), [], "also when a save that crossed it brought one back");
  assert.deepEqual(mergeDrafts([[], [draft("saved")]], [draft("saved")], [draft("saved", "reworded elsewhere")], seen("saved"), ended), [draft("saved", "reworded elsewhere")]);
  assert.equal(mergeField(["", "Sum"], "Summary", "", "Summary"), "");
  assert.equal(mergeField(["Summary"], "Summary for the next review", "", "Summary"), "Summary for the next review");
  // A save that was on its way while the review was published brings the published summary once more.
  assert.equal(mergeField(["Summary"], "Summary", "Summary", "Summary", ""), "");
  assert.equal(mergeField(["Summary"], "Summary", "From another page", "Summary", ""), "From another page");
  assert.equal(mergeField(["Summary"], "Summary", "Summary", undefined, ""), "Summary");
});

test("a reopened PR takes up what the last page had not saved, and otherwise shows the server's drafts", () => {
  const review = (body: string, comments: DraftComment[]): DraftReview => ({ prKey: "pr", headSha: "head", event: "COMMENT", body, comments, updatedAt: "" });
  const known = [review("", [draft("edited"), draft("removed"), draft("kept")])];
  const server = review("", [draft("edited"), draft("removed"), draft("kept", "Pi's wording"), draft("pi-new")]);
  const local = review("Summary", [draft("edited", "new text"), draft("kept"), draft("added")]);
  assert.equal(resumeDrafts(server, null), server);
  assert.deepEqual(resumeDrafts(server, { known, local, seen: ["edited", "removed", "kept", "added"] }),
    review("Summary", [draft("edited", "new text"), draft("kept", "Pi's wording"), draft("pi-new"), draft("added")]));
  // The save did arrive, only its answer did not; since then another page wrote a summary.
  assert.deepEqual(resumeDrafts(review("Other", []), { known: [review("Mine", [])], local: review("Mine", []), seen: [] }), review("Other", []));
});
