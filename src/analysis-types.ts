import type { FocusArea } from "./focus.js";
import type { GuideChapter } from "./guide.js";
import type { AiReviewRecord, FocusScanRecord, GuideReviewRecord } from "./types.js";

export const ANALYSIS_VERSION = 1;
/** 2: the overview is a show-me HTML page instead of markdown panels; 3: it opens with a short lead; 4: each figure walks through its flow;
 * 5: how it is called, call path, tensor contract, support matrix, then interactive mechanism figures;
 * 6: show-me style again: motivation then mechanism, sized to the change, optional sections only when they carry the point. */
export const OVERVIEW_VERSION = 6;
/** 1: a terminal-style markdown explanation (lead, flow diagram, why it works, side effects, files);
 * 2: what, why and how in the smallest view that shows it, with no fixed sections. */
export const EXPLAIN_VERSION = 2;
export const REVIEW_PAIR_VERSION = 4;
export type AnalysisKind = "main-review" | "focus-review" | "guide-review" | "code-walk" | "explain";
export const ANALYSIS_KINDS: readonly AnalysisKind[] = ["main-review", "focus-review", "guide-review", "code-walk", "explain"];

/** Session purpose of discovery pass `index` (1-based): pass 1 keeps the kind's own session, which later verifies or synthesizes. */
export function reviewPassPurpose(kind: "main-review" | "focus-review", index: number): string {
  return index === 1 ? kind : `${kind}-pass-${index}`;
}

const PASS_PURPOSE = /^(main-review|focus-review)(?:-pass-(\d+))?$/;

/** Split an extra discovery pass purpose into its kind and 1-based index; any other purpose is pass 1 of itself. */
export function parseReviewPassPurpose(purpose: string): { base: string; index: number } {
  const match = PASS_PURPOSE.exec(purpose);
  return match?.[2] ? { base: match[1], index: Number(match[2]) } : { base: purpose, index: 1 };
}

/**
 * Terminal session that opens one run's discovery pass in Pi, as a fork of exactly that pass's Pi
 * session (`pass-<purpose>--<session id>`). Each review run starts fresh sessions, so a re-run gets new
 * names and never reopens an older run's fork.
 */
export function passTerminalSession(purpose: string, sessionId: string): string {
  return `pass-${purpose}--${sessionId}`;
}

export function parsePassTerminalSession(session: string): { purpose: string; sessionId: string } | null {
  const match = /^pass-(.+?)--([0-9a-f][0-9a-f-]{7,63})$/.exec(session);
  return match && PASS_PURPOSE.test(match[1]) ? { purpose: match[1], sessionId: match[2] } : null;
}

export type AnalysisProvenance = {
  runId: string;
  reviewPairId?: string;
  version: number;
  model: string;
  thinkingLevel: string;
  /** The editor model that rewrote this paired review's prose for readability, when one did. */
  distilledBy?: string;
  /** How a paired review got here: its stages and discovery passes (saved without live activity). */
  progress?: ReviewProgress;
};

export type ReviewStage = "discovery" | "verification" | "synthesis" | "distill";
export type ReviewPassStatus = "running" | "complete" | "failed" | "timed out";
export type ReviewPassProgress = {
  side: "General" | "Focus";
  /** 1-based pass number within its side. */
  index: number;
  /** Session purpose; live only, for activity lookup. */
  purpose?: string;
  /** A finished pass's Pi terminal session (`passTerminalSession`), kept in saved provenance. */
  terminal?: string;
  model?: string;
  status: ReviewPassStatus;
  startedAt: string;
  finishedAt?: string;
  error?: string;
  activity?: import("./pi-session.js").PiActivity;
};
/** A paired review's pipeline, shared by both runs of the pair. Stages not reached yet have no startedAt. */
export type ReviewProgress = {
  /** `failed`: the review stopped in this stage. */
  stages: Array<{ stage: ReviewStage; startedAt?: string; finishedAt?: string; failed?: boolean; purpose?: string; activity?: import("./pi-session.js").PiActivity }>;
  /** When unfinished discovery passes are aborted. */
  deadlineAt?: string;
  passes: ReviewPassProgress[];
};

/** The durable copy of a pipeline: no session purposes or live activity. */
export function savedReviewProgress(progress: ReviewProgress): ReviewProgress {
  return {
    stages: progress.stages.map(({ purpose: _purpose, activity: _activity, ...entry }) => entry),
    ...(progress.deadlineAt ? { deadlineAt: progress.deadlineAt } : {}),
    passes: progress.passes.map(({ purpose: _purpose, activity: _activity, ...pass }) => pass),
  };
}

export type AnalysisResult =
  | { kind: "main-review"; record: AiReviewRecord }
  | { kind: "focus-review"; record: FocusScanRecord; areas: FocusArea[] }
  | { kind: "guide-review"; record: GuideReviewRecord; chapters: GuideChapter[] }
  | { kind: "code-walk"; record: GuideReviewRecord }
  | { kind: "explain"; record: GuideReviewRecord };

export function sameReviewPair(a: AnalysisResult["record"] | undefined, b: AnalysisResult["record"] | undefined): boolean {
  return a?.provenance?.reviewPairId != null && a.provenance.reviewPairId === b?.provenance?.reviewPairId && a.prKey === b.prKey && a.headSha === b.headSha;
}

/** The error of a run the reviewer stopped (`/api/analysis/stop`); not a failure. */
export const ANALYSIS_STOPPED = "Stopped by the reviewer.";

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
  reviewStage?: ReviewStage;
  progress?: ReviewProgress;
  error?: string;
  rawAnswer?: string;
  activity?: import("./pi-session.js").PiActivity;
};
