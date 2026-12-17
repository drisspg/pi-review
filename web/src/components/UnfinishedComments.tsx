import { createContext, useCallback, useContext, useState, useSyncExternalStore, type ReactNode } from "react";

import { errorMessage } from "../api";

// Folding a file or thread unmounts its editors, not its unfinished comments, their in-flight writes,
// or how those writes ended. Keep all three in memory for this PR; typing should only rerender editors
// for the affected comment.
function createCommentStore() {
  const bodies = new Map<string, string>();
  const submitting = new Set<string>();
  const errors = new Map<string, string>();
  const changes = new EventTarget();
  return {
    get: (key: string) => bodies.get(key),
    set(key: string, body: string | undefined) {
      if (body === bodies.get(key)) return;
      if (body === undefined) bodies.delete(key);
      else bodies.set(key, body);
      changes.dispatchEvent(new Event(key));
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
    subscribe(key: string, listener: () => void) {
      changes.addEventListener(key, listener);
      return () => changes.removeEventListener(key, listener);
    },
  };
}

const UnfinishedComments = createContext<ReturnType<typeof createCommentStore> | null>(null);

export function UnfinishedCommentsProvider({ children }: { children: ReactNode }) {
  const [store] = useState(createCommentStore);
  return <UnfinishedComments.Provider value={store}>{children}</UnfinishedComments.Provider>;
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
