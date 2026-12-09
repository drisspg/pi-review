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
