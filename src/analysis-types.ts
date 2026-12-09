import type { FocusArea } from "./focus.js";
import type { GuideChapter } from "./guide.js";
import type { AiReviewRecord, FocusScanRecord, GuideReviewRecord } from "./types.js";

export const ANALYSIS_VERSION = 1;
/** 2: the overview is a show-me HTML page instead of markdown panels; 3: it opens with a short lead; 4: each figure walks through its flow;
 * 5: how it is called, call path, tensor contract, support matrix, then interactive mechanism figures;
 * 6: show-me style again: motivation then mechanism, sized to the change, optional sections only when they carry the point. */
export const OVERVIEW_VERSION = 6;
/** 1: a terminal-style markdown explanation (lead, flow diagram, why it works, side effects, files). */
export const EXPLAIN_VERSION = 1;
export const REVIEW_PAIR_VERSION = 4;
export type AnalysisKind = "main-review" | "focus-review" | "guide-review" | "code-walk" | "explain";
export const ANALYSIS_KINDS: readonly AnalysisKind[] = ["main-review", "focus-review", "guide-review", "code-walk", "explain"];

/** Session purpose of discovery pass `index` (1-based): pass 1 keeps the kind's own session, which later verifies or synthesizes. */
export function reviewPassPurpose(kind: "main-review" | "focus-review", index: number): string {
  return index === 1 ? kind : `${kind}-pass-${index}`;
}

/** Split an extra discovery pass purpose into its kind and 1-based index; any other purpose is pass 1 of itself. */
export function parseReviewPassPurpose(purpose: string): { base: string; index: number } {
  const match = /^(main-review|focus-review)-pass-(\d+)$/.exec(purpose);
  return match ? { base: match[1], index: Number(match[2]) } : { base: purpose, index: 1 };
}

export type AnalysisProvenance = {
  runId: string;
  reviewPairId?: string;
  version: number;
  model: string;
  thinkingLevel: string;
  /** The editor model that rewrote this paired review's prose for readability, when one did. */
  distilledBy?: string;
};

export type AnalysisResult =
  | { kind: "main-review"; record: AiReviewRecord }
  | { kind: "focus-review"; record: FocusScanRecord; areas: FocusArea[] }
  | { kind: "guide-review"; record: GuideReviewRecord; chapters: GuideChapter[] }
  | { kind: "code-walk"; record: GuideReviewRecord }
  | { kind: "explain"; record: GuideReviewRecord };

export function sameReviewPair(a: AnalysisResult["record"] | undefined, b: AnalysisResult["record"] | undefined): boolean {
  return a?.provenance?.reviewPairId != null && a.provenance.reviewPairId === b?.provenance?.reviewPairId && a.prKey === b.prKey && a.headSha === b.headSha;
}

export type AnalysisRun = {
  id: string;
  prKey: string;
  headSha: string;
  kind: AnalysisKind;
  status: "running" | "complete" | "failed" | "invalid" | "cancelled";
  startedAt: string;
  finishedAt?: string;
  result?: AnalysisResult;
  companion?: AnalysisResult;
  reviewStage?: "discovery" | "verification" | "synthesis" | "distill";
  error?: string;
  rawAnswer?: string;
  activity?: import("./pi-session.js").PiActivity;
};
