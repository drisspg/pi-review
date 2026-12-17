import { createContext, useCallback, useContext, useState, useSyncExternalStore, type ReactNode } from "react";

// Folding a file or thread unmounts its editors, not its unfinished comments. Keep them
// in memory for this PR; typing should only rerender editors for the affected comment.
function createCommentStore() {
  const bodies = new Map<string, string>();
  const changes = new EventTarget();
  return {
    get: (key: string) => bodies.get(key),
    set(key: string, body: string | undefined) {
      if (body === bodies.get(key)) return;
      if (body === undefined) bodies.delete(key);
      else bodies.set(key, body);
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

export function useUnfinishedComment(key: string): [string | undefined, (value: string | undefined) => void] {
  const store = useContext(UnfinishedComments);
  if (!store) throw new Error("Missing unfinished comment provider");
  const subscribe = useCallback((listener: () => void) => store.subscribe(key, listener), [store, key]);
  return [useSyncExternalStore(subscribe, () => store.get(key)), value => store.set(key, value)];
}
