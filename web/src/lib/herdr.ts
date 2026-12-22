import type { DraftComment } from "../types";

/** Pi Review shown inside the Herdr desktop app: `?embed=herdr`, optionally with the page's own pane id. */
export type HerdrPage = { pane?: string };

export function herdrPageFromSearch(search: string): HerdrPage | null {
  const params = new URLSearchParams(search);
  if (params.get("embed") !== "herdr") return null;
  const pane = params.get("pane");
  return pane ? { pane } : {};
}

export function draftWatchUrl(pageHref: string, prKey: string): string {
  const url = new URL("/api/draft-review/watch", pageHref);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("prKey", prKey);
  return url.toString();
}

/**
 * Drafts the server announced, plus what was added, edited or removed here since `saved` (the server's
 * last known drafts) and is still waiting for autosave. Returns `local` itself when nothing changes.
 */
export function mergeDrafts(saved: DraftComment[], local: DraftComment[], incoming: DraftComment[]): DraftComment[] {
  // Field by field: the server may return a draft's keys in another order.
  const content = (draft: DraftComment) => JSON.stringify([draft.id, draft.path, draft.line, draft.startLine ?? null, draft.side, draft.body]);
  const byId = (drafts: DraftComment[]) => new Map(drafts.map((draft) => [draft.id, draft]));
  const [savedById, localById, incomingById] = [byId(saved), byId(local), byId(incoming)];
  const merged = incoming.flatMap((draft) => {
    const before = savedById.get(draft.id);
    const here = localById.get(draft.id);
    if (before != null && here == null) return [];
    return [before != null && here != null && content(before) !== content(here) ? here : draft];
  });
  merged.push(...local.filter((draft) => !savedById.has(draft.id) && !incomingById.has(draft.id)));
  return merged.map(content).join() === local.map(content).join() ? local : merged;
}
