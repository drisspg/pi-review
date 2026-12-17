/**
 * Serial refreshes that never apply a stale snapshot. A refresh requested while one is in flight
 * is not dropped: one more runs after it. A response whose request began before a local write
 * (`invalidate`) is discarded and fetched again, since GitHub may not have had that write yet
 * when it answered.
 */
export function createSerialRefresh<Mode, Data>({ fetch, apply, onBusy }: {
  fetch: (mode: Mode) => Promise<Data>;
  /** Returns false when the result no longer belongs to the current view; nothing more is fetched. */
  apply: (data: Data) => boolean | Promise<boolean>;
  onBusy?: (busy: boolean) => void;
}) {
  let running = false;
  let again = false;
  let generation = 0;
  async function refresh(mode: Mode, followUp: Mode): Promise<void> {
    if (running) {
      again = true;
      return;
    }
    running = true;
    onBusy?.(true);
    try {
      let next: Mode | null = mode;
      while (next != null) {
        again = false;
        const started = generation;
        const data = await fetch(next);
        next = null;
        if (started !== generation) next = followUp;
        else if (!(await apply(data))) return;
        if (again) next = followUp;
      }
    } finally {
      running = false;
      onBusy?.(false);
    }
  }
  return { refresh, invalidate: () => { generation += 1; } };
}
