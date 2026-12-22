import { createContext, useCallback, useContext, useSyncExternalStore, type ReactNode } from "react";

import { errorMessage } from "../api";
import { loadUnsent, readUnsent, storeUnsent, unsentName } from "../lib/unsent-storage";

const KEYS_CHANGED = "keys changed";

// Folding a file or thread unmounts its editors, not its unfinished comments, their in-flight writes,
// or how those writes ended. Keep all three per PR while the page lives; typing should only rerender
// editors for the affected comment. Every change of a text also goes to localStorage, one entry per
// comment so two tabs never overwrite each other's, and a change made in another tab shows up here.
function createCommentStore(prKey: string) {
  const prefix = `comment:${prKey}:`;
  const bodies = loadUnsent(prefix);
  let keys = [...bodies.keys()];
  let persistent = true;
  const submitting = new Set<string>();
  const errors = new Map<string, string>();
  const changes = new EventTarget();
  function update(key: string, body: string | undefined): void {
    if (body === undefined) bodies.delete(key);
    else bodies.set(key, body);
    const nextKeys = [...bodies].filter(([, text]) => text.trim().length > 0).map(([name]) => name);
    if (nextKeys.length !== keys.length || nextKeys.some((name, index) => name !== keys[index])) {
      keys = nextKeys;
      changes.dispatchEvent(new Event(KEYS_CHANGED));
    }
    changes.dispatchEvent(new Event(key));
  }
  function subscribe(key: string, listener: () => void) {
    changes.addEventListener(key, listener);
    return () => changes.removeEventListener(key, listener);
  }
  window.addEventListener("storage", (event) => {
    const key = unsentName(event.key, prefix);
    // The stored text, not the event's: an event can arrive after this tab has typed a newer one.
    if (key != null) update(key, readUnsent(prefix + key));
  });
  return {
    /** The comments that have text, as a new array only when that set changes. */
    keys: () => keys,
    subscribeKeys: (listener: () => void) => subscribe(KEYS_CHANGED, listener),
    /** False once the browser refused to store a text: it then lasts only as long as this page. */
    isPersistent: () => persistent,
    get: (key: string) => bodies.get(key),
    set(key: string, body: string | undefined) {
      if (body === bodies.get(key)) return;
      persistent = storeUnsent(prefix + key, body?.trim() ? body : undefined);
      update(key, body);
    },
    isSubmitting: (key: string) => submitting.has(key),
    setSubmitting(key: string, value: boolean) {
      if (value === submitting.has(key)) return;
      if (value) submitting.add(key);
      else submitting.delete(key);
      changes.dispatchEvent(new Event(key));
    },
    getError: (key: string) => errors.get(key) ?? null,
    setError(key: string, error: string | null) {
      if (error === (errors.get(key) ?? null)) return;
      if (error === null) errors.delete(key);
      else errors.set(key, error);
      changes.dispatchEvent(new Event(key));
    },
    subscribe,
  };
}

type CommentStore = ReturnType<typeof createCommentStore>;
const stores = new Map<string, CommentStore>();

/** One store per PR for the life of the page, so going Home ends no unfinished comment. */
export function unfinishedComments(prKey: string): CommentStore {
  const store = stores.get(prKey) ?? createCommentStore(prKey);
  stores.set(prKey, store);
  return store;
}

const UnfinishedComments = createContext<CommentStore | null>(null);

export function UnfinishedCommentsProvider({ prKey, children }: { prKey: string; children: ReactNode }) {
  return <UnfinishedComments.Provider value={unfinishedComments(prKey)}>{children}</UnfinishedComments.Provider>;
}

function useCommentStore(key: string) {
  const store = useContext(UnfinishedComments);
  if (!store) throw new Error("Missing unfinished comment provider");
  const subscribe = useCallback((listener: () => void) => store.subscribe(key, listener), [store, key]);
  return { store, subscribe };
}

export function useUnfinishedComment(key: string): [string | undefined, (value: string | undefined) => void] {
  const { store, subscribe } = useCommentStore(key);
  return [useSyncExternalStore(subscribe, () => store.get(key)), value => store.set(key, value)];
}

/**
 * Whether a write for `key` is in flight, the error its last write threw, and a runner that starts
 * `write` only when none is in flight. Shared by every view of the comment, so remounting or a second
 * view can neither submit it twice nor miss how the write ended.
 */
export function useCommentSubmission(key: string): { submitting: boolean; error: string | null; submit: (write: () => Promise<void>) => Promise<void>; clearError: () => void } {
  const { store, subscribe } = useCommentStore(key);
  const submitting = useSyncExternalStore(subscribe, () => store.isSubmitting(key));
  const error = useSyncExternalStore(subscribe, () => store.getError(key));
  async function submit(write: () => Promise<void>): Promise<void> {
    if (store.isSubmitting(key)) return;
    store.setSubmitting(key, true);
    store.setError(key, null);
    try {
      await write();
    } catch (err) {
      store.setError(key, errorMessage(err));
    } finally {
      store.setSubmitting(key, false);
    }
  }
  return { submitting, error, submit, clearError: () => store.setError(key, null) };
}
