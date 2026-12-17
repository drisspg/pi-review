import assert from "node:assert/strict";
import test from "node:test";

import { contextGap, contextRowsFromText, expandContextGap, parsePatchRows, remainingContext } from "../../web/src/lib/diff.js";

test("expanded context preserves the old/new offset after a deletion and stops at EOF", () => {
  const [header] = parsePatchRows("@@ -2,3 +2 @@\n-dropped\n-removed\n changed");
  const gap = contextGap(header, undefined);
  const expanded = expandContextGap("before\nchanged\nnext\nafter\n", gap, undefined, "below");
  assert.deepEqual(expanded.below.map(({ oldLine, newLine, text }) => [oldLine, newLine, text]), [
    [5, 3, " next"], [6, 4, " after"],
  ]);
  const remaining = remainingContext(gap, expanded);
  assert.ok(remaining.start > remaining.end);
});

test("expanding from both ends reveals only the gap between zero-context hunks", () => {
  const headers = parsePatchRows("@@ -2,0 +3 @@\n+inserted\n@@ -15 +15,0 @@\n-removed").filter(row => row.kind === "hunk");
  const gap = contextGap(headers[0], headers[1]);
  const lines = Array.from({ length: 16 }, (_, i) => `line ${i + 1}`).join("\n");
  const bottom = expandContextGap(lines, gap, undefined, "above");
  const both = expandContextGap(lines, gap, bottom, "below");
  assert.deepEqual(both.below.map(row => row.newLine), [4, 5]);
  assert.deepEqual(both.above.map(row => row.newLine), [6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
  assert.equal(both.above.at(-1)?.oldLine, 14);
  const remaining = remainingContext(gap, both);
  assert.ok(remaining.start > remaining.end);
});

test("context stops at the last real HEAD line, including a final blank line", () => {
  for (const [text, expected] of [["", []], ["a\n", [1]], ["a\n\n", [1, 2]], ["a\nb", [1, 2]]] as const) {
    assert.deepEqual(contextRowsFromText(text, 1, 10).map(({ newLine }) => newLine), expected);
  }
});

test("HEAD-only comment context does not invent unverified old coordinates", () => {
  assert.equal(contextRowsFromText("unmapped", 1, 1)[0].oldLine, null);
});
