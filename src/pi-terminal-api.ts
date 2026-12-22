import type { HerdrTerminalResult } from "./herdr-terminals.js";
import { parsePiTerminalRequest, type PiTerminalRequest } from "./pi-terminal.js";

export type PiTerminalApiDeps = {
  deleteSession: (prKey: string, session: string) => Promise<void>;
  openInHerdr: (request: PiTerminalRequest, pane?: string) => Promise<HerdrTerminalResult>;
};

export type PiTerminalApi = ReturnType<typeof createPiTerminalApi>;

export function createPiTerminalApi(deps: PiTerminalApiDeps) {
  async function remove(payload: Record<string, unknown>): Promise<{ ok: true }> {
    if (typeof payload.prKey !== "string" || payload.prKey.trim().length === 0 || typeof payload.session !== "string" || payload.session.trim().length === 0) throw new Error("Expected terminal prKey and session");
    await deps.deleteSession(payload.prKey.trim(), payload.session.trim());
    return { ok: true };
  }

  /** Launch or focus the PR's own Pi (the review panel's terminal) in Herdr. */
  async function openInHerdr(payload: Record<string, unknown>): Promise<HerdrTerminalResult> {
    const { prKey, headSha } = payload;
    if (typeof prKey !== "string" || typeof headSha !== "string") throw new Error("Expected prKey and headSha");
    // The same validation as a browser terminal's connection URL.
    const request = parsePiTerminalRequest(`/api/pi/terminal?${new URLSearchParams({ prKey, headSha })}`);
    if (request == null) throw new Error("Expected a valid prKey and headSha");
    if (payload.pane !== undefined && typeof payload.pane !== "string") throw new Error("Expected pane to be a Herdr pane id");
    return deps.openInHerdr(request, payload.pane);
  }

  return { openInHerdr, remove };
}
