const PREFIX = "pi-review-unsent:";
/** Text nobody came back to for this long is dropped from the browser. */
const KEEP_MS = 60 * 24 * 60 * 60_000;

/** The text in a stored value, unless it has expired. */
function unsentText(value: string | null): string | undefined {
  try {
    const saved = JSON.parse(value ?? "null") as { text: string; savedAt: number } | null;
    return saved != null && Date.now() - saved.savedAt < KEEP_MS ? saved.text : undefined;
  } catch {
    return undefined;
  }
}

/** The part of a localStorage key after `prefix`, if it is one of this module's. */
export function unsentName(storageKey: string | null, prefix = ""): string | undefined {
  return storageKey?.startsWith(PREFIX + prefix) ? storageKey.slice(PREFIX.length + prefix.length) : undefined;
}

export function readUnsent(name: string): string | undefined {
  try {
    return unsentText(localStorage.getItem(PREFIX + name));
  } catch {
    return undefined;
  }
}

/** The texts kept under names that start with `prefix`, by the rest of their name. Also drops all expired ones. */
export function loadUnsent(prefix: string): Map<string, string> {
  const texts = new Map<string, string>();
  try {
    for (const key of Object.keys(localStorage)) {
      if (unsentName(key) == null) continue;
      const text = unsentText(localStorage.getItem(key));
      const name = unsentName(key, prefix);
      if (text == null) localStorage.removeItem(key);
      else if (name != null) texts.set(name, text);
    }
  } catch { /* Blocked storage: the page still keeps what is typed in it. */ }
  return texts;
}

/** Keep `text` in this browser, or drop it. False when the browser refuses, because storage is full or blocked. */
export function storeUnsent(name: string, text: string | undefined): boolean {
  try {
    if (text === undefined) localStorage.removeItem(PREFIX + name);
    else localStorage.setItem(PREFIX + name, JSON.stringify({ text, savedAt: Date.now() }));
    return true;
  } catch {
    return false;
  }
}
