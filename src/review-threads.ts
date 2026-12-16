/**
 * GitHub review threads by reply chain: each comment joins the thread of the root it replies to
 * (walking up through replies that are present). A reply whose root was deleted still groups with
 * its siblings under the missing root's id. Threads are ordered by root id, comments oldest first.
 * Pure and shared by the server (discussion text) and the web (thread cards), so both agree on
 * what one thread is.
 */
export function groupReplyThreads<T extends { id: number; in_reply_to_id?: number | null }>(comments: readonly T[]): T[][] {
  const byId = new Map(comments.map((comment) => [comment.id, comment]));
  const rootId = (comment: T): number => {
    let current = comment;
    const seen = new Set<number>();
    while (current.in_reply_to_id != null && !seen.has(current.id)) {
      seen.add(current.id);
      const parent = byId.get(current.in_reply_to_id);
      if (parent == null) return current.in_reply_to_id;
      current = parent;
    }
    return current.id;
  };
  const threads = new Map<number, T[]>();
  for (const comment of comments) {
    const id = rootId(comment);
    threads.set(id, [...(threads.get(id) ?? []), comment]);
  }
  return [...threads.entries()].sort(([a], [b]) => a - b).map(([, thread]) => thread.sort((a, b) => a.id - b.id));
}
