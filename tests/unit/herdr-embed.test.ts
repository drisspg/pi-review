import assert from "node:assert/strict";
import test from "node:test";

import { draftWatchUrl, herdrPageFromSearch, mergeDrafts } from "../../web/src/lib/herdr.js";
import type { DraftComment } from "../../web/src/types.js";

const draft = (id: string, body = id): DraftComment => ({ id, path: "a.ts", line: 1, side: "RIGHT", body });

test("only an explicit embed parameter turns Herdr mode on", () => {
  assert.equal(herdrPageFromSearch(""), null);
  assert.equal(herdrPageFromSearch("?embed=other&pane=p1"), null);
  assert.deepEqual(herdrPageFromSearch("?embed=herdr"), {});
  assert.deepEqual(herdrPageFromSearch("?embed=herdr&pane=p1"), { pane: "p1" });
  assert.equal(draftWatchUrl("http://127.0.0.1:1/?embed=herdr#/review", "github.com/o/r#1"), "ws://127.0.0.1:1/api/draft-review/watch?prKey=github.com%2Fo%2Fr%231");
});

test("drafts Pi writes join edits here that are not saved yet", () => {
  const saved = [draft("kept"), draft("edited"), draft("removed"), draft("pi-deleted")];
  const local = [draft("kept"), draft("edited", "new text"), draft("pi-deleted"), draft("added")];
  const incoming = [draft("kept", "Pi's wording"), draft("edited"), draft("removed"), draft("pi-new")];
  assert.deepEqual(mergeDrafts(saved, local, incoming), [draft("kept", "Pi's wording"), draft("edited", "new text"), draft("pi-new"), draft("added")]);
});

test("an announcement of what the page already shows changes nothing", () => {
  const local = [draft("a")];
  // The server may order a draft's keys differently.
  assert.equal(mergeDrafts([], local, [{ body: "a", side: "RIGHT", line: 1, path: "a.ts", id: "a", startLine: null }]), local);
});
