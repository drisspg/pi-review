import { useEffect, useState } from "react";

import { api, errorMessage } from "../api";
import type { HerdrPage } from "../lib/herdr";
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

export function OpenPiButton({ pi }: { pi: HerdrPi }) {
  return <Button variant="muted" className="small-muted-button" title="Open this pull request's Pi in a Herdr terminal beside this page, or go to it" disabled={pi.opening} onClick={() => void pi.open()}>{pi.opening ? "Opening Pi…" : "Open Pi"}</Button>;
}
