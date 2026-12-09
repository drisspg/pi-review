/** Size contract for the system-prompt context a browser passes when opening a Pi terminal. */

/** Server-side cap on the decoded context, in UTF-16 code units. */
export const MAX_TERMINAL_CONTEXT_CHARS = 6_000;
/** The context travels percent-encoded in the WebSocket URL; keep it well under Node's 16 KiB header limit. */
export const MAX_TERMINAL_CONTEXT_ENCODED_BYTES = 8_000;

const TRUNCATION_NOTE = "\n\n[Context truncated to fit the terminal launch limit.]";

function fits(context: string): boolean {
  return context.length <= MAX_TERMINAL_CONTEXT_CHARS && encodeURIComponent(context).length <= MAX_TERMINAL_CONTEXT_ENCODED_BYTES;
}

/** Fit terminal context within both limits, keeping its start and marking any cut. */
export function fitTerminalContext(context: string): string {
  const trimmed = context.trim();
  if (fits(trimmed)) return trimmed;
  const cut = (length: number) => trimmed.slice(0, length).trimEnd() + TRUNCATION_NOTE;
  let low = 0;
  let high = MAX_TERMINAL_CONTEXT_CHARS - TRUNCATION_NOTE.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (fits(cut(mid))) low = mid;
    else high = mid - 1;
  }
  return cut(low);
}
