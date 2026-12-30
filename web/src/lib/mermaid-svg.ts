/**
 * Mermaid emits width="100%" plus a max-width, which shrinks the drawing with its absolutely
 * positioned wrapper; pin it to its viewBox size so zoom 100% means the real font size.
 */
export function naturalSize(svg: string): string {
  // Edit only the opening tag: labels hold HTML (<br>) that an XML parser would reject.
  return svg.replace(/<svg\b[^>]*>/, (tag) => {
    const box = /viewBox="[\d.-]+ [\d.-]+ ([\d.]+) ([\d.]+)"/.exec(tag);
    if (box == null) return tag;
    return tag
      .replace(/\swidth="[^"]*"/, "")
      .replace(/\sheight="[^"]*"/, "")
      .replace(/max-width:\s*[\d.]+px;?\s*/, "")
      .replace(/^<svg/, `<svg width="${box[1]}" height="${box[2]}"`);
  });
}

const INLINE_HEIGHT = 560;
const MIN_READABLE_SCALE = 0.7;

/**
 * Width for a naturalSize drawing shown in text: never above natural size, and a tall drawing shrinks
 * toward INLINE_HEIGHT only while its labels stay readable.
 */
export function inlineWidth(svg: string): number | undefined {
  const size = /^<svg width="([\d.]+)" height="([\d.]+)"/.exec(svg);
  if (size == null) return undefined;
  return Number(size[1]) * Math.min(1, Math.max(MIN_READABLE_SCALE, INLINE_HEIGHT / Number(size[2])));
}

/** A second copy for the same page: Mermaid derives marker and style ids from the svg's own id, so rename them all. */
export function withOwnIds(svg: string): string {
  const id = /^<svg\b[^>]*?\sid="([^"]+)"/.exec(svg)?.[1];
  return id == null ? svg : svg.replaceAll(id, `${id}-copy`);
}

/** Snap a CSS length to 1/64px: far coarser than browser-zoom float round-off (~1e-5px), far finer than visible. */
export function snapToLayoutUnit(px: number): number {
  return Math.round(px * 64) / 64;
}

let activeRenders = 0;
let restoreMeasurement: (() => void) | null = null;

/**
 * Mermaid wraps an HTML label only when its measured width equals the wrapping width exactly. At
 * some browser zoom levels (e.g. 90%, 175%) a 200px max-width measures 200.00003px, so long labels
 * stay on one line in a 200px box and are clipped. While `render` runs, label measurements (HTML
 * elements directly inside a foreignObject) are snapped to 1/64px so that check holds.
 * Remove once Mermaid compares with a tolerance (`bbox.width === width` in `addHtmlSpan`, mermaid 11.15).
 */
export async function withExactLabelMeasurement<T>(render: () => Promise<T>): Promise<T> {
  if (activeRenders === 0) {
    const proto = HTMLElement.prototype;
    const own = Object.getOwnPropertyDescriptor(proto, "getBoundingClientRect");
    const measure = proto.getBoundingClientRect;
    proto.getBoundingClientRect = function (this: HTMLElement) {
      const rect = measure.call(this);
      if (!(this.parentNode instanceof SVGForeignObjectElement)) return rect;
      return new DOMRect(snapToLayoutUnit(rect.x), snapToLayoutUnit(rect.y), snapToLayoutUnit(rect.width), snapToLayoutUnit(rect.height));
    };
    restoreMeasurement = () => {
      if (own == null) delete (proto as Partial<HTMLElement>).getBoundingClientRect;
      else Object.defineProperty(proto, "getBoundingClientRect", own);
    };
  }
  activeRenders += 1;
  try {
    return await render();
  } finally {
    activeRenders -= 1;
    if (activeRenders === 0) {
      restoreMeasurement?.();
      restoreMeasurement = null;
    }
  }
}
