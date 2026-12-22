import { useEffect, useRef, useState } from "react";

import { api, errorMessage } from "../api";
import { draftWatchUrl, type HerdrPage } from "../lib/herdr";
import type { DraftReview } from "../types";
import { Button } from "./Button";

export type HerdrPi = { open: () => Promise<void>; opening: boolean; error: string | null };

/** The PR's own Pi, in a Herdr terminal beside this page. Null in an ordinary browser. */
export function useHerdrPi(page: HerdrPage | null, prKey: string, headSha: string): HerdrPi | null {
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => setError(null), [prKey]);
  if (page == null) return null;
  async function open(): Promise<void> {
    setOpening(true);
    setError(null);
    try {
      await api("/api/pi/terminal/herdr", { method: "POST", body: JSON.stringify({ prKey, headSha, pane: page?.pane }) });
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setOpening(false);
    }
  }
  return { open, opening, error };
}

export function OpenPiButton({ pi, className }: { pi: HerdrPi; className?: string }) {
  return <Button variant="muted" className={`small-muted-button ${className ?? ""}`} title="Open this pull request's Pi in a Herdr terminal beside this page, or go to it" disabled={pi.opening} onClick={() => void pi.open()}>{pi.opening ? "Opening Pi…" : "Open Pi"}</Button>;
}

const RECONNECT_MS = 2_000;

/** Receive the drafts Pi writes while it runs in Herdr, where no terminal connection carries them to this page. */
export function useDraftWatch(prKey: string | null, onDraftReview: (draftReview: DraftReview) => void): void {
  const onDraftReviewRef = useRef(onDraftReview);
  useEffect(() => { onDraftReviewRef.current = onDraftReview; }, [onDraftReview]);
  useEffect(() => {
    if (prKey == null) return;
    let socket: WebSocket;
    let reconnect: number | undefined;
    let stopped = false;
    function connect(watched: string): void {
      socket = new WebSocket(draftWatchUrl(window.location.href, watched));
      socket.addEventListener("message", (event) => {
        if (!stopped) onDraftReviewRef.current((JSON.parse(String(event.data)) as { draftReview: DraftReview }).draftReview);
      });
      socket.addEventListener("close", () => { if (!stopped) reconnect = window.setTimeout(() => connect(watched), RECONNECT_MS); });
    }
    connect(prKey);
    return () => {
      stopped = true;
      window.clearTimeout(reconnect);
      socket.close();
    };
  }, [prKey]);
}
