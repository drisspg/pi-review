import assert from "node:assert/strict";
import test from "node:test";

import { inlineWidth, naturalSize, withOwnIds, snapToLayoutUnit, withExactLabelMeasurement } from "../../web/src/lib/mermaid-svg.js";

// Minimal DOM stand-ins: a layout that reports a 200px max-width as 200.00003px, as Chrome does at 90% zoom.
class FakeRect { constructor(public x: number, public y: number, public width: number, public height: number) {} }
class FakeElement { parentNode: unknown = null; getBoundingClientRect() { return new FakeRect(0.00003, 0, 200.00003051757812, 21.000004) as unknown as DOMRect; } }
class FakeHTMLElement extends FakeElement {}
class FakeForeignObject extends FakeElement {}
Object.assign(globalThis, { Element: FakeElement, HTMLElement: FakeHTMLElement, SVGForeignObjectElement: FakeForeignObject, DOMRect: FakeRect });

function label(): HTMLElement {
  const div = new FakeHTMLElement();
  div.parentNode = new FakeForeignObject();
  return div as unknown as HTMLElement;
}

test("snapToLayoutUnit drops float round-off but keeps visible fractions", () => {
  assert.equal(snapToLayoutUnit(200.00003051757812), 200);
  assert.equal(snapToLayoutUnit(199.99998), 200);
  assert.equal(snapToLayoutUnit(155.296875), 155.296875);
});

test("label measurements are exact while Mermaid renders, and only labels, only then", async () => {
  const other = new FakeHTMLElement() as unknown as HTMLElement;
  assert.equal(label().getBoundingClientRect().width, 200.00003051757812);
  const seen = await withExactLabelMeasurement(async () => {
    // Overlapping renders (two diagrams on one page) keep the snap until the last one finishes.
    await withExactLabelMeasurement(async () => undefined);
    const rect = label().getBoundingClientRect();
    return { width: rect.width, height: rect.height, x: rect.x, other: other.getBoundingClientRect().width };
  });
  assert.deepEqual(seen, { width: 200, height: 21, x: 0, other: 200.00003051757812 });
  assert.equal(label().getBoundingClientRect().width, 200.00003051757812, "restored after render");
  assert.equal(Object.hasOwn(FakeHTMLElement.prototype, "getBoundingClientRect"), false);
});

test("a failed render still restores measurement", async () => {
  await assert.rejects(withExactLabelMeasurement(async () => { throw new Error("parse error"); }), /parse error/);
  assert.equal(label().getBoundingClientRect().width, 200.00003051757812);
});

test("naturalSize pins the drawing to its viewBox size", () => {
  const svg = naturalSize('<svg id="m" width="100%" style="max-width: 832.5px;" viewBox="0 0 832.5 2194.5"><g><foreignObject><div>a<br>b</div></foreignObject></g></svg>');
  assert.match(svg, /^<svg width="832.5" height="2194.5" id="m" style="" viewBox/);
  assert.match(svg, /a<br>b/);
});

test("a diagram in text is never enlarged, and a tall one shrinks only while its labels stay readable", () => {
  const width = (w: number, h: number) => inlineWidth(naturalSize(`<svg viewBox="0 0 ${w} ${h}"></svg>`));
  assert.equal(width(400, 300), 400);
  assert.equal(width(400, 700), 320);
  assert.equal(width(400, 3000), 280);
  assert.equal(inlineWidth("<svg></svg>"), undefined);
});

test("a second copy of a diagram shares no id with the first and keeps its references", () => {
  const svg = '<svg width="1" height="1" id="mermaid-a-1"><style>#mermaid-a-1 p{}</style><marker id="mermaid-a-1_end"/><path marker-end="url(#mermaid-a-1_end)"/></svg>';
  assert.equal(withOwnIds(svg), '<svg width="1" height="1" id="mermaid-a-1-copy"><style>#mermaid-a-1-copy p{}</style><marker id="mermaid-a-1-copy_end"/><path marker-end="url(#mermaid-a-1-copy_end)"/></svg>');
});
