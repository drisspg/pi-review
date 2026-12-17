import { createContext, useCallback, useContext, useState, useSyncExternalStore, type ReactNode } from "react";

// Folding a file or thread unmounts its editors, not its unfinished comments or their in-flight
// writes. Keep both in memory for this PR; typing should only rerender editors for the affected comment.
function createCommentStore() {
  const bodies = new Map<string, string>();
  const submitting = new Set<string>();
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
 * Whether a write for `key` is in flight, and a runner that starts `write` only when none is.
 * Shared by every view of the comment, so remounting or a second view cannot submit it twice.
 */
export function useCommentSubmission(key: string): [boolean, (write: () => Promise<void>) => Promise<void>] {
  const { store, subscribe } = useCommentStore(key);
  const submitting = useSyncExternalStore(subscribe, () => store.isSubmitting(key));
  async function submit(write: () => Promise<void>): Promise<void> {
    if (store.isSubmitting(key)) return;
    store.setSubmitting(key, true);
    try {
      await write();
    } finally {
      store.setSubmitting(key, false);
    }
  }
  return [submitting, submit];
}
