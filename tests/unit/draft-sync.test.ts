import assert from "node:assert/strict";
import test from "node:test";

import { draftWatchUrl, mergeDrafts } from "../../web/src/lib/draft-sync.js";
import type { DraftComment } from "../../web/src/types.js";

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
