import type { HerdrTerminalResult } from "./herdr-terminals.js";
import { inputFromBody } from "./http.js";
import { parsePullRequestRef, prKey } from "./pr.js";
import { parsePiTerminalRequest, type PiTerminalRequest } from "./pi-terminal.js";

export type PiTerminalApiDeps = {
  deleteSession: (prKey: string, session: string) => Promise<void>;
  openInHerdr: (request: PiTerminalRequest, pane?: string) => Promise<HerdrTerminalResult>;
  closeInHerdr: (prKey: string, whileWorking: boolean) => Promise<void>;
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
    const { prKey: key, headSha } = payload;
    if (typeof key !== "string" || typeof headSha !== "string") throw new Error("Expected prKey and headSha");
    // The same validation as a browser terminal's connection URL.
    const request = parsePiTerminalRequest(`/api/pi/terminal?${new URLSearchParams({ prKey: key, headSha })}`);
    if (request == null) throw new Error("Expected a valid prKey and headSha");
    if (payload.pane !== undefined && typeof payload.pane !== "string") throw new Error("Expected pane to be a Herdr pane id");
    return deps.openInHerdr(request, payload.pane);
  }

  /** Close the PR's Pi in Herdr, for a PR that cannot open until its checkout may change. */
  async function closeInHerdr(payload: Record<string, unknown>): Promise<{ ok: true }> {
    await deps.closeInHerdr(prKey(parsePullRequestRef(inputFromBody(payload))), payload.whileWorking === true);
    return { ok: true };
  }

  return { closeInHerdr, openInHerdr, remove };
}
