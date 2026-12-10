const MODEL_QUALIFIERS = new Set(["preview", "latest", "mini", "nano", "lite", "pro", "max", "high", "low", "turbo", "fast"]);

/**
 * Short display name for a model id: its family word (`gemini-4-neon` -> "Neon"), the last
 * all-letter word after the vendor prefix that is not a qualifier like "preview"; else the id.
 * A `provider/` prefix is ignored. Pure, so the web app shares it.
 */
export function modelDisplayName(id: string): string {
  const bare = id.slice(id.lastIndexOf("/") + 1);
  const family = bare.split("-").slice(1).reverse().find((part) => /^[a-z]+$/i.test(part) && !MODEL_QUALIFIERS.has(part.toLowerCase()));
  return family == null ? bare : family[0].toUpperCase() + family.slice(1);
}
