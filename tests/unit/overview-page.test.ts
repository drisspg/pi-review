import assert from "node:assert/strict";
import test from "node:test";

import { extractOverviewHtml, OVERVIEW_HTML_MAX_CHARS } from "../../src/overview-html.js";
import { overviewFrameDocument, overviewTabDocument, parseOverviewRef } from "../../web/src/lib/overview-page.js";

const page = "<!doctype html>\n<html lang=\"en\"><head><title>t</title></head><body><header>x</header></body></html>";

test("an overview answer yields exactly one complete, bounded page", () => {
  assert.equal(extractOverviewHtml("Here you go:\n```html\n" + page + "\n```"), page);
  assert.equal(extractOverviewHtml(page.replace("</html>", "")), null, "a truncated page is refused");
  assert.equal(extractOverviewHtml(page.replace("<body>", "<body>" + "x".repeat(OVERVIEW_HTML_MAX_CHARS))), null, "an oversized page is refused");
});

test("the frame document puts the CSP and bridge first in the head, never in a <header>", () => {
  const framed = overviewFrameDocument(page, "dark");
  assert.ok(framed.startsWith("<!doctype html>"), "standards mode is kept");
  const head = framed.indexOf("<head>");
  assert.ok(framed.indexOf("Content-Security-Policy") > head && framed.indexOf("Content-Security-Policy") < framed.indexOf("<title>"));
  assert.match(framed, /default-src 'none'/);
  assert.equal(framed.indexOf("<header>"), framed.indexOf("<header>x"), "the header is untouched");
  const headless = overviewFrameDocument("<!doctype html><html><body>hi</body></html>", "light");
  assert.match(headless, /^<!doctype html><html><head><meta http-equiv="Content-Security-Policy"[\s\S]*<\/head><body>hi/);
});

/** Run the frame's bridge script against a minimal fake window; returns its root element and listeners. */
function runBridge(framed: string) {
  const script = /<script>([\s\S]*?)<\/script>/.exec(framed)![1];
  const root = { dataset: {} as Record<string, string>, style: {} as Record<string, string> };
  const listeners: Record<string, (event: unknown) => void> = {};
  const parent = { postMessage: () => undefined };
  new Function("document", "parent", "addEventListener", script)({ documentElement: root, currentScript: null }, parent, (type: string, listener: (event: unknown) => void) => { listeners[type] = listener; });
  return { root, parent, message: (data: unknown, source: unknown = parent) => listeners.message({ source, data }) };
}

test("the frame's color scheme follows the app theme, so a transparent page never sits on white", () => {
  const frame = runBridge(overviewFrameDocument(page, "dark"));
  assert.deepEqual([frame.root.dataset.theme, frame.root.style.colorScheme], ["dark", "dark"]);
  frame.message({ type: "pi-review-theme", theme: "light" });
  assert.deepEqual([frame.root.dataset.theme, frame.root.style.colorScheme], ["light", "light"]);
  frame.message({ type: "pi-review-theme", theme: "url(x)" });
  frame.message({ type: "pi-review-theme", theme: "dark" }, {});
  assert.deepEqual([frame.root.dataset.theme, frame.root.style.colorScheme], ["light", "light"], "junk themes and non-parent messages are ignored");
  for (const theme of ["dark", "light"] as const) assert.match(overviewTabDocument(page, theme), new RegExp(`html\\{color-scheme:${theme}\\}`), "the new tab's wrapper matches too");
});

test("the bridge reports trusted input with a token page script cannot read", () => {
  const framed = overviewFrameDocument(page, "dark", "tok-123");
  assert.match(framed, /var t="tok-123"/);
  assert.match(framed, /document\.currentScript\.remove\(\)/, "the bridge removes itself so the token is not in the DOM");
  assert.match(framed, /if\(!e\.isTrusted\)return/, "synthetic events are not reported");
  assert.match(framed, /var P=parent,N=Date\.now/, "parent is captured before page script can replace it");
  assert.match(framed, /P\.postMessage\(\{type:m\.activity,token:t\}/);
});

test("the new-tab document only frames the page in the same sandbox", () => {
  const tab = overviewTabDocument('<!doctype html><html><head></head><body><script>fetch("/api")</script><a title="a&b">x</a></body></html>', "dark");
  assert.match(tab, /<iframe sandbox="allow-scripts" srcdoc="/);
  const outside = tab.replace(/srcdoc="[^"]*"/, "");
  assert.doesNotMatch(outside, /<script/i, "no page script runs at the app's origin");
  assert.match(tab, /title=&quot;a&amp;b&quot;/, "the page survives attribute escaping");
});

test("file chips parse to a path and the first line", () => {
  assert.deepEqual(parseOverviewRef("quack/copy_utils.py:481-492"), { path: "quack/copy_utils.py", line: 481 });
  assert.equal(parseOverviewRef("no line"), null);
  assert.equal(parseOverviewRef(42), null);
});
