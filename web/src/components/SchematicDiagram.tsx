/**
 * Renders a fenced ```schematic JSON block as an interactive React Flow canvas.
 *
 * Nodes are DOM cards (crisp at any zoom, styled by the app's design tokens)
 * laid out by ELK after a hidden measurement pass, and cards with a file:line
 * ref open that location like the markdown file-reference links do.
 */
import "@xyflow/react/dist/style.css";

import {
  Background,
  BackgroundVariant,
  Controls,
  Handle,
  MarkerType,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useNodesInitialized,
  useNodesState,
  useReactFlow,
  useStore,
  type Edge,
  type Node,
  type NodeProps,
} from "@xyflow/react";
import ELK, { type ElkNode } from "elkjs/lib/elk.bundled.js";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { errorMessage, openFileInEditor } from "../api";
import { parseSchematic, type Schematic, type SchematicDirection, type SchematicNodeKind } from "../../../src/schematic";
import { cssVar } from "../lib/dom";
import type { FileLinkContext } from "./MarkdownContext";

type CardData = { label: string; detail?: string; refText?: string; kind: SchematicNodeKind; direction: SchematicDirection };
type CardNode = Node<CardData, "card">;
type FrameNode = Node<{ label: string }, "frame">;

function SchematicCard({ data }: NodeProps<CardNode>) {
  const horizontal = data.direction === "right";
  return <div className={`schematic-card schematic-kind-${data.kind}${data.refText == null ? "" : " has-ref"}`} title={data.refText == null ? undefined : "Open in VS Code"}>
    <Handle type="target" position={horizontal ? Position.Left : Position.Top} className="schematic-handle" isConnectable={false} />
    <span className="schematic-card-label">{data.label}</span>
    {data.detail != null && <span className="schematic-card-detail">{data.detail}</span>}
    {data.refText != null && <span className="schematic-card-ref">{data.refText}</span>}
    <Handle type="source" position={horizontal ? Position.Right : Position.Bottom} className="schematic-handle" isConnectable={false} />
  </div>;
}

function SchematicFrame({ data }: NodeProps<FrameNode>) {
  return <div className="schematic-frame"><span className="schematic-frame-label">{data.label}</span></div>;
}

const nodeTypes = { card: SchematicCard, frame: SchematicFrame };

function flowNodes(schematic: Schematic): Node[] {
  // Group frames must precede their children: React Flow resolves parentId
  // against nodes already seen in the array.
  const frames: Node[] = schematic.groups.map((group) => ({
    id: group.id,
    type: "frame",
    position: { x: 0, y: 0 },
    data: { label: group.label },
    draggable: false,
    selectable: false,
    zIndex: -1,
  }));
  const cards: Node[] = schematic.nodes.map((node) => ({
    id: node.id,
    type: "card",
    position: { x: 0, y: 0 },
    parentId: node.group,
    data: { label: node.label, detail: node.detail, refText: node.ref, kind: node.kind, direction: schematic.direction },
  }));
  return [...frames, ...cards];
}

/** One legend row per source and label, so a fan-out sharing one label reads as one connection. */
function legendRows(schematic: Schematic): Array<{ from: string; to: string; label: string }> {
  // parseSchematic drops edges with unknown endpoints, so every endpoint has a title.
  const title = new Map(schematic.nodes.map((node) => [node.id, node.label]));
  const rows = new Map<string, { from: string; to: string[]; label: string }>();
  for (const edge of schematic.edges) {
    if (edge.label == null) continue;
    const key = JSON.stringify([edge.from, edge.label]);
    const row = rows.get(key) ?? { from: title.get(edge.from)!, to: [], label: edge.label };
    row.to.push(title.get(edge.to)!);
    rows.set(key, row);
  }
  return [...rows.values()].map((row) => ({ ...row, to: row.to.join(", ") }));
}

function flowEdges(schematic: Schematic): Edge[] {
  const markerColor = cssVar("--muted", "#8b949e");
  return schematic.edges.map((edge, index) => ({
    id: `edge-${index}`,
    source: edge.from,
    target: edge.to,
    label: edge.label,
    className: `schematic-edge-${edge.kind}`,
    markerEnd: { type: MarkerType.ArrowClosed, width: 15, height: 15, color: markerColor },
  }));
}

const elk = new ELK();

type Placement = { x: number; y: number; width?: number; height?: number };
type ElkLayout = { placements: Map<string, Placement>; width: number; height: number };

const FIT = { padding: 0.1, maxZoom: 1.25 };
/** Room for the zoom controls; a width-bound diagram shorter than this keeps the rest as margin. */
const MIN_CANVAS_H = 120;
const MAX_CANVAS_H = 680;
/** Share of the canvas the fitted content fills: React Flow's numeric fitView padding p leaves viewport / (1 + p). */
const FILL = 1 / (1 + FIT.padding);
/** Widest gap between layers reserved for an edge label; longer labels go to the legend instead. */
const MAX_LABEL_GAP = 240;

/** Canvas height that shows a layout at its fitted zoom, so a width-bound diagram does not float in dead space. */
function canvasHeightFor(layout: { width: number; height: number }, canvasWidth: number): number {
  return Math.round(Math.min(Math.max((layout.height * fittedZoom(layout, canvasWidth)) / FILL, MIN_CANVAS_H), MAX_CANVAS_H));
}

/** The zoom fitView lands on for a layout in a canvas this wide, its height free up to the cap. */
function fittedZoom(layout: { width: number; height: number }, canvasWidth: number): number {
  return Math.min(FIT.maxZoom, (FILL * canvasWidth) / Math.max(layout.width, 1), (FILL * MAX_CANVAS_H) / Math.max(layout.height, 1));
}

/** ELK layered layout over the measured node sizes; group coordinates stay parent-relative like React Flow wants. */
async function elkPlacements(schematic: Schematic, measured: Node[]): Promise<ElkLayout> {
  const size = new Map(measured.map((node) => [node.id, { width: node.measured?.width ?? 200, height: node.measured?.height ?? 56 }]));
  const leaf = (id: string) => ({ id, ...size.get(id) });
  // Edge labels sit at the midpoint between layers; left to right, the gap must fit the longest one
  // or it paints under the next card. Approximate its width from the label font (--text-sm).
  const longestLabel = Math.max(0, ...schematic.edges.map((edge) => edge.label?.length ?? 0));
  const betweenLayers = schematic.direction === "right" ? Math.min(MAX_LABEL_GAP, Math.max(88, Math.ceil(longestLabel * 7) + 40)) : 88;
  // ELK applies spacing per hierarchy level, so groups need it too.
  const spacing = {
    "elk.layered.spacing.nodeNodeBetweenLayers": String(betweenLayers),
    "elk.layered.spacing.edgeNodeBetweenLayers": "32",
    "elk.spacing.nodeNode": "44",
    "elk.spacing.edgeNode": "36",
    "elk.spacing.edgeEdge": "20",
  };
  const graph: ElkNode = {
    id: "root",
    layoutOptions: {
      "elk.algorithm": "layered",
      "elk.direction": schematic.direction === "down" ? "DOWN" : "RIGHT",
      ...spacing,
      "elk.spacing.componentComponent": "56",
      "elk.hierarchyHandling": "INCLUDE_CHILDREN",
    },
    children: [
      ...schematic.groups.map((group) => ({
        id: group.id,
        // Top padding reserves room for the frame label.
        layoutOptions: { ...spacing, "elk.padding": "[top=44,left=20,bottom=20,right=20]" },
        children: schematic.nodes.filter((node) => node.group === group.id).map((node) => leaf(node.id)),
      })),
      ...schematic.nodes.filter((node) => node.group == null).map((node) => leaf(node.id)),
    ],
    edges: schematic.edges.map((edge, index) => ({ id: `edge-${index}`, sources: [edge.from], targets: [edge.to] })),
  };
  const layout = await elk.layout(graph);
  const placements = new Map<string, Placement>();
  for (const child of layout.children ?? []) {
    placements.set(child.id, { x: child.x ?? 0, y: child.y ?? 0, width: child.width, height: child.height });
    for (const grandchild of child.children ?? []) placements.set(grandchild.id, { x: grandchild.x ?? 0, y: grandchild.y ?? 0 });
  }
  return { placements, width: layout.width ?? 0, height: layout.height ?? 0 };
}

function SchematicFlow({ schematic, canvasHeight, onOpenRef, onCanvasHeight, onLabelCrowding }: { schematic: Schematic; canvasHeight: number | null; onOpenRef?: (ref: string) => void; onCanvasHeight: (height: number) => void; onLabelCrowding: (crowded: boolean) => void }) {
  const [nodes, setNodes, onNodesChange] = useNodesState(useMemo(() => flowNodes(schematic), [schematic]));
  const edges = useMemo(() => flowEdges(schematic), [schematic]);
  const nodesInitialized = useNodesInitialized();
  const { getNodes, fitView } = useReactFlow();
  const [laidOut, setLaidOut] = useState(false);
  const [fitted, setFitted] = useState(false);
  const flowRef = useRef<HTMLDivElement | null>(null);
  const interactedRef = useRef(false);
  const layoutRef = useRef<ElkLayout | null>(null);

  // Nodes render hidden at the origin first so ELK can lay out real DOM sizes.
  useEffect(() => {
    if (!nodesInitialized || laidOut) return;
    let cancelled = false;
    const canvasWidth = flowRef.current?.clientWidth || 800;
    void elkPlacements(schematic, getNodes()).then((layout) => {
      if (cancelled) return;
      layoutRef.current = layout;
      setNodes((current) => current.map((node) => {
        const placement = layout.placements.get(node.id);
        if (placement == null) return node;
        if (node.type === "frame") return { ...node, position: { x: placement.x, y: placement.y }, style: { width: placement.width, height: placement.height } };
        return { ...node, position: { x: placement.x, y: placement.y } };
      }));
      onCanvasHeight(canvasHeightFor(layout, canvasWidth));
      setLaidOut(true);
    });
    return () => { cancelled = true; };
  }, [nodesInitialized, laidOut, schematic, getNodes, setNodes, onCanvasHeight]);

  // Fit only after the canvas has resized to the laid-out content; fitting
  // earlier measures the pre-resize container and leaves the diagram clipped.
  // Double rAF gives React Flow's ResizeObserver a frame to pick up the size.
  useEffect(() => {
    if (!laidOut || canvasHeight == null) return;
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        void fitView(FIT);
        setFitted(true);
      });
    });
    return () => cancelAnimationFrame(frame);
  }, [laidOut, canvasHeight, fitView]);

  // The canvas resizes after the initial fit (streamed sibling panels settle,
  // fonts load, window resizes); keep the diagram fitted until the user takes
  // over with their own pan/zoom.
  useEffect(() => {
    if (!fitted) return;
    const el = flowRef.current;
    if (el == null) return;
    let frame = 0;
    const observer = new ResizeObserver(() => {
      if (interactedRef.current) return;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        // A new width changes the fitted zoom, so resize the canvas too; a changed height refits through the effect above.
        if (layoutRef.current != null) onCanvasHeight(canvasHeightFor(layoutRef.current, el.clientWidth));
        void fitView(FIT);
      });
    });
    observer.observe(el);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [fitted, fitView, onCanvasHeight]);

  // Crossing edges may share a midpoint. Keep SVG labels measurable when
  // hidden so zooming or dragging can restore labels that fit on the canvas.
  const zoom = useStore(state => state.transform[2]);
  useEffect(() => {
    if (!fitted) return;
    const frame = requestAnimationFrame(() => {
      const labels = Array.from(flowRef.current!.querySelectorAll(".react-flow__edge-textwrapper"));
      const boxes = labels.map(el => el.getBoundingClientRect());
      const overlaps = boxes.some((a, i) => boxes.some((b, j) => j < i && a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom));
      const text = labels[0]?.querySelector("text");
      const tooSmall = text != null && zoom * parseFloat(getComputedStyle(text).fontSize) < parseFloat(cssVar("--text-xs", "11px"));
      onLabelCrowding(overlaps || tooSmall);
    });
    return () => cancelAnimationFrame(frame);
  }, [fitted, nodes, zoom, onLabelCrowding]);

  // Stable handlers keep React Flow's memoized node wrappers from re-rendering every node.
  const onMoveStart = useCallback((event: unknown) => {
    if (event != null) interactedRef.current = true;
  }, []);
  const onNodeDragStart = useCallback(() => {
    interactedRef.current = true;
  }, []);
  const onNodeClick = useCallback((_: unknown, node: Node) => {
    const ref = (node.data as Partial<CardData>).refText;
    if (ref != null) onOpenRef?.(ref);
  }, [onOpenRef]);

  return <ReactFlow
    ref={flowRef}
    className={fitted ? undefined : "schematic-measuring"}
    onMoveStart={onMoveStart}
    onNodeDragStart={onNodeDragStart}
    nodes={nodes}
    edges={edges}
    onNodesChange={onNodesChange}
    nodeTypes={nodeTypes}
    nodesConnectable={false}
    edgesFocusable={false}
    minZoom={0.2}
    maxZoom={2}
    // The diagram sits in a scrolling review: the wheel scrolls the page; zoom with pinch or the controls.
    zoomOnScroll={false}
    preventScrolling={false}
    onNodeClick={onNodeClick}
  >
    <Background variant={BackgroundVariant.Dots} gap={18} size={1} />
    <Controls showInteractive={false} fitViewOptions={FIT} />
  </ReactFlow>;
}

export function SchematicDiagram({ code, fileLinks }: { code: string; fileLinks?: FileLinkContext }) {
  const parsed = useMemo<{ schematic: Schematic } | { error: string }>(() => {
    try {
      return { schematic: parseSchematic(code) };
    } catch (err) {
      return { error: errorMessage(err) };
    }
  }, [code]);

  // The layout sizes the canvas to the fitted diagram; the CSS clamp only pre-sizes it.
  const [showLegend, setShowLegend] = useState(false);
  const [canvasHeight, setCanvasHeight] = useState<number | null>(null);

  if ("error" in parsed) {
    return <div className="schematic-error">
      <p>Schematic render failed: {parsed.error}</p>
      <pre><code>{code}</code></pre>
    </div>;
  }

  function openRef(ref: string) {
    if (fileLinks == null) return;
    const match = /^(.+):(\d+)/.exec(ref);
    if (match == null) return;
    void openFileInEditor(fileLinks.prUrl, match[1], Number.parseInt(match[2], 10));
  }

  return <figure className={`schematic-block${showLegend ? " with-legend" : ""}`} aria-label={parsed.schematic.title ?? "Relationship diagram"}>
    {parsed.schematic.title != null && <figcaption className="schematic-title">{parsed.schematic.title}</figcaption>}
    <div className="schematic-canvas" style={canvasHeight == null ? undefined : { height: canvasHeight }}>
      <ReactFlowProvider>
        <SchematicFlow key={code} schematic={parsed.schematic} canvasHeight={canvasHeight} onOpenRef={fileLinks == null ? undefined : openRef} onCanvasHeight={setCanvasHeight} onLabelCrowding={setShowLegend} />
      </ReactFlowProvider>
    </div>
    {showLegend && <ul className="schematic-legend" aria-label="Connections">{legendRows(parsed.schematic).map((row, i) => <li key={i}>
      <span>{row.from} → {row.to}</span><strong>{row.label}</strong>
    </li>)}</ul>}
  </figure>;
}
