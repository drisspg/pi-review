/** Relative heights of resized panes, by pane id. Panes on screen share the space in these ratios. */
export type PaneWeights = Readonly<Record<string, number>>;

export type PaneSize = { id: string; height: number; minHeight: number };

/** A pane that was absent when the others were resized (no review yet) gets their average share. */
export function paneWeight(weights: PaneWeights, id: string): number {
  const known = Object.values(weights);
  return weights[id] ?? known.reduce((sum, weight) => sum + weight, 0) / known.length;
}

/**
 * Weights after dragging the divider below `panes[upper]` by `delta` pixels: only the two panes it separates
 * change, neither below its minimum. Weights of panes not in `panes` keep their ratio to the ones that are.
 */
export function moveDivider(weights: PaneWeights | null, panes: PaneSize[], upper: number, delta: number): PaneWeights {
  const [above, below] = [panes[upper], panes[upper + 1]];
  const available = above.height + below.height;
  const height = Math.max(above.minHeight, Math.min(available - below.minHeight, above.height + delta));
  const next: Record<string, number> = {};
  if (weights != null) {
    const shownHeight = panes.reduce((sum, pane) => sum + pane.height, 0);
    const shownWeight = panes.reduce((sum, pane) => sum + paneWeight(weights, pane.id), 0);
    for (const [id, weight] of Object.entries(weights)) next[id] = weight * shownHeight / shownWeight;
  }
  for (const pane of panes) next[pane.id] = pane.height;
  next[above.id] = height;
  next[below.id] = Math.max(below.minHeight, available - height);
  return next;
}

export function parsePaneWeights(stored: string | null): PaneWeights | null {
  try {
    const value = JSON.parse(stored ?? "null") as unknown;
    if (value == null || typeof value !== "object" || Array.isArray(value)) return null;
    const weights = Object.values(value);
    // Flex growth factors that add up to less than 1 would leave the stack partly empty.
    return weights.length > 0 && weights.every((weight) => Number.isFinite(weight) && weight >= 1) ? value as PaneWeights : null;
  } catch {
    return null;
  }
}
