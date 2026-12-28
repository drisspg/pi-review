import assert from "node:assert/strict";
import test from "node:test";

import { moveDivider, paneWeight, parsePaneWeights } from "../../web/src/lib/pane-split.js";

const findings = { id: "findings", height: 200, minHeight: 80 };
const review = { id: "review", height: 300, minHeight: 96 };
const terminal = { id: "terminal", height: 400, minHeight: 160 };

test("a divider moves height only between the panes it separates", () => {
  assert.deepEqual(moveDivider(null, [findings, review, terminal], 0, 50), { findings: 250, review: 250, terminal: 400 });
  assert.deepEqual(moveDivider(null, [findings, review, terminal], 1, -50), { findings: 200, review: 250, terminal: 450 });
});

test("a divider stops at either pane's minimum height", () => {
  assert.deepEqual(moveDivider(null, [findings, review, terminal], 1, -Infinity), { findings: 200, review: 96, terminal: 604 });
  assert.deepEqual(moveDivider(null, [findings, review, terminal], 1, Infinity), { findings: 200, review: 540, terminal: 160 });
  // Default sizes may be below the minimum that applies once resized.
  assert.deepEqual(moveDivider(null, [{ ...findings, height: 30 }, { ...review, height: 100 }], 0, 1), { findings: 80, review: 96 });
});

test("an absent pane keeps its ratio to the panes that are resized without it", () => {
  const saved = { findings: 100, review: 100, terminal: 200 };
  // On screen the two share 600px, twice their saved weights.
  const moved = moveDivider(saved, [{ ...findings, height: 200 }, { ...terminal, height: 400 }], 0, 100);
  assert.deepEqual(moved, { findings: 300, review: 200, terminal: 300 });
});

test("a pane never resized gets an average share", () => {
  assert.equal(paneWeight({ findings: 100, terminal: 300 }, "review"), 200);
  assert.equal(paneWeight({ findings: 100, terminal: 300 }, "terminal"), 300);
});

test("stored weights that cannot size the panes are ignored", () => {
  assert.deepEqual(parsePaneWeights('{"findings":100,"terminal":300}'), { findings: 100, terminal: 300 });
  for (const stored of [null, "", "{", "null", "3", "[100,200]", "{}", '{"findings":0}', '{"findings":-5}', '{"findings":"100"}', '{"findings":null}']) assert.equal(parsePaneWeights(stored), null, String(stored));
});
