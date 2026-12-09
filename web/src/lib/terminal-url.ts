import { fitTerminalContext } from "../../../src/pi-terminal-context";

export type PiTerminalTarget = {
  path: string;
  line: number;
  startLine?: number;
  side: "RIGHT" | "LEFT";
};

/** Build the terminal WebSocket URL for the page at `pageHref`, fitting context to the server's launch limits. */
export function terminalWebSocketUrl(pageHref: string, prKey: string, session: string, headSha: string, context?: string, target?: PiTerminalTarget): string {
  const url = new URL("/api/pi/terminal", pageHref);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("prKey", prKey);
  url.searchParams.set("session", session);
  url.searchParams.set("headSha", headSha);
  if (context != null) url.searchParams.set("context", fitTerminalContext(context));
  if (target != null) {
    url.searchParams.set("path", target.path);
    url.searchParams.set("line", String(target.line));
    if (target.startLine != null) url.searchParams.set("startLine", String(target.startLine));
    url.searchParams.set("side", target.side);
  }
  return url.toString();
}
