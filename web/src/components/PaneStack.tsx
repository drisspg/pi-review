import { Fragment, useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";

import { moveDivider, paneWeight, parsePaneWeights, type PaneSize, type PaneWeights } from "../lib/pane-split";

/** Every pane gets at least `minHeight` px. A pane that is not resizable is as tall as its content, about `minHeight`. */
export type Pane = { id: string; label: string; minHeight: number; resizable: boolean; content: ReactNode };

/** Height of a divider, and of the gap where there is none: --space-3. */
const GAP = 12;
const KEY_STEP = 16;
const KEY_STEP_LARGE = 64;

/**
 * Panes stacked in the available height, with a draggable divider between each two resizable ones.
 * The stack starts with the default sizes in styles.css; a resize is kept in localStorage under
 * `storageKey`, and double-clicking a divider returns to the defaults.
 */
export function PaneStack({ storageKey, panes }: { storageKey: string; panes: Pane[] }) {
  const stackRef = useRef<HTMLDivElement | null>(null);
  const [weights, setWeights] = useState<PaneWeights | null>(() => parsePaneWeights(localStorage.getItem(storageKey)));
  // Every move is measured from where the drag began, so clamping at a minimum never makes the divider drift.
  const drag = useRef<{ pointerId: number; upper: number; startY: number; sizes: PaneSize[]; from: PaneWeights | null; to: PaneWeights | null } | null>(null);
  const resizable = panes.filter((pane) => pane.resizable);
  const split = resizable.length > 1 ? weights : null;
  const resizableIds = resizable.map((pane) => pane.id).join();

  function measure(): PaneSize[] {
    return resizable.map(({ id, minHeight }) => ({ id, minHeight, height: stackRef.current?.querySelector(`:scope > [data-pane="${id}"]`)?.getBoundingClientRect().height ?? 0 }));
  }

  function save(next: PaneWeights | null): void {
    setWeights(next);
    if (next == null) localStorage.removeItem(storageKey);
    else localStorage.setItem(storageKey, JSON.stringify(next));
  }

  useEffect(() => {
    // The dividers' positions follow layout, which React does not know: report them to assistive technology here.
    const observer = new ResizeObserver(() => {
      const sizes = measure();
      stackRef.current?.querySelectorAll(":scope > .pane-divider").forEach((divider, upper) => {
        const available = sizes[upper].height + sizes[upper + 1].height;
        if (available > 0) divider.setAttribute("aria-valuenow", String(Math.round(100 * sizes[upper].height / available)));
      });
    });
    stackRef.current?.querySelectorAll(":scope > .pane.resizable").forEach((pane) => observer.observe(pane));
    return () => {
      observer.disconnect();
      // A drag measured other panes, and its divider may be gone without an event.
      cancelDrag();
    };
  }, [resizableIds]);

  function startDrag(event: PointerEvent<HTMLDivElement>, upper: number): void {
    if (event.button !== 0 || drag.current != null) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { pointerId: event.pointerId, upper, startY: event.clientY, sizes: measure(), from: weights, to: null };
  }

  function moveDrag(event: PointerEvent<HTMLDivElement>): void {
    const current = drag.current;
    if (current?.pointerId !== event.pointerId || (current.to == null && event.clientY === current.startY)) return;
    current.to = moveDivider(current.from, current.sizes, current.upper, event.clientY - current.startY);
    setWeights(current.to);
  }

  function endDrag(event: PointerEvent<HTMLDivElement>): void {
    if (drag.current?.pointerId !== event.pointerId) return;
    if (drag.current.to != null) save(drag.current.to);
    drag.current = null;
  }

  /** Only a release keeps a drag; an interrupted one goes back to where it began. */
  function cancelDrag(): void {
    if (drag.current?.to != null) setWeights(drag.current.from);
    drag.current = null;
  }

  function moveByKey(event: KeyboardEvent<HTMLDivElement>, upper: number): void {
    const step = event.shiftKey ? KEY_STEP_LARGE : KEY_STEP;
    const delta = { ArrowUp: -step, ArrowDown: step, Home: -Infinity, End: Infinity }[event.key];
    if (delta == null) return;
    event.preventDefault();
    save(moveDivider(weights, measure(), upper, delta));
  }

  const stackStyle = { "--pane-stack-min-height": `${panes.reduce((sum, pane) => sum + pane.minHeight, GAP * (panes.length - 1))}px` } as CSSProperties;
  return <div ref={stackRef} className={`pane-stack${split != null ? " resized" : ""}`} style={stackStyle}>{panes.map((pane) => {
    const upper = resizable.indexOf(pane);
    const below = upper < 0 ? undefined : resizable[upper + 1];
    const style = { "--pane-min-height": `${pane.minHeight}px`, ...(split != null && { "--pane-weight": paneWeight(split, pane.id) }) } as CSSProperties;
    return <Fragment key={pane.id}>
      <div className={`pane${pane.resizable ? " resizable" : ""}${upper >= 0 && below == null ? " fill" : ""}`} data-pane={pane.id} style={style}>{pane.content}</div>
      {below != null && <div className="pane-divider" role="separator" tabIndex={0} aria-orientation="horizontal" aria-label={`Resize ${pane.label} and ${below.label}`} title="Drag to resize; double-click to reset"
        onPointerDown={(event) => startDrag(event, upper)} onPointerMove={moveDrag} onPointerUp={endDrag} onLostPointerCapture={(event) => { if (drag.current?.pointerId === event.pointerId) cancelDrag(); }}
        // Neither select text nor take the keyboard from the terminal.
        onMouseDown={(event) => event.preventDefault()}
        onDoubleClick={() => save(null)} onKeyDown={(event) => moveByKey(event, upper)} />}
    </Fragment>;
  })}</div>;
}
