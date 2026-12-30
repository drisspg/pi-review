import { randomUUID } from "node:crypto";
import type { Code, RootContent } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";

import { ANALYSIS_KINDS, ANALYSIS_STOPPED, ANALYSIS_VERSION, EXPLAIN_VERSION, OVERVIEW_VERSION, REVIEW_PAIR_VERSION, passTerminalSession, reviewPassPurpose, sameReviewPair, savedReviewProgress, type AnalysisKind, type AnalysisProvenance, type AnalysisResult, type AnalysisRun, type ReviewPassProgress, type ReviewProgress, type ReviewStage } from "./analysis-types.js";
import { focusAreaLocation, focusReviewIsInconclusive, parseFocusAreas, publishedFocusSection, splitFocusFinding, type FocusArea } from "./focus.js";
import { parseGuideChapters } from "./guide.js";
import { extractOverviewHtml } from "./overview-html.js";
import { parseDistilledReview, spliceFindingProse, type FindingProseEdit } from "./review-distill.js";
import type { ReviewDraftToolContext } from "./review-draft-tool.js";
import { parseReviewVisual, reviewVisualInstructions } from "./review-visual.js";
import type { ReviewPromptApi } from "./review-prompt-api.js";
import { parseSchematic } from "./schematic.js";
import type { StateStore } from "./state.js";
import type { SavedAnalysisApiDeps } from "./saved-analysis-api.js";
import type { AiReviewRecord, FocusScanRecord, GuideReviewRecord, StoredPullRequest } from "./types.js";

export type AnalysisApiDeps = Pick<SavedAnalysisApiDeps, "saveGuideReview" | "saveOverview"> & Pick<StateStore, "saveReviewPair"> & {
  contextForPr: (prKey: string) => ReviewDraftToolContext | null;
  listRecentPullRequests: () => Promise<StoredPullRequest[]>;
  listAiReviews: (prKey: string) => Promise<AiReviewRecord[]>;
  listFocusScans: (prKey: string) => Promise<FocusScanRecord[]>;
  listGuideReviews: (prKey: string) => Promise<GuideReviewRecord[]>;
  listOverviews: (prKey: string) => Promise<GuideReviewRecord[]>;
  listExplains: (prKey: string) => Promise<GuideReviewRecord[]>;
  saveExplain: SavedAnalysisApiDeps["saveOverview"];
  buildPrompt: ReviewPromptApi["build"];
  askPi: (prKey: string, prompt: string, purpose: string, freshConversation?: boolean) => Promise<string>;
  modelForRun: (prKey: string, purpose: string) => Promise<{ model: string; thinkingLevel: string }>;
  /** Whether a finished paired review gets the opt-in editor pass (`distillModel`). */
  distillReviews?: () => boolean;
  /** Independent discovery passes per side (default one each) and the optional deadline for them. */
  reviewFanout?: () => { general: number; focus: number; deadlineMs?: number } | undefined;
  /** Stop a session's pending prompts; used for discovery passes past the deadline and for `stop`. */
  abortPi?: (prKey: string, purpose: string) => Promise<void>;
  /** A purpose's existing Pi session id (never starts one), so a finished pass can be opened in Pi. */
  sessionIdFor?: (prKey: string, purpose: string) => Promise<string | null>;
  /** The model a session purpose is configured to use, for reporting passes that never finished. */
  plannedModel?: (purpose: string) => string | undefined;
  /** How long aborted discovery passes get to settle before the review moves on (default 30s). */
  discoveryAbortGraceMs?: number;
  activity?: (prKey: string, purpose: string) => Promise<NonNullable<AnalysisRun["activity"]>>;
  record?: (name: string, data: Record<string, unknown>) => void;
};

export type AnalysisApi = {
  start: (payload: Record<string, unknown>) => Promise<{ run: AnalysisRun }>;
  status: (payload: Record<string, unknown>) => Promise<{ run: AnalysisRun }>;
  invalidate: (prKey: string) => void;
  /** The emergency stop: cancel a running analysis (both halves of a paired review) and abort every Pi session it prompted. */
  stop: (payload: Record<string, unknown>) => Promise<{ stopped: number }>;
};

class InvalidAnalysisError extends Error {}
/** A review the reviewer stopped for this revision, met again by an unforced start that would run Pi. */
class StoppedAnalysisError extends Error {}

/** After aborting discovery passes at the deadline, how long to let them settle before moving on. */
const DISCOVERY_ABORT_GRACE_MS = 30_000;
/** A starting point, not a scope: never hand a pass more than a few files to begin with. */
const START_FILES_PER_PASS = 3;

class InvalidVisualError extends InvalidAnalysisError {
  constructor(readonly explanation: string, where: string) {
    super(`Expected an explanation and a visible illustration in ${where}.`);
  }
}

/** Free-form excerpt: a `text` or `diff` fence, or a fence with no language, which models often write for a text sketch. */
function isTextFigure(block: Code): boolean {
  return block.lang == null || block.lang === "text" || block.lang === "diff";
}

function isFigure(block: RootContent | undefined): block is Code {
  return block?.type === "code" && (block.lang === "schematic" || block.lang === "review-visual" || isTextFigure(block));
}

const fenceOpener = /^(`{3,}|~{3,})([\w-]*)(?:[ \t].*)?$/;

function blockLines(markdown: string, block: Code): string[] {
  return markdown.slice(block.position!.start.offset, block.position!.end.offset).split(/\r?\n/);
}

/** The figure to validate: a structured diagram, else a tagged excerpt, else an untagged fence. */
function figureCandidates(markdown: string, blocks: RootContent[]): Code[] {
  // An indented code block also parses with no language, but it is not a sketch.
  const figures = blocks.filter(isFigure).filter(block => block.lang != null || fenceOpener.test(blockLines(markdown, block)[0]));
  // An excerpt can accompany a better-tagged figure without being another figure.
  const tier = (block: Code) => block.lang === "schematic" || block.lang === "review-visual" ? 0 : block.lang != null ? 1 : 2;
  const best = Math.min(...figures.map(tier));
  return figures.filter(block => tier(block) === best);
}

function closedFigure(markdown: string, block: Code): boolean {
  const lines = blockLines(markdown, block);
  const opener = fenceOpener.exec(lines[0]);
  const closer = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(lines.at(-1)!);
  return !!opener && opener[2] === (block.lang ?? "") && lines.length > 1 && !!closer && closer[1].startsWith(opener[1]);
}

function validFigure(markdown: string, block: Code): boolean {
  if (!closedFigure(markdown, block)) return false;
  if (isTextFigure(block)) return !!block.value.trim();
  if (block.lang === "review-visual") return !!parseReviewVisual(block.value);
  try { parseSchematic(block.value, "review"); return true; } catch { return false; }
}

/**
 * A quality target, not a publication gate: callers ask for one diagram-only repair and otherwise
 * publish the reviewer's text as written. Several figures are fine; a malformed one is worth repairing.
 */
function requireIllustration(markdown: string, where: string) {
  const blocks = fromMarkdown(markdown).children;
  const figures = figureCandidates(markdown, blocks);
  if (!figures.length || !figures.every(block => validFigure(markdown, block)) || !blocks.some(block => block.type === "paragraph" || block.type === "list")) {
    throw new InvalidVisualError(markdown, where);
  }
}

/** A lost closer may have consumed review text up to an unrelated closing fence. */
function replaceableFigure(markdown: string, block: Code): boolean {
  if (isTextFigure(block)) return false; // Never discard free-form review text during a repair.
  if (!closedFigure(markdown, block) || /^\s*(?:#{1,6}\s|`{3,}|~{3,})/m.test(block.value)) return false;
  const lines = block.value.split("\n");
  if (lines.length === 1) return true;
  if (block.lang === "review-visual") return lines.length === 2 && lines.every(line => /^[^:]+:/.test(line));
  // A multiline graph with bad references is still recognizably diagram data.
  // Arbitrary non-JSON could include prose; keep the original in diagnostics.
  try { JSON.parse(block.value); return true; } catch { return false; }
}

/** Only splice a diagram at an unambiguous location; the model never rewrites the review. */
function insertRepair(answer: string, explanation: string, repair: string): string {
  const [block, ...rest] = fromMarkdown(repair).children;
  if (rest.length || !isFigure(block) || !validFigure(repair, block)) throw new InvalidAnalysisError("Visual repair rejected: expected just the replacement diagram.");
  const at = answer.indexOf(explanation);
  if (at < 0 || at !== answer.lastIndexOf(explanation)) throw new InvalidAnalysisError("Visual repair rejected: ambiguous finding location.");
  const visuals = figureCandidates(explanation, fromMarkdown(explanation).children);
  const end = at + explanation.length;
  if (!visuals.length) return answer.slice(0, end) + "\n\n" + repair + answer.slice(end);
  const [old] = visuals;
  if (visuals.length !== 1 || !replaceableFigure(explanation, old)) {
    throw new InvalidAnalysisError("Visual repair rejected: cannot safely replace the malformed diagram.");
  }
  return answer.slice(0, at + old.position!.start.offset!) + repair + answer.slice(at + old.position!.end.offset!);
}

/**
 * A figure fence the model never closed swallows the review after it, including later findings.
 * Close it before the next heading (or at the end) so the structure survives; only figure fences
 * qualify, since a code block may legitimately contain heading-like comments.
 */
export function closeSwallowingFences(markdown: string): string {
  const out: string[] = [];
  let open: { marker: string; figure: boolean } | null = null;
  for (const line of markdown.split("\n")) {
    const indent = line.search(/\S|$/);
    const opener = indent <= 3 ? fenceOpener.exec(line.slice(indent)) : null;
    if (open == null) {
      if (opener) open = { marker: opener[1], figure: ["", "schematic", "review-visual", "text", "diff"].includes(opener[2]) };
    } else if (/^ {0,3}(`{3,}|~{3,})[ \t]*$/.test(line) && line.trim()[0] === open.marker[0] && line.trim().length >= open.marker.length) {
      open = null;
    } else if (open.figure && /^#{1,6}\s/.test(line)) {
      out.push(open.marker);
      open = null;
    }
    out.push(line);
  }
  if (open?.figure) out.push(open.marker);
  return out.join("\n");
}

function checkedAnswer(text: string): string {
  const answer = text.trim();
  if (!answer || /^(?:Pi|AI review|Focus scan) completed without (?:assistant text|output)\.?$/i.test(answer)) throw new InvalidAnalysisError("Pi returned no final analysis.");
  return answer;
}

function currentArtifact<T extends { headSha: string; provenance?: AnalysisProvenance }>(record: T | undefined, headSha: string, version: number): record is T {
  return record?.headSha === headSha && record.provenance?.version === version;
}

function verifiedAreas(answer: string, context: ReviewDraftToolContext, illustrated: boolean) {
  const areas = parseFocusAreas(checkedAnswer(answer), "verified");
  if (!areas.length && !focusReviewIsInconclusive(answer) && answer.trim() !== "No focus areas found.") throw new InvalidAnalysisError("Expected verified findings, a clean result or an explicit investigation limitation. See the raw response.");
  validateLocations(context, areas);
  for (const area of areas) {
    const { explanation } = splitFocusFinding(area.body);
    if (!area.title || area.title === "Focus area" || !explanation) throw new InvalidAnalysisError("A verified finding needs an outcome title and a visible explanation below it.");
    if (illustrated) requireIllustration(explanation, area.title);
  }
  return areas;
}

function publishedAreas(answer: string, context: ReviewDraftToolContext, illustrated: boolean) {
  const section = publishedFocusSection(answer);
  if (section === undefined && !focusReviewIsInconclusive(answer)) throw new InvalidAnalysisError("Verification did not separate its evidence from final focus areas.");
  const focusAnswer = section ?? answer;
  return { focusAnswer, areas: verifiedAreas(focusAnswer, context, illustrated) };
}

/** Validate HEAD-file navigation references, not publishable GitHub comment anchors. */
function validateLocations(context: ReviewDraftToolContext, areas: ReturnType<typeof parseFocusAreas>): void {
  for (const area of areas) {
    const file = context.files.find((candidate) => candidate.filename === area.path);
    if (file == null) throw new InvalidAnalysisError(`${area.path} is not a changed file in the current PR.`);
    if (file.status === "removed") throw new InvalidAnalysisError(`${area.path} has no HEAD file for analysis navigation.`);
    // Full-file navigation loads HEAD text on demand. A partial/missing patch cannot establish
    // EOF bounds, and surrounding code outside its hunks is a legitimate analysis destination.
    if (!Number.isSafeInteger(area.startLine) || !Number.isSafeInteger(area.endLine) || area.startLine < 1 || area.endLine < area.startLine) {
      throw new InvalidAnalysisError(`${area.path}: analysis lines must be positive safe integers in ascending order.`);
    }
  }
}

/** Own analysis execution and persistence independently of any browser or selected PR. */
export function createAnalysisApi(deps: AnalysisApiDeps): AnalysisApi {
  const runs = new Map<string, AnalysisRun>();
  const active = new Map<string, AnalysisRun>();
  /** Session purposes each running analysis has prompted, so a stop can abort all of them. */
  const sessionsByRun = new Map<string, Set<string>>();
  /** Paired reviews that reached their save; a stop no longer applies to them. */
  const committed = new Set<string>();
  /** PR revisions whose review the reviewer stopped: an unforced start (a PR open) does not restart it. */
  const stoppedReviews = new Set<string>();

  function invalidate(prKey: string): void {
    for (const [key, run] of active) {
      if (run.prKey !== prKey) continue;
      run.status = "cancelled";
      run.error = "The PR workspace changed while this analysis was running.";
      run.finishedAt = new Date().toISOString();
      active.delete(key);
    }
  }

  /** Explicit invalidation handles cleanup/reopen; same-HEAD metadata refreshes remain valid. */
  function isCurrent(run: AnalysisRun, context: ReviewDraftToolContext): boolean {
    return run.status === "running" && deps.contextForPr(run.prKey)?.headSha === context.headSha;
  }

  async function previousRecord(kind: AnalysisKind, prKey: string, headSha: string): Promise<AiReviewRecord | FocusScanRecord | GuideReviewRecord | undefined> {
    const records = await ({
      "main-review": deps.listAiReviews,
      "focus-review": deps.listFocusScans,
      "guide-review": deps.listGuideReviews,
      "code-walk": deps.listOverviews,
      "explain": deps.listExplains,
    }[kind])(prKey);
    return records.find((record) => record.headSha === headSha) ?? records[0];
  }

  /** Parse once on the server; malformed output never becomes a successful empty result. */
  function resultFor(kind: AnalysisKind, record: AiReviewRecord | FocusScanRecord | GuideReviewRecord, context: ReviewDraftToolContext): AnalysisResult {
    const answer = checkedAnswer(record.answer);
    if (kind === "focus-review") {
      return { kind, record: record as FocusScanRecord, areas: verifiedAreas(answer, context, false) };
    }
    if (kind === "guide-review") {
      const chapters = parseGuideChapters(answer);
      const chapterCount = [...answer.matchAll(/^###\s+.+$/gm)].length;
      if (chapters.length === 0 || chapters.length !== chapterCount) throw new InvalidAnalysisError("The walkthrough contains missing or invalid review stops. See the raw response.");
      validateLocations(context, chapters.flatMap((chapter) => chapter.steps));
      return { kind, record, chapters };
    }
    // The saved answer is exactly one bounded, complete page: truncated or oversized output is refused.
    if (kind === "code-walk" && extractOverviewHtml(answer) !== answer) throw new InvalidAnalysisError("The overview is not one complete HTML page. See the raw response.");
    return { kind, record };
  }

  function assertCurrent(run: AnalysisRun, context: ReviewDraftToolContext): void {
    if (!isCurrent(run, context)) throw new Error("The PR workspace changed during analysis.");
  }

  async function ask(run: AnalysisRun, context: ReviewDraftToolContext, mode: string, extra: Record<string, unknown>, sessionPurpose?: string) {
    const built = await deps.buildPrompt({ ...extra, mode, prKey: run.prKey, files: context.files });
    const { prompt } = built;
    const purpose = sessionPurpose ?? built.purpose;
    assertCurrent(run, context);
    sessionsByRun.get(run.id)?.add(purpose);
    const answer = await deps.askPi(run.prKey, prompt, purpose, mode === "main-review" || mode === "focus-review" || mode === "review-distill");
    assertCurrent(run, context);
    return { answer: checkedAnswer(answer), purpose };
  }

  /**
   * Structure is checked first and gates publishing; the illustration is an upgrade, not a gate.
   * A missing or malformed figure gets one diagram-only turn in the same session (never a rerun
   * of discovery); whatever that turn fixes is kept, and otherwise the text is published as written
   * (a malformed figure renders as its source).
   */
  async function illustratedTurn<T>(run: AnalysisRun, companion: AnalysisRun, context: ReviewDraftToolContext, mode: string, extra: Record<string, unknown>, validate: (answer: string, illustrated: boolean) => T, sessionPurpose?: string) {
    const asked = await ask(run, context, mode, extra, sessionPurpose);
    const { purpose } = asked;
    const answer = closeSwallowingFences(asked.answer);
    let value: T;
    try {
      value = validate(answer, false);
    } catch (error) {
      run.rawAnswer = companion.rawAnswer = asked.answer;
      throw error;
    }
    let visualError: InvalidVisualError;
    try {
      return { answer, purpose, value: validate(answer, true) };
    } catch (error) {
      if (!(error instanceof InvalidVisualError)) throw error;
      visualError = error;
    }
    let outcome = "repaired";
    let published = { answer, purpose, value };
    try {
      assertCurrent(run, context);
      const diagram = checkedAnswer(await deps.askPi(run.prKey, `${visualError.message} Return ONLY the replacement fenced diagram for that item, with no prose or review headings. ${reviewVisualInstructions}`, purpose));
      assertCurrent(run, context);
      const repaired = insertRepair(answer, visualError.explanation, diagram);
      published = { answer: repaired, purpose, value: validate(repaired, false) };
      try { validate(repaired, true); } catch (error) { outcome = `partial: ${error instanceof Error ? error.message : String(error)}`; }
    } catch (error) {
      assertCurrent(run, context);
      outcome = `published as written: ${error instanceof Error ? error.message : String(error)}`;
    }
    deps.record?.("analysis:visual-repair", { runId: run.id, mode, outcome });
    return published;
  }

  function illustrated(markdown: string, where: string): boolean {
    try { requireIllustration(markdown, where); return true; } catch { return false; }
  }

  /**
   * Opt-in editor pass: a separate model rewrites the verdict and each finding's title and
   * explanation for a human reader. Locations, Repro and Evidence never pass through it. A part
   * whose rewrite drops the reviewer's figure or cannot be spliced back keeps the reviewer's text;
   * a failed pass publishes the review as reviewed. Like the figure repair, never a publication gate.
   */
  async function distill(main: AnalysisRun, focus: AnalysisRun, context: ReviewDraftToolContext, verdict: string, focusAnswer: string, areas: FocusArea[]) {
    let published = { verdict, focusAnswer, areas, distilledBy: undefined as string | undefined };
    if (!deps.distillReviews?.()) return published;
    enterStage(main, focus, "distill", "review-distill");
    const sections = areas.map(area => splitFocusFinding(area.body));
    let outcome: string;
    try {
      const { answer, purpose } = await ask(main, context, "review-distill", {
        verdict, findings: areas.map((area, index) => ({ location: focusAreaLocation(area), title: area.title, ...sections[index] })),
      });
      const rewrite = parseDistilledReview(answer, areas.length);
      const keepsFigure = (before: string, after: string, where: string) => !illustrated(before, where) || illustrated(after, where);
      const nextVerdict = keepsFigure(verdict, rewrite.verdict, "the verdict") ? rewrite.verdict : verdict;
      const nonBlocking = /^\*\*Non-blocking\.\*\*/;
      const kept: string[] = [];
      const edits: FindingProseEdit[] = areas.flatMap((area, index) => {
        const explanation = sections[index].explanation;
        const finding = rewrite.findings[index];
        const lost = !keepsFigure(explanation, finding.explanation, area.title) ? "dropped its figure"
          : nonBlocking.test(explanation) && !nonBlocking.test(finding.explanation) ? "dropped its Non-blocking marker" : null;
        if (lost) kept.push(`${focusAreaLocation(area)}: ${lost}`);
        return lost ? [] : [{ area, explanation, rewrite: finding }];
      });
      const spliced = spliceFindingProse(focusAnswer, edits);
      kept.push(...spliced.kept);
      const nextAnswer = spliced.answer;
      const nextAreas = verifiedAreas(nextAnswer, context, false);
      const unchanged = nextAreas.length === areas.length && nextAreas.every((area, index) => {
        const { repro, evidence } = splitFocusFinding(area.body);
        return area.id === areas[index].id && repro === sections[index].repro && evidence === sections[index].evidence;
      });
      if (!unchanged) throw new InvalidAnalysisError("The rewrite moved a finding or changed its Repro or Evidence.");
      const verdictRewritten = nextVerdict !== verdict;
      outcome = `rewrote ${verdictRewritten ? "the verdict" : "no verdict"} and ${areas.length - kept.length}/${areas.length} findings${kept.length ? `; kept as reviewed: ${kept.join("; ")}` : ""}`;
      if (verdictRewritten || kept.length < areas.length) published = { verdict: nextVerdict, focusAnswer: nextAnswer, areas: nextAreas, distilledBy: (await deps.modelForRun(main.prKey, purpose)).model };
    } catch (error) {
      assertCurrent(main, context);
      outcome = `published as reviewed: ${error instanceof Error ? error.message : String(error)}`;
    }
    assertCurrent(main, context);
    deps.record?.("analysis:distill", { runId: main.id, outcome });
    return published;
  }

  /**
   * Spread passes over the diff: deal the largest reviewable changed files round-robin, a few per pass,
   * so each has an entry point rather than a partition of the PR. A pass with none gets no hint.
   */
  function startingFiles(files: ReviewDraftToolContext["files"], count: number): string[][] {
    const ordered = files.filter(file => file.status !== "removed" && file.patch).sort((a, b) => b.changes - a.changes).slice(0, count * START_FILES_PER_PASS);
    return Array.from({ length: count }, (_, pass) => ordered.filter((_, index) => index % count === pass).map(file => file.filename));
  }

  /** Wait for every pass or the deadline; then abort the unfinished ones and give them a bounded grace to settle. */
  async function waitWithDeadline(main: AnalysisRun, context: ReviewDraftToolContext, passes: Array<{ settled: boolean; purpose: string; progress: ReviewPassProgress }>, all: Promise<unknown>, deadlineMs: number): Promise<Set<string>> {
    let deadline: NodeJS.Timeout | undefined;
    const expired = await Promise.race([all.then(() => false), new Promise<boolean>(resolve => { deadline = setTimeout(() => resolve(true), deadlineMs); })]);
    clearTimeout(deadline);
    const unfinished = expired && isCurrent(main, context) ? passes.filter(pass => !pass.settled) : [];
    for (const pass of unfinished) pass.progress.status = "timed out";
    const aborted = new Set(unfinished.map(pass => pass.purpose));
    // A stale review must not abort prompts a newer revision has queued on the same sessions.
    if (!aborted.size || !isCurrent(main, context)) return aborted;
    let grace: NodeJS.Timeout | undefined;
    try {
      // An abort normally settles its prompt at once; never wait on one that ignores it
      // (later stages also avoid its session, whose queue it still holds).
      await Promise.race([
        Promise.allSettled([...aborted].map(purpose => deps.abortPi?.(main.prKey, purpose))).then(() => all),
        new Promise(resolve => { grace = setTimeout(resolve, deps.discoveryAbortGraceMs ?? DISCOVERY_ABORT_GRACE_MS); }),
      ]);
    } finally {
      clearTimeout(grace);
    }
    return aborted;
  }

  /**
   * Independent discovery: N General and M Focus passes at once, each in its own session. With a
   * deadline, unfinished passes are aborted and the review continues once each side has at least one
   * finished pass; a pass that did not finish is reported to verification, never read as a clean result.
   * One pass per side and no deadline is the original pair: its handoffs are the raw answers.
   */
  async function discover(main: AnalysisRun, focus: AnalysisRun, context: ReviewDraftToolContext, prTitle: string) {
    const fanout = deps.reviewFanout?.() ?? { general: 1, focus: 1 };
    const sides = [{ run: main, kind: "main-review" as const, label: "General" as const, count: fanout.general }, { run: focus, kind: "focus-review" as const, label: "Focus" as const, count: fanout.focus }];
    const passes = sides.flatMap(side => {
      const starts = startingFiles(context.files, side.count);
      return Array.from({ length: side.count }, (_, offset) => {
        const purpose = reviewPassPurpose(side.kind, offset + 1);
        // A starting point for coverage, not a scope: one pass, or a pass left without files, gets no hint.
        const hint = side.count > 1 && starts[offset].length ? { pass: offset + 1, passCount: side.count, startFiles: starts[offset] } : {};
        const model = deps.plannedModel?.(purpose);
        const progress: ReviewPassProgress = { side: side.label, index: offset + 1, purpose, ...(model ? { model } : {}), status: "running", startedAt: new Date().toISOString() };
        return { side, index: offset + 1, purpose, hint, model, progress, answer: undefined as string | undefined, error: undefined as unknown, ms: 0, settled: false };
      });
    });
    const progress = main.progress!;
    progress.passes = passes.map(pass => pass.progress);
    // Once discovery concludes, a pass's recorded outcome is the one verification was told; a pass left
    // behind that settles later must not rewrite it.
    let concluded = false;
    if (fanout.deadlineMs != null) progress.deadlineAt = new Date(Date.now() + fanout.deadlineMs).toISOString();
    const all = Promise.all(passes.map(pass => {
      const startedAt = Date.now();
      return ask(pass.side.run, context, pass.side.kind, { prTitle, ...pass.hint }, pass.purpose).then(
        ({ answer }) => { pass.answer = answer; },
        (error) => { pass.error = error; },
      ).finally(() => {
        pass.ms = Date.now() - startedAt;
        pass.settled = true;
        // Neither the end of discovery nor a stop may be rewritten by a pass that settles afterwards.
        if (concluded || !isCurrent(main, context)) return;
        // Provisional until discovery concludes: an answer during the abort grace still counts.
        pass.progress.status = pass.answer != null ? "complete" : pass.progress.status === "timed out" ? "timed out" : "failed";
        pass.progress.finishedAt = new Date().toISOString();
      });
    }));
    const aborted = fanout.deadlineMs == null ? (await all, new Set<string>()) : await waitWithDeadline(main, context, passes, all, fanout.deadlineMs);
    assertCurrent(main, context);
    // A finished pass reports the model its session actually selected, and the session it can be opened from.
    await Promise.all(passes.filter(pass => pass.answer != null).map(async pass => {
      pass.model = (await deps.modelForRun(main.prKey, pass.purpose).catch(() => undefined))?.model ?? pass.model;
      if (pass.model) pass.progress.model = pass.model;
      const sessionId = await deps.sessionIdFor?.(main.prKey, pass.purpose).catch(() => null);
      if (sessionId) pass.progress.terminal = passTerminalSession(pass.purpose, sessionId);
    }));
    const outcome = (pass: typeof passes[number]) => pass.answer != null ? "complete" : aborted.has(pass.purpose) ? "timed out" : "failed";
    concluded = true;
    const now = new Date().toISOString();
    for (const pass of passes) {
      pass.progress.status = outcome(pass);
      pass.progress.finishedAt ??= now;
      if (pass.progress.status === "failed") pass.progress.error = pass.error instanceof Error ? pass.error.message : String(pass.error);
    }
    deps.record?.("analysis:discovery", {
      runId: main.id,
      passes: passes.map(pass => ({ side: pass.side.label, pass: pass.index, model: pass.model, outcome: outcome(pass), ms: pass.ms, ...(outcome(pass) === "failed" ? { error: pass.error instanceof Error ? pass.error.message : String(pass.error) } : {}) })),
    });
    const handoff = (side: typeof sides[number]) => {
      const own = passes.filter(pass => pass.side === side);
      if (!own.some(pass => pass.answer != null)) throw own.find(pass => pass.error != null)?.error ?? new Error(`No ${side.label} pass finished before the deadline.`);
      if (own.length === 1) return own[0].answer!;
      return own.map(pass => pass.answer != null
        ? `[${side.label} pass ${pass.index} of ${own.length}${pass.model ? ` · ${pass.model}` : ""}]\n${pass.answer}`
        : `[${side.label} pass ${pass.index} of ${own.length}: ${outcome(pass)}; no report]`).join("\n\n");
    };
    // Later stages continue the first finished pass on their side: pass 1 normally. A pass that did not
    // finish holds an aborted turn, and one that ignored its abort still holds its session's queue.
    const continuing = (side: typeof sides[number]) => {
      const first = passes.find(pass => pass.side === side && pass.answer != null)!;
      return first.index === 1 ? undefined : first.purpose;
    };
    return {
      maintainerDraft: handoff(sides[0]),
      investigation: handoff(sides[1]),
      passCounts: fanout.general > 1 || fanout.focus > 1 ? { generalPasses: fanout.general, focusPasses: fanout.focus } : {},
      verifyPurpose: continuing(sides[1]),
      synthesisPurpose: continuing(sides[0]),
    };
  }

  /** End whatever stage is open; a review that stopped there marks it failed and any pass still running with it. */
  function closeStages(progress: ReviewProgress | undefined, failed = false, reason = "The review stopped before this pass finished.") {
    const now = new Date().toISOString();
    for (const entry of progress?.stages ?? []) if (entry.startedAt && !entry.finishedAt) Object.assign(entry, { finishedAt: now, ...(failed ? { failed: true } : {}) });
    if (failed) for (const pass of progress?.passes ?? []) if (pass.status === "running") Object.assign(pass, { status: "failed", finishedAt: now, error: reason });
  }

  /** Close the current stage and open the next (none: the pipeline is done); `purpose` is the session whose activity it shows. */
  function enterStage(main: AnalysisRun, focus: AnalysisRun, stage: ReviewStage | undefined, purpose?: string) {
    const now = new Date().toISOString();
    closeStages(main.progress);
    const next = main.progress?.stages.find(entry => entry.stage === stage);
    if (next) Object.assign(next, { startedAt: now, ...(purpose ? { purpose } : {}) });
    if (stage) main.reviewStage = focus.reviewStage = stage;
  }

  /** Only the reconciled verdict and surviving navigable evidence are durable. */
  async function reviewPair(main: AnalysisRun, focus: AnalysisRun, context: ReviewDraftToolContext, force: boolean) {
    const [review, scan, prs] = await Promise.all([previousRecord(main.kind, main.prKey, main.headSha), previousRecord(focus.kind, focus.prKey, focus.headSha), deps.listRecentPullRequests()]);
    assertCurrent(main, context);
    if (!force && currentArtifact(review, main.headSha, REVIEW_PAIR_VERSION) && currentArtifact(scan, main.headSha, REVIEW_PAIR_VERSION) && sameReviewPair(review, scan)) {
      main.result = resultFor(main.kind, review, context);
      focus.result = resultFor(focus.kind, scan, context);
    } else {
      // A saved pair is still reused above; the stop only keeps a PR open from running Pi again.
      if (!force && stoppedReviews.has(JSON.stringify([main.prKey, main.headSha]))) throw new StoppedAnalysisError(ANALYSIS_STOPPED);
      const prTitle = prs.find(pr => pr.key === main.prKey)?.title ?? main.prKey;
      main.progress = focus.progress = { stages: [...(["discovery", "verification", "synthesis"] as const), ...(deps.distillReviews?.() ? ["distill" as const] : [])].map(stage => ({ stage })), passes: [] };
      enterStage(main, focus, "discovery");
      const { maintainerDraft, investigation, passCounts, verifyPurpose, synthesisPurpose } = await discover(main, focus, context, prTitle);
      enterStage(main, focus, "verification", verifyPurpose ?? focus.kind);
      const verified = await illustratedTurn(focus, main, context, "review-verify", {
        maintainerDraft, investigation, ...passCounts,
        previousAiReview: review?.answer, previousFocusAreas: scan?.answer,
      }, (answer, illustrated) => publishedAreas(answer, context, illustrated), verifyPurpose);
      enterStage(main, focus, "synthesis", synthesisPurpose ?? main.kind);
      const final = await illustratedTurn(main, focus, context, "review-synthesis", { maintainerDraft, investigation: verified.answer, ...passCounts }, (answer, illustrated) => { if (illustrated) requireIllustration(answer, "the general verdict"); }, synthesisPurpose);
      const [maintainer, investigator] = await Promise.all([deps.modelForRun(main.prKey, final.purpose), deps.modelForRun(focus.prKey, verified.purpose)]);
      assertCurrent(main, context);
      const { verdict, focusAnswer, areas, distilledBy } = await distill(main, focus, context, final.answer, verified.value.focusAnswer, verified.value.areas);
      enterStage(main, focus, undefined);
      // Saving is the commit point: a stop before it saves nothing, and one after it is too late to apply.
      assertCurrent(main, context);
      committed.add(main.id).add(focus.id);
      const provenance = { reviewPairId: main.id, version: REVIEW_PAIR_VERSION, ...(distilledBy ? { distilledBy } : {}) };
      const saved = await deps.saveReviewPair({
        review: { prKey: main.prKey, headSha: main.headSha, answer: verdict, messages: [{ role: "pi", kind: "general-review", title: "General review", text: verdict }], provenance: { ...provenance, ...maintainer, runId: main.id, progress: savedReviewProgress(main.progress!) } },
        scan: { prKey: main.prKey, headSha: main.headSha, answer: focusAnswer, areaStates: {}, provenance: { ...provenance, ...investigator, runId: focus.id } },
      });
      assertCurrent(main, context);
      main.result = { kind: "main-review", record: saved.review };
      focus.result = { kind: "focus-review", areas, record: saved.scan };
    }
    main.companion = focus.result;
    focus.companion = main.result;
  }

  async function walkthrough(run: AnalysisRun, context: ReviewDraftToolContext, force: boolean) {
    const [previous, prs] = await Promise.all([previousRecord(run.kind, run.prKey, run.headSha), deps.listRecentPullRequests()]);
    assertCurrent(run, context);
    const version = run.kind === "code-walk" ? OVERVIEW_VERSION : run.kind === "explain" ? EXPLAIN_VERSION : ANALYSIS_VERSION;
    if (!force && currentArtifact(previous, run.headSha, version)) {
      run.result = resultFor(run.kind, previous, context);
      return;
    }
    const pr = prs.find(pr => pr.key === run.prKey);
    const asked = await ask(run, context, run.kind, { prTitle: pr?.title ?? run.prKey, prBody: pr?.body });
    run.rawAnswer = asked.answer;
    // Keep only the page: a model may fence it or add a line around it.
    const answer = run.kind === "code-walk" ? extractOverviewHtml(asked.answer) ?? asked.answer : asked.answer;
    const { purpose } = asked;
    const provenance = { runId: run.id, version, ...await deps.modelForRun(run.prKey, purpose) };
    assertCurrent(run, context);
    const base = { prKey: run.prKey, headSha: run.headSha, answer, provenance };
    const validated = resultFor(run.kind, { ...base, id: run.id, createdAt: run.startedAt, updatedAt: run.startedAt }, context);
    if (validated.kind === "guide-review") run.result = { ...validated, record: await deps.saveGuideReview(base) };
    else if (validated.kind === "code-walk") run.result = { ...validated, record: await deps.saveOverview(base) };
    else if (validated.kind === "explain") run.result = { ...validated, record: await deps.saveExplain(base) };
  }

  /** A snapshot of the pipeline with each running pass's and the current stage's session activity. */
  async function liveProgress(progress: ReviewProgress, activity: (purpose: string) => Promise<ReviewPassProgress["activity"]>): Promise<ReviewProgress> {
    const [passes, stages] = await Promise.all([
      Promise.all(progress.passes.map(async pass => pass.status === "running" && pass.purpose ? { ...pass, activity: await activity(pass.purpose) } : { ...pass })),
      Promise.all(progress.stages.map(async entry => entry.startedAt && !entry.finishedAt && entry.purpose ? { ...entry, activity: await activity(entry.purpose) } : { ...entry })),
    ]);
    return { ...progress, passes, stages };
  }

  function newRun(prKey: string, headSha: string, kind: AnalysisKind): AnalysisRun {
    const run: AnalysisRun = { id: randomUUID(), prKey, headSha, kind, status: "running", startedAt: new Date().toISOString() };
    runs.set(run.id, run);
    sessionsByRun.set(run.id, new Set());
    active.set(JSON.stringify([prKey, headSha, kind]), run);
    return run;
  }

  async function execute(run: AnalysisRun, companion: AnalysisRun | undefined, context: ReviewDraftToolContext, force: boolean) {
    const participants = companion ? [run, companion] : [run];
    try {
      if (companion) await reviewPair(run.kind === "main-review" ? run : companion, run.kind === "focus-review" ? run : companion, context, force);
      else await walkthrough(run, context, force);
      for (const item of participants) if (isCurrent(item, context)) item.status = "complete";
    } catch (error) {
      for (const item of participants) if (isCurrent(item, context)) {
        item.status = error instanceof InvalidAnalysisError ? "invalid" : error instanceof StoppedAnalysisError ? "cancelled" : "failed";
        item.error = error instanceof Error ? error.message : String(error);
      }
    } finally {
      for (const item of participants) {
        if (item.status === "running") {
          item.status = "cancelled";
          item.error = "The PR workspace changed while this analysis was running.";
        }
        item.finishedAt ??= new Date().toISOString();
        if (item.status !== "complete") closeStages(item.progress, true);
        const key = JSON.stringify([item.prKey, item.headSha, item.kind]);
        if (active.get(key) === item) active.delete(key);
        sessionsByRun.delete(item.id);
        committed.delete(item.id);
        deps.record?.("analysis:complete", { id: item.id, prKey: item.prKey, headSha: item.headSha, kind: item.kind, status: item.status, provenance: item.result?.record.provenance, startedAt: item.startedAt, finishedAt: item.finishedAt });
      }
    }
  }

  async function start(payload: Record<string, unknown>): Promise<{ run: AnalysisRun }> {
    const { prKey, headSha } = payload;
    const kind = payload.kind as AnalysisKind;
    if (typeof prKey !== "string" || typeof headSha !== "string" || !ANALYSIS_KINDS.includes(kind)) throw new Error("Expected prKey, headSha, and analysis kind");
    const context = deps.contextForPr(prKey);
    if (context == null || context.headSha !== headSha) throw new Error("Open the current PR revision before starting analysis.");
    const existing = active.get(JSON.stringify([prKey, headSha, kind]));
    if (existing) return { run: existing };
    if ((kind === "main-review" || kind === "focus-review") && payload.force === true) stoppedReviews.delete(JSON.stringify([prKey, headSha]));
    for (const [id, run] of runs) {
      if (runs.size < 199) break;
      if (run.status !== "running") runs.delete(id);
    }
    const run = newRun(prKey, headSha, kind);
    const companion = kind === "main-review" || kind === "focus-review" ? newRun(prKey, headSha, kind === "main-review" ? "focus-review" : "main-review") : undefined;
    void execute(run, companion, context, payload.force === true);
    return { run };
  }

  async function status(payload: Record<string, unknown>): Promise<{ run: AnalysisRun }> {
    if (typeof payload.runId !== "string") throw new Error("Expected runId");
    const run = runs.get(payload.runId);
    if (run == null) throw new Error("Unknown analysis run; reopen the PR to load saved results.");
    if (run.status !== "running" || deps.activity == null) return { run };
    const activity = (purpose: string) => deps.activity!(run.prKey, purpose).catch(() => undefined);
    const progress = run.progress && await liveProgress(run.progress, activity);
    // The stage's own session, which is not pass 1's when pass 1 did not finish discovery.
    const stage = progress?.stages.find(entry => entry.stage === run.reviewStage);
    const current = run.reviewStage ? stage?.activity ?? (run.reviewStage === "discovery" ? progress?.passes.find(pass => pass.status === "running")?.activity : undefined) : await activity(run.kind === "code-walk" ? "flow-dag" : run.kind);
    return { run: { ...run, ...(progress ? { progress } : {}), activity: current && run.reviewStage ? { ...current, label: `${run.reviewStage} · ${current.label}` } : current } };
  }

  /**
   * The emergency stop for a paired review. Cancel first, so the pair asks nothing more and saves
   * nothing (a pair already saving is left to finish), and close its pipeline at once; then abort
   * every prompt pending on its sessions at this moment: queued ones reject and running ones stop,
   * while prompts asked later, such as a restarted review's, are unaffected. Sticky for the revision:
   * a PR open (unforced start) shows it stopped instead of restarting it until a forced start.
   */
  async function stop(payload: Record<string, unknown>): Promise<{ stopped: number }> {
    const { prKey, headSha, kind } = payload;
    if (typeof prKey !== "string" || typeof headSha !== "string" || (kind !== "main-review" && kind !== "focus-review")) throw new Error("Expected prKey, headSha, and a review kind");
    const stopped = (["main-review", "focus-review"] as const)
      .map(item => active.get(JSON.stringify([prKey, headSha, item])))
      .filter((run): run is AnalysisRun => run != null && !committed.has(run.id));
    const purposes = new Set<string>();
    const now = new Date().toISOString();
    for (const run of stopped) {
      run.status = "cancelled";
      run.error = ANALYSIS_STOPPED;
      run.finishedAt = now;
      active.delete(JSON.stringify([run.prKey, run.headSha, run.kind]));
      for (const purpose of sessionsByRun.get(run.id) ?? []) purposes.add(purpose);
    }
    // Both halves share one progress object.
    for (const progress of new Set(stopped.map(run => run.progress))) closeStages(progress, true, ANALYSIS_STOPPED);
    if (stopped.length) stoppedReviews.add(JSON.stringify([prKey, headSha]));
    await Promise.allSettled([...purposes].map(purpose => deps.abortPi?.(prKey, purpose)));
    if (stopped.length) deps.record?.("analysis:stop", { prKey, headSha, sessions: purposes.size });
    return { stopped: stopped.length };
  }

  return { start, status, invalidate, stop };
}
