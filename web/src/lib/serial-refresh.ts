/**
 * Serial refreshes that never apply a stale snapshot. A refresh requested while one is in flight
 * is not dropped: one more runs after it, in the strongest mode requested (`stronger`). A
 * response whose request began before a local write (`invalidate`) is discarded and fetched
 * again, since GitHub may not have had that write yet when it answered. `fetch` reads the current
 * view, so a follow-up after a view switch serves the new view.
 */
export function createSerialRefresh<Mode, Data>({ fetch, apply, onBusy, stronger = (a) => a }: {
  fetch: (mode: Mode) => Promise<Data>;
  /** Merges two requested modes into the one a single follow-up should use. */
  stronger?: (pending: Mode, requested: Mode) => Mode;
  /** Returns false when the result no longer belongs to the current view; nothing more is fetched. */
  apply: (data: Data) => boolean | Promise<boolean>;
  onBusy?: (busy: boolean) => void;
}) {
  let running = false;
  /** The follow-up requested while running, if any. */
  let pending: Mode | null = null;
  let generation = 0;
  async function refresh(mode: Mode, followUp: Mode): Promise<void> {
    if (running) {
      pending = pending == null ? mode : stronger(pending, mode);
      return;
    }
    running = true;
    onBusy?.(true);
    try {
      let next: Mode | null = mode;
      while (next != null) {
        const started = generation;
        const data = await fetch(next);
        // A discarded result (stale, or for another view) still owes any requested follow-up.
        const stale = started !== generation || !(await apply(data));
        next = pending ?? (started !== generation ? followUp : null);
        pending = null;
        if (stale && next == null) return;
      }
    } finally {
      running = false;
      onBusy?.(false);
    }
  }
  return { refresh, invalidate: () => { generation += 1; } };
}
