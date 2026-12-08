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
