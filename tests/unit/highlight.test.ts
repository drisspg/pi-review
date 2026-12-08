import assert from "node:assert/strict";
import test from "node:test";

import { diffBlockHtml, highlightedHtml, textBlockHtml } from "../../web/src/lib/highlight.js";
import { naturalSize } from "../../web/src/lib/mermaid-svg.js";

test("diff blocks tint lines by kind, escape their text, and keep the raw text with newlines", () => {
  const html = diffBlockHtml(["# path/to/file.py", "--- a/x.py", "@@ -1 +1 @@", " #include <x>", "-old <b>", "--- sql comment", "+++i;", "+new"].join("\n"));
  const kinds = [...html.matchAll(/md-diff-line md-diff-(\w+)"/g)].map((match) => match[1]);
  assert.deepEqual(kinds, ["comment", "meta", "meta", "context", "del", "del", "add", "add"]);
  assert.match(html, /-old &lt;b&gt;/);
  assert.doesNotMatch(html, /<b>/);
  assert.equal(html.replace(/<[^>]+>/g, "").split("\n").length, 9);
});

test("text sketches mute comments and accent arrows without breaking entities", () => {
  const html = textBlockHtml("a --> b <- c => d  # note <x>\nissue #201017 stays");
  assert.match(html, /<span class="md-text-arrow">--&gt;<\/span>/);
  assert.match(html, /<span class="md-text-arrow">&lt;-<\/span>/);
  assert.match(html, /<span class="hljs-comment"># note &lt;x&gt;<\/span>/);
  assert.match(html, /issue #201017 stays$/);
});

test("mermaid output is pinned to its viewBox size", () => {
  const svg = '<svg id="m" width="100%" style="max-width: 940.5px; background: red;" viewBox="0 -4 940.5 1699"><g width="3"></g></svg>';
  const pinned = naturalSize(svg);
  assert.match(pinned, /^<svg width="940.5" height="1699" id="m" style="background: red;" viewBox="0 -4 940.5 1699">/);
  assert.match(pinned, /<g width="3">/);
  assert.equal(naturalSize("<svg width=\"10\"></svg>"), "<svg width=\"10\"></svg>");
});

test("syntax highlighting preserves diff markers outside code tokens", () => {
  assert.match(highlightedHtml("+from __future__ import annotations", "python"), /^\+<span class="hljs-keyword">from<\/span>/);
  assert.match(highlightedHtml(" def epilogue_source_digest(source: str) -> str:", "python"), /^ <span class="hljs-keyword">def<\/span>/);
});
