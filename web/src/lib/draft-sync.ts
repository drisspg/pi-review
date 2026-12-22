import { useEffect, useRef } from "react";

import type { DraftComment, DraftReview } from "../types";

export const noDrafts = (prKey: string): DraftReview => ({ prKey, headSha: "", event: "COMMENT", body: "", comments: [], updatedAt: "" });

// Field by field: the server may return a draft's keys in another order.
const content = (draft: DraftComment | undefined) => draft && JSON.stringify([draft.id, draft.path, draft.line, draft.startLine ?? null, draft.side, draft.body]);
export const sameDrafts = (a: DraftComment[], b: DraftComment[]): boolean => a.map(content).join() === b.map(content).join();

/**
 * The page's drafts after the server announced `incoming`: a draft changed here stays as it is here, the others follow
 * the server. `known` is every version the server may have had until now (its last one, then each save it has not
 * answered), so a late echo of the page's own save never undoes newer typing. `seen` holds the ids this page has shown:
 * one that is gone here was removed here. Returns `local` itself when page and server agree, and always a new
 * array when they do not, which makes the page save.
 */
export function mergeDrafts(known: DraftComment[][], local: DraftComment[], incoming: DraftComment[], seen: ReadonlySet<string>): DraftComment[] {
  const find = (drafts: DraftComment[], id: string) => drafts.find((draft) => draft.id === id);
  const changedHere = (draft: DraftComment) => known.some((drafts) => content(find(drafts, draft.id)) !== content(draft));
  const merged = incoming.flatMap((draft) => {
    const here = find(local, draft.id);
    if (here == null) return seen.has(draft.id) ? [] : [draft];
    return [changedHere(here) ? here : draft];
  });
  merged.push(...local.filter((draft) => find(incoming, draft.id) == null && changedHere(draft)));
  return sameDrafts(merged, incoming) && sameDrafts(merged, local) ? local : merged;
}

export function draftWatchUrl(pageHref: string, prKey: string): string {
  const url = new URL("/api/draft-review/watch", pageHref);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("prKey", prKey);
  return url.toString();
}

const RECONNECT_MS = 2_000;

/** Receive the PR's drafts whenever Pi or another page changes them, wherever that Pi runs. */
export function useDraftWatch(prKey: string, onDraftReview: (draftReview: DraftReview) => void): void {
  const onDraftReviewRef = useRef(onDraftReview);
  useEffect(() => { onDraftReviewRef.current = onDraftReview; }, [onDraftReview]);
  useEffect(() => {
    let socket: WebSocket;
    let reconnect: number | undefined;
    let stopped = false;
    function connect(): void {
      socket = new WebSocket(draftWatchUrl(window.location.href, prKey));
      socket.addEventListener("message", (event) => {
        if (!stopped) onDraftReviewRef.current((JSON.parse(String(event.data)) as { draftReview: DraftReview }).draftReview);
      });
      socket.addEventListener("close", () => { if (!stopped) reconnect = window.setTimeout(connect, RECONNECT_MS); });
    }
    connect();
    return () => {
      stopped = true;
      window.clearTimeout(reconnect);
      socket.close();
    };
  }, [prKey]);
}
