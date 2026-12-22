import { useEffect, useRef } from "react";

import { draftContent } from "../../../src/draft-content";
import type { DraftComment, DraftReview, DraftReviewUpdate, ReviewText } from "../types";
import { readUnsent, storeUnsent } from "./unsent-storage";

const content = (draft: DraftComment | undefined) => draft && draftContent(draft);
export const sameDrafts = (a: DraftComment[], b: DraftComment[]): boolean => a.map(content).join() === b.map(content).join();

/**
 * The page's drafts after the server announced `incoming`: a draft changed here stays as it is here, the others follow
 * the server. `known` is every version the server may have had until now (its last one, then each save it has not
 * answered), so a late echo of the page's own save never undoes newer typing. `seen` holds the ids this page has shown:
 * one that is gone here was removed here. A draft that is still as an ended review took it goes, whoever has it.
 * Returns `local` itself when page and server agree, and always a new array when they do not, which makes the page save.
 */
export function mergeDrafts(known: DraftComment[][], local: DraftComment[], incoming: DraftComment[], seen: ReadonlySet<string>, ended: DraftComment[] = []): DraftComment[] {
  const find = (drafts: DraftComment[], id: string) => drafts.find((draft) => draft.id === id);
  const hasEnded = (draft: DraftComment) => content(find(ended, draft.id)) === content(draft);
  const changedHere = (draft: DraftComment) => known.some((drafts) => content(find(drafts, draft.id)) !== content(draft));
  const followed = incoming.flatMap((draft) => {
    const here = find(local, draft.id);
    if (here == null) return seen.has(draft.id) ? [] : [draft];
    return [changedHere(here) && !hasEnded(here) ? here : draft];
  });
  const addedHere = local.filter((draft) => find(incoming, draft.id) == null && changedHere(draft));
  const merged = [...followed, ...addedHere].filter((draft) => !hasEnded(draft));
  return sameDrafts(merged, incoming) && sameDrafts(merged, local) ? local : merged;
}

/**
 * The page's summary or outcome after the server announced `incoming`, by the same rule: what changed here stays. A late save can
 * bring back what the `ended` review took; the page then goes on from `empty`.
 */
export function mergeField<T>(known: T[], local: T, incoming: T, ended?: T, empty = incoming): T {
  if (ended !== undefined && local === ended && incoming === ended) return empty;
  return local === ended || known.every((value) => value === local) ? incoming : local;
}

/** A page's drafts that no save has confirmed, with what `mergeDrafts` needs to tell them from the server's. */
export type UnsavedDrafts = { known: ReviewText[]; local: ReviewText; seen: string[] };

/** The drafts to show when a PR opens: the server's, with what the last page could not save before it went away. */
export function resumeDrafts(server: DraftReview, unsaved: UnsavedDrafts | null): DraftReview {
  if (unsaved == null) return server;
  const { known, local, seen } = unsaved;
  return {
    ...server,
    event: mergeField(known.map(({ event }) => event), local.event, server.event),
    body: mergeField(known.map(({ body }) => body), local.body, server.body),
    comments: mergeDrafts(known.map(({ comments }) => comments), local.comments, server.comments, new Set(seen)),
  };
}

/** For a PR that is no longer on screen: of what it left unsaved, the ended review has been dealt with. */
export function endUnsavedDrafts(prKey: string, ended: ReviewText): void {
  const unsaved = loadUnsavedDrafts(prKey);
  if (unsaved != null) storeUnsavedDrafts(prKey, { ...unsaved, known: [ended] });
}

/** By PR, the stored copy this page answers for: another page of the PR may be storing its own. */
const storedHere = new Map<string, string>();

export function loadUnsavedDrafts(prKey: string): UnsavedDrafts | null {
  const stored = readUnsent(`drafts:${prKey}`);
  if (stored == null) return null;
  storedHere.set(prKey, stored);
  return JSON.parse(stored) as UnsavedDrafts;
}

/** Keep the drafts in the browser until a save confirms them; null once none are left. */
export function storeUnsavedDrafts(prKey: string, unsaved: UnsavedDrafts | null): void {
  const name = `drafts:${prKey}`;
  if (unsaved != null) {
    storedHere.set(prKey, JSON.stringify(unsaved));
    storeUnsent(name, storedHere.get(prKey));
  } else if (storedHere.has(prKey)) {
    if (readUnsent(name) === storedHere.get(prKey)) storeUnsent(name, undefined);
    storedHere.delete(prKey);
  }
}

export function draftWatchUrl(pageHref: string, prKey: string): string {
  const url = new URL("/api/draft-review/watch", pageHref);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("prKey", prKey);
  return url.toString();
}

const RECONNECT_MS = 2_000;

/** Receive the PR's drafts whenever Pi or another page changes them, wherever that Pi runs. */
export function useDraftWatch(prKey: string, onDraftReview: (draftReview: DraftReviewUpdate) => void): void {
  const onDraftReviewRef = useRef(onDraftReview);
  useEffect(() => { onDraftReviewRef.current = onDraftReview; }, [onDraftReview]);
  useEffect(() => {
    let socket: WebSocket;
    let reconnect: number | undefined;
    let stopped = false;
    function connect(): void {
      socket = new WebSocket(draftWatchUrl(window.location.href, prKey));
      socket.addEventListener("message", (event) => {
        if (!stopped) onDraftReviewRef.current((JSON.parse(String(event.data)) as { draftReview: DraftReviewUpdate }).draftReview);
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
