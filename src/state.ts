import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";

import type { AiReviewRecord, AppState, DraftReview, DraftReviewComment, DraftReviewSave, DraftReviewUpdate, FileReviewState, FocusScanRecord, GuideReviewRecord, ReviewEnd, ReviewMemoryProfile, ReviewMemoryRecord, StoredPullRequest } from "./types.js";

import { draftContent } from "./draft-content.js";
import { noDrafts } from "./draft-review-api.js";
import { hasAiDraftDisclosure } from "./review-draft-disclosure.js";
import { reviewNotesRoot, reviewStatePath } from "./storage-paths.js";

const maxFocusScansPerPr = 20;
const maxAiReviewsPerPr = 20;
const maxGuideReviewsPerPr = 20;
const maxEndedDrafts = 1_000;
const maxReviewMemoryRecords = 10_000;
const maxReviewMemoryPromptRecords = 12;
const maxReviewMemoryDistillationRecords = 250;
const maxReviewMemoryPromptPatchChars = 4_000;
const maxReviewMemoryDistillationPatchChars = 12_000;

const emptyState = (): AppState => ({ prs: [], fileReviews: [], draftReviews: [], endedDrafts: [], focusScans: [], aiReviews: [], guideReviews: [], overviews: [], explains: [], reviewMemory: [], reviewProfile: null });

export type StateStorePaths = {
  statePath: string;
  reviewMemoryNotesPath: string;
  reviewProfilePath: string;
};

export type StateStoreRuntime = {
  exists: (path: string) => boolean;
  mkdir: (path: string) => Promise<void>;
  now: () => string;
  readFile: (path: string) => Promise<string>;
  rename: (oldPath: string, newPath: string) => Promise<void>;
  uuid: () => string;
  writeFile: (path: string, data: string) => Promise<void>;
};

export type StateStore = {
  readState: () => Promise<AppState>;
  currentReviewMemoryDistillationSource: () => Promise<string>;
  currentReviewProfile: () => Promise<ReviewMemoryProfile | null>;
  listReviewMemoryRecords: (limit?: number) => Promise<ReviewMemoryRecord[]>;
  listArchivedReviews: (prKey: string) => Promise<ReviewMemoryRecord[]>;
  reviewMemoryStats: () => Promise<{ recordCount: number; inlineCommentCount: number; prCount: number; latestCreatedAt: string | null; profileUpdatedAt: string | null; profileSourceRecordCount: number | null }>;
  saveReviewProfile: (text: string) => Promise<ReviewMemoryProfile>;
  listRecentPullRequests: () => Promise<StoredPullRequest[]>;
  upsertPullRequest: (pr: StoredPullRequest) => Promise<StoredPullRequest>;
  markPullRequestReviewed: (prKey: string, headSha: string, event: StoredPullRequest["lastReviewEvent"]) => Promise<StoredPullRequest | null>;
  listFileReviews: (prKey: string) => Promise<FileReviewState[]>;
  setFileViewed: (review: FileReviewState) => Promise<FileReviewState>;
  getDraftReview: (prKey: string) => Promise<DraftReview | null>;
  saveDraftReview: (save: DraftReviewSave) => Promise<DraftReviewUpdate>;
  appendDraftReviewComment: (prKey: string, headSha: string, comment: Omit<DraftReview["comments"][number], "id">) => Promise<{ draftReview: DraftReview; comment: DraftReview["comments"][number]; created: boolean }>;
  updateDraftReviewComment: (prKey: string, id: string, body: string) => Promise<{ draftReview: DraftReview; comment: DraftReview["comments"][number] }>;
  deleteDraftReviewComment: (prKey: string, id: string) => Promise<{ draftReview: DraftReview; comment: DraftReview["comments"][number] }>;
  clearDraftReview: (prKey: string) => Promise<void>;
  endDraftReview: (prKey: string, end: ReviewEnd) => Promise<DraftReviewUpdate>;
  endedDrafts: (prKey: string, comments: DraftReviewComment[]) => Promise<DraftReviewComment[]>;
  updateFocusScanProgress: (input: Pick<FocusScanRecord, "prKey" | "id" | "areaStates">) => Promise<FocusScanRecord>;
  updateGuideReviewProgress: (input: Pick<GuideReviewRecord, "prKey" | "id"> & { stepStates: NonNullable<GuideReviewRecord["stepStates"]> }) => Promise<GuideReviewRecord>;
  listFocusScans: (prKey: string) => Promise<FocusScanRecord[]>;
  saveReviewPair: (pair: { review: Omit<AiReviewRecord, "id" | "createdAt" | "updatedAt">; scan: Omit<FocusScanRecord, "id" | "createdAt" | "updatedAt"> }) => Promise<{ review: AiReviewRecord; scan: FocusScanRecord }>;
  saveFocusScan: (scan: Omit<FocusScanRecord, "id" | "createdAt" | "updatedAt"> & Partial<Pick<FocusScanRecord, "id" | "createdAt">>) => Promise<FocusScanRecord>;
  listAiReviews: (prKey: string) => Promise<AiReviewRecord[]>;
  saveAiReview: (review: Omit<AiReviewRecord, "id" | "createdAt" | "updatedAt"> & Partial<Pick<AiReviewRecord, "id" | "createdAt">>) => Promise<AiReviewRecord>;
  listGuideReviews: (prKey: string) => Promise<GuideReviewRecord[]>;
  listOverviews: (prKey: string) => Promise<GuideReviewRecord[]>;
  saveOverview: (record: Omit<GuideReviewRecord, "id" | "createdAt" | "updatedAt" | "stepStates">) => Promise<GuideReviewRecord>;
  listExplains: (prKey: string) => Promise<GuideReviewRecord[]>;
  saveExplain: (record: Omit<GuideReviewRecord, "id" | "createdAt" | "updatedAt" | "stepStates">) => Promise<GuideReviewRecord>;
  saveGuideReview: (review: Omit<GuideReviewRecord, "id" | "createdAt" | "updatedAt"> & Partial<Pick<GuideReviewRecord, "id" | "createdAt">>) => Promise<GuideReviewRecord>;
  saveReviewMemory: (record: Omit<ReviewMemoryRecord, "id" | "createdAt">) => Promise<ReviewMemoryRecord>;
  currentReviewMemoryPrompt: () => Promise<string>;
  removePullRequest: (prKey: string) => Promise<void>;
};

const defaultPaths: StateStorePaths = {
  statePath: reviewStatePath(),
  reviewMemoryNotesPath: resolve(reviewNotesRoot(), "pi_review_preferences.md"),
  reviewProfilePath: resolve(reviewNotesRoot(), "pi_review_profile.md"),
};

const defaultRuntime: StateStoreRuntime = {
  exists: existsSync,
  async mkdir(path) {
    await mkdir(path, { recursive: true });
  },
  now: () => new Date().toISOString(),
  async readFile(path) {
    return await readFile(path, "utf8");
  },
  async rename(oldPath, newPath) {
    await rename(oldPath, newPath);
  },
  uuid: randomUUID,
  async writeFile(path, data) {
    await writeFile(path, data, "utf8");
  },
};

function normalizeState(state: Partial<AppState>): AppState {
  return { prs: state.prs ?? [], fileReviews: state.fileReviews ?? [], draftReviews: state.draftReviews ?? [], endedDrafts: state.endedDrafts ?? [], focusScans: state.focusScans ?? [], aiReviews: state.aiReviews ?? [], guideReviews: state.guideReviews ?? [], overviews: state.overviews ?? [], explains: state.explains ?? [], reviewMemory: state.reviewMemory ?? [], reviewProfile: state.reviewProfile ?? null };
}

function reviewMemoryLocation(comment: ReviewMemoryRecord["comments"][number]): string {
  const line = comment.line == null ? "file" : comment.startLine != null && comment.startLine !== comment.line ? `${comment.startLine}-${comment.line}` : `${comment.line}`;
  return `${comment.path}:${line}`;
}

/** Reject legacy saves that try to rewrite a completed artifact. */
function assertImmutableAnalysis(previous: object | null | undefined, incoming: object): void {
  if (previous == null) return;
  for (const [key, value] of Object.entries(incoming)) {
    if (value === undefined || key === "updatedAt" || key === "areaStates" || key === "stepStates") continue;
    if (!isDeepStrictEqual(value, Reflect.get(previous, key))) {
      throw new Error("Saved analysis is immutable; create a new artifact instead");
    }
  }
}

/** A draft with its wording: reworded after its review ended, it is a new text. */
function endedDraftId(prKey: string, draft: DraftReviewComment): string {
  return createHash("sha256").update(`${prKey}\n${draftContent(draft)}`).digest("base64url");
}

function rememberEndedDrafts(state: AppState, prKey: string, drafts: DraftReviewComment[]): void {
  state.endedDrafts = [...new Set([...drafts.map((draft) => endedDraftId(prKey, draft)), ...state.endedDrafts])].slice(0, maxEndedDrafts);
}

function endedDraftsOf(state: AppState, prKey: string, drafts: DraftReviewComment[]): DraftReviewComment[] {
  const ended = new Set(state.endedDrafts);
  return drafts.filter((draft) => ended.has(endedDraftId(prKey, draft)));
}

/** Keep at most `maxPerPr` records per PR, preserving order (newest first). */
function capRecordsPerPr<T extends { prKey: string }>(records: T[], maxPerPr: number): T[] {
  const counts = new Map<string, number>();
  return records.filter((record) => {
    const count = counts.get(record.prKey) ?? 0;
    counts.set(record.prKey, count + 1);
    return count < maxPerPr;
  });
}

/**
 * Apply incoming guide step marks over stored ones, step by step; the newer `updatedAt` wins. Current
 * clients send only the step they changed, but older clients send their whole snapshot, whose stale
 * entries must not undo a mark another tab changed since.
 */
function mergeStepStates(stored: GuideReviewRecord["stepStates"], incoming: GuideReviewRecord["stepStates"]): GuideReviewRecord["stepStates"] {
  if (incoming == null) return stored;
  const merged = { ...stored };
  for (const [stepId, state] of Object.entries(incoming)) {
    const current = merged[stepId];
    if (current == null || !(current.updatedAt > state.updatedAt)) merged[stepId] = state;
  }
  return merged;
}

function truncateText(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : `${text.slice(0, maxChars)}\n… truncated ${text.length - maxChars} chars …`;
}

function reviewMemoryChangeSetBlock(record: ReviewMemoryRecord, maxPatchChars: number): string {
  if (record.changeSet == null) return "No change-set snapshot stored for this review.";
  const header = [record.changeSet.title, record.changeSet.url, record.changeSet.source].filter((value) => value != null && value.length > 0).join("\n");
  const files = record.changeSet.files.map((file) => {
    const stats = [file.status, file.additions == null ? null : `+${file.additions}`, file.deletions == null ? null : `-${file.deletions}`].filter(Boolean).join(" ");
    return `### ${file.path}${stats.length > 0 ? ` (${stats})` : ""}\n${file.patch == null || file.patch.length === 0 ? "Patch unavailable." : truncateText(file.patch, maxPatchChars)}`;
  }).join("\n\n");
  return `${header.length > 0 ? `${header}\n\n` : ""}${files.length > 0 ? files : "No files stored."}`;
}

function reviewMemoryPrompt(records: ReviewMemoryRecord[]): string {
  // Endorsing a Pi draft isn't evidence that the reviewer would independently write or prioritize it.
  const personal: ReviewMemoryRecord[] = [];
  for (const record of records) {
    const body = hasAiDraftDisclosure(record.body) ? "" : record.body.trim();
    const comments = record.comments.filter(comment => !hasAiDraftDisclosure(comment.body));
    if (body || comments.length) personal.push({ ...record, body, comments });
    if (personal.length === maxReviewMemoryPromptRecords) break;
  }
  if (!personal.length) return "No unlabelled review notes available as preference examples.";
  const examples = personal.map((record, index) => {
    const comments = record.comments.length === 0 ? "No inline comments." : record.comments.map((comment) => `- ${reviewMemoryLocation(comment)}: ${comment.body}`).join("\n");
    const body = record.body.trim().length === 0 ? "No overall body." : record.body.trim();
    return `## Example ${index + 1}: ${record.prKey} (${record.disposition === "archived" ? "archived locally" : "published"}, ${record.event})\nOverall review body:\n${body}\n\nInline comments:\n${comments}\n\nChange-set context:\n${reviewMemoryChangeSetBlock(record, maxReviewMemoryPromptPatchChars)}`;
  });
  return `# Driss review preference examples\n\nThese examples skip notes starting with a known AI disclosure. Some older or mixed notes may still include AI text; do not learn voice or urgency from those passages. Learn from what Driss asked to change now versus what he questioned or left for later. Archiving a comment does not make it a landing condition. Do not copy comments verbatim unless the same issue is present. Avoid over-indexing on one example when the current diff points elsewhere.\n\n${examples.join("\n\n")}`;
}

function reviewMemoryDistillationSource(records: ReviewMemoryRecord[]): string {
  if (records.length === 0) return "No review preference examples have been captured yet.";
  return records.slice(0, maxReviewMemoryDistillationRecords).map((record, index) => {
    const comments = record.comments.length === 0 ? "No inline comments." : record.comments.map((comment) => `- ${reviewMemoryLocation(comment)}: ${comment.body}`).join("\n");
    const body = record.body.trim().length === 0 ? "No overall body." : record.body.trim();
    return `## Raw review ${index + 1}: ${record.prKey} (${record.disposition === "archived" ? "archived locally" : "published"}, ${record.event}, ${record.createdAt})\nOverall review body:\n${body}\n\nInline comments:\n${comments}\n\nChange-set context:\n${reviewMemoryChangeSetBlock(record, maxReviewMemoryDistillationPatchChars)}`;
  }).join("\n\n");
}

export function createStateStore(runtime: StateStoreRuntime = defaultRuntime, paths: StateStorePaths = defaultPaths): StateStore {
  let mutationQueue = Promise.resolve();

  async function readState(): Promise<AppState> {
    if (!runtime.exists(paths.statePath)) return emptyState();
    return normalizeState(JSON.parse(await runtime.readFile(paths.statePath)) as Partial<AppState>);
  }

  async function writeState(state: AppState): Promise<void> {
    await runtime.mkdir(dirname(paths.statePath));
    const tempPath = `${paths.statePath}.${runtime.uuid()}.tmp`;
    await runtime.writeFile(tempPath, `${JSON.stringify(state, null, 2)}\n`);
    await runtime.rename(tempPath, paths.statePath);
  }

  function mutateState<T>(mutation: (state: AppState) => Promise<T> | T): Promise<T> {
    const result = mutationQueue.then(async () => mutation(await readState()));
    mutationQueue = result.then(() => undefined, () => undefined);
    return result;
  }

  async function writeReviewMemoryNotes(records: ReviewMemoryRecord[]): Promise<void> {
    await runtime.mkdir(dirname(paths.reviewMemoryNotesPath));
    await runtime.writeFile(paths.reviewMemoryNotesPath, reviewMemoryPrompt(records));
  }

  async function writeReviewProfile(profile: ReviewMemoryProfile): Promise<void> {
    await runtime.mkdir(dirname(paths.reviewProfilePath));
    await runtime.writeFile(paths.reviewProfilePath, profile.text);
  }

  async function currentReviewMemoryDistillationSource(): Promise<string> {
    return reviewMemoryDistillationSource((await readState()).reviewMemory);
  }

  async function currentReviewMemoryPrompt(): Promise<string> {
    const state = await readState();
    const profile = state.reviewProfile?.text.trim();
    return [
      profile == null || profile.length === 0 ? "# Driss review profile\n\nNo distilled review profile has been generated yet." : profile,
      reviewMemoryPrompt(state.reviewMemory),
    ].join("\n\n---\n\n");
  }

  async function currentReviewProfile(): Promise<ReviewMemoryProfile | null> {
    return (await readState()).reviewProfile;
  }

  async function listReviewMemoryRecords(limit = 50): Promise<ReviewMemoryRecord[]> {
    return (await readState()).reviewMemory.slice(0, limit);
  }

  /** Find this PR's archives before pagination so activity on other PRs cannot hide them. */
  async function listArchivedReviews(prKey: string): Promise<ReviewMemoryRecord[]> {
    return (await readState()).reviewMemory.filter((record) => record.prKey === prKey && record.disposition === "archived");
  }

  async function reviewMemoryStats(): Promise<{ recordCount: number; inlineCommentCount: number; prCount: number; latestCreatedAt: string | null; profileUpdatedAt: string | null; profileSourceRecordCount: number | null }> {
    const state = await readState();
    return {
      recordCount: state.reviewMemory.length,
      inlineCommentCount: state.reviewMemory.reduce((total, record) => total + record.comments.length, 0),
      prCount: new Set(state.reviewMemory.map((record) => record.prKey)).size,
      latestCreatedAt: state.reviewMemory[0]?.createdAt ?? null,
      profileUpdatedAt: state.reviewProfile?.updatedAt ?? null,
      profileSourceRecordCount: state.reviewProfile?.sourceRecordCount ?? null,
    };
  }

  async function saveReviewProfile(text: string): Promise<ReviewMemoryProfile> {
    return mutateState(async (state) => {
      const profile: ReviewMemoryProfile = { text: text.trim(), sourceRecordCount: state.reviewMemory.length, updatedAt: runtime.now() };
      state.reviewProfile = profile;
      await writeState(state);
      await writeReviewProfile(profile);
      return profile;
    });
  }

  async function listRecentPullRequests(): Promise<StoredPullRequest[]> {
    return (await readState()).prs.sort((a, b) => b.lastOpenedAt.localeCompare(a.lastOpenedAt));
  }

  async function upsertPullRequest(pr: StoredPullRequest): Promise<StoredPullRequest> {
    return mutateState(async (state) => {
      const previous = state.prs.find((stored) => stored.key === pr.key);
      // Newest-first memory records backfill reviews recorded before the app tracked reviewed heads.
      const remembered = state.reviewMemory.find((record) => record.prKey === pr.key);
      state.prs = [{
        ...pr,
        lastReviewedHeadSha: previous?.lastReviewedHeadSha ?? pr.lastReviewedHeadSha ?? remembered?.headSha ?? null,
        lastReviewEvent: previous?.lastReviewEvent ?? pr.lastReviewEvent ?? remembered?.event ?? null,
        reviewDecision: pr.reviewDecision ?? previous?.reviewDecision ?? null,
      }, ...state.prs.filter((stored) => stored.key !== pr.key)];
      await writeState(state);
      return state.prs[0];
    });
  }

  async function markPullRequestReviewed(prKey: string, headSha: string, event: StoredPullRequest["lastReviewEvent"]): Promise<StoredPullRequest | null> {
    return mutateState(async (state) => {
      const index = state.prs.findIndex((pr) => pr.key === prKey);
      if (index === -1) return null;
      state.prs[index] = { ...state.prs[index], lastReviewedHeadSha: headSha, lastReviewEvent: event };
      await writeState(state);
      return state.prs[index];
    });
  }

  async function listFileReviews(prKey: string): Promise<FileReviewState[]> {
    return (await readState()).fileReviews.filter((review) => review.prKey === prKey);
  }

  async function setFileViewed(review: FileReviewState): Promise<FileReviewState> {
    return mutateState(async (state) => {
      state.fileReviews = [review, ...state.fileReviews.filter((stored) => !(stored.prKey === review.prKey && stored.path === review.path && stored.fingerprint === review.fingerprint))];
      await writeState(state);
      return review;
    });
  }

  async function getDraftReview(prKey: string): Promise<DraftReview | null> {
    return (await readState()).draftReviews.find((review) => review.prKey === prKey) ?? null;
  }

  async function saveDraftReview({ deletedIds = [], ...save }: DraftReviewSave): Promise<DraftReviewUpdate> {
    return mutateState(async (state) => {
      const ended = endedDraftsOf(state, save.prKey, save.comments);
      const sent = save.comments.filter((draft) => !ended.includes(draft));
      const stored = state.draftReviews.find((review) => review.prKey === save.prKey)?.comments ?? [];
      const settled = new Set([...deletedIds, ...sent.map(({ id }) => id)]);
      // Stamped in write order: pages ignore an older version that reaches them late.
      const review: DraftReview = { ...save, comments: [...sent, ...stored.filter(({ id }) => !settled.has(id))], updatedAt: runtime.now() };
      const currentHead = state.prs.find((pr) => pr.key === review.prKey)?.headSha;
      if (currentHead != null && currentHead !== review.headSha) throw new Error("Stale draft save: refresh the PR before saving this review");
      state.draftReviews = [review, ...state.draftReviews.filter((stored) => stored.prKey !== review.prKey)];
      await writeState(state);
      return ended.length === 0 ? review : { ...review, ended: { comments: ended } };
    });
  }

  /** Atomically append a model-created comment without replacing the user's review fields. */
  async function appendDraftReviewComment(prKey: string, headSha: string, input: Omit<DraftReview["comments"][number], "id">): Promise<{ draftReview: DraftReview; comment: DraftReview["comments"][number]; created: boolean }> {
    return mutateState(async (state) => {
      const existing = state.draftReviews.find((review) => review.prKey === prKey);
      const currentHead = state.prs.find((pr) => pr.key === prKey)?.headSha;
      if ((currentHead != null && currentHead !== headSha) || (existing != null && existing.headSha !== headSha)) {
        throw new Error("Stale draft append: HEAD no longer matches the current PR or draft");
      }
      const duplicate = existing?.comments.find((comment) => comment.path === input.path && comment.line === input.line && comment.startLine === input.startLine && comment.side === input.side && comment.body === input.body);
      if (existing != null && duplicate != null) return { draftReview: existing, comment: duplicate, created: false };
      const comment = { id: `pi-${runtime.uuid()}`, ...input };
      const draftReview: DraftReview = {
        prKey,
        headSha,
        event: existing?.event ?? "COMMENT",
        body: existing?.body ?? "",
        comments: [...(existing?.comments ?? []), comment],
        updatedAt: runtime.now(),
      };
      state.draftReviews = [draftReview, ...state.draftReviews.filter((review) => review.prKey !== prKey)];
      await writeState(state);
      return { draftReview, comment, created: true };
    });
  }

  /** Atomically replace one draft comment's body (location unchanged) without touching the rest of the review. */
  async function updateDraftReviewComment(prKey: string, id: string, body: string): Promise<{ draftReview: DraftReview; comment: DraftReview["comments"][number] }> {
    const text = body.trim();
    if (text.length === 0) throw new Error("Draft body must not be empty");
    return mutateState(async (state) => {
      const existing = state.draftReviews.find((review) => review.prKey === prKey);
      const current = existing?.comments.find((comment) => comment.id === id);
      if (existing == null || current == null) throw new Error(`No review draft ${id} on this PR`);
      const comment = { ...current, body: text };
      const draftReview: DraftReview = { ...existing, comments: existing.comments.map((candidate) => candidate.id === id ? comment : candidate), updatedAt: runtime.now() };
      state.draftReviews = [draftReview, ...state.draftReviews.filter((review) => review.prKey !== prKey)];
      await writeState(state);
      return { draftReview, comment };
    });
  }

  async function deleteDraftReviewComment(prKey: string, id: string): Promise<{ draftReview: DraftReview; comment: DraftReview["comments"][number] }> {
    return mutateState(async (state) => {
      const existing = state.draftReviews.find((review) => review.prKey === prKey);
      const comment = existing?.comments.find((candidate) => candidate.id === id);
      if (existing == null || comment == null) throw new Error(`No review draft ${id} on this PR`);
      const draftReview: DraftReview = { ...existing, comments: existing.comments.filter((candidate) => candidate.id !== id), updatedAt: runtime.now() };
      state.draftReviews = [draftReview, ...state.draftReviews.filter((review) => review.prKey !== prKey)];
      await writeState(state);
      return { draftReview, comment };
    });
  }

  async function clearDraftReview(prKey: string): Promise<void> {
    await mutateState(async (state) => {
      rememberEndedDrafts(state, prKey, state.draftReviews.find((review) => review.prKey === prKey)?.comments ?? []);
      state.draftReviews = state.draftReviews.filter((review) => review.prKey !== prKey);
      await writeState(state);
    });
  }

  /** Those of the drafts that an ended review took, as they are here. */
  async function endedDrafts(prKey: string, comments: DraftReviewComment[]): Promise<DraftReviewComment[]> {
    return endedDraftsOf(await readState(), prKey, comments);
  }

  /** Remove what a published or archived review took; what was written while it ended stays for the next one. */
  async function endDraftReview(prKey: string, { ended, known }: ReviewEnd): Promise<DraftReviewUpdate> {
    return mutateState(async (state) => {
      const stored = state.draftReviews.find((review) => review.prKey === prKey);
      const versions = [ended, ...known];
      const endedIds = new Set(ended.comments.map(({ id }) => id));
      const copies = versions.flatMap(({ comments }) => comments).filter(({ id }) => endedIds.has(id));
      const taken = new Set(copies.map(draftContent));
      const comments = stored?.comments.filter((draft) => !taken.has(draftContent(draft))) ?? [];
      const body = stored == null || versions.some((version) => version.body === stored.body) ? "" : stored.body;
      const event = stored == null || versions.some((version) => version.event === stored.event) ? "COMMENT" : stored.event;
      const left = stored != null && (comments.length > 0 || body.length > 0) ? { ...stored, event, body, comments, updatedAt: runtime.now() } : null;
      rememberEndedDrafts(state, prKey, copies);
      state.draftReviews = [...(left == null ? [] : [left]), ...state.draftReviews.filter((review) => review.prKey !== prKey)];
      await writeState(state);
      return { ...(left ?? noDrafts(prKey)), ended };
    });
  }

  async function listFocusScans(prKey: string): Promise<FocusScanRecord[]> {
    return (await readState()).focusScans.filter((scan) => scan.prKey === prKey).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  /** Save a new generation, or update only progress on an unchanged legacy artifact. */
  function storeFocusScanRecord(state: AppState, scan: Parameters<StateStore["saveFocusScan"]>[0]): FocusScanRecord {
    const previous = scan.id == null ? null : state.focusScans.find((stored) => stored.id === scan.id);
    assertImmutableAnalysis(previous, scan);
    const now = runtime.now();
    const next: FocusScanRecord = {
      ...scan,
      ...previous,
      areaStates: scan.areaStates,
      id: scan.id ?? runtime.uuid(),
      createdAt: previous?.createdAt ?? scan.createdAt ?? now,
      updatedAt: now,
    };
    state.focusScans = capRecordsPerPr([next, ...state.focusScans.filter((stored) => stored.id !== next.id)].sort((a, b) => b.createdAt.localeCompare(a.createdAt)), maxFocusScansPerPr);
    return next;
  }

  async function saveFocusScan(scan: Parameters<StateStore["saveFocusScan"]>[0]): Promise<FocusScanRecord> {
    return mutateState(async (state) => {
      const next = storeFocusScanRecord(state, scan);
      await writeState(state);
      return next;
    });
  }

  /** Patch progress by artifact identity without changing its generation or provenance. */
  async function updateFocusScanProgress(input: Parameters<StateStore["updateFocusScanProgress"]>[0]): Promise<FocusScanRecord> {
    return mutateState(async (state) => {
      const index = state.focusScans.findIndex((stored) => stored.prKey === input.prKey && stored.id === input.id);
      if (index === -1) throw new Error("Saved analysis not found");
      const next = { ...state.focusScans[index], areaStates: input.areaStates, updatedAt: runtime.now() };
      state.focusScans[index] = next;
      await writeState(state);
      return next;
    });
  }

  async function listAiReviews(prKey: string): Promise<AiReviewRecord[]> {
    return (await readState()).aiReviews.filter((review) => review.prKey === prKey).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  function storeAiReviewRecord(state: AppState, review: Parameters<StateStore["saveAiReview"]>[0]): AiReviewRecord {
    const previous = review.id == null ? null : state.aiReviews.find((stored) => stored.id === review.id);
    assertImmutableAnalysis(previous, review);
    const now = runtime.now();
    const next: AiReviewRecord = {
      ...review,
      ...previous,
      id: review.id ?? runtime.uuid(),
      createdAt: previous?.createdAt ?? review.createdAt ?? now,
      updatedAt: now,
    };
    state.aiReviews = capRecordsPerPr([next, ...state.aiReviews.filter((stored) => stored.id !== next.id)].sort((a, b) => b.createdAt.localeCompare(a.createdAt)), maxAiReviewsPerPr);
    return next;
  }

  async function saveAiReview(review: Parameters<StateStore["saveAiReview"]>[0]): Promise<AiReviewRecord> {
    return mutateState(async (state) => {
      const next = storeAiReviewRecord(state, review);
      await writeState(state);
      return next;
    });
  }

  async function saveReviewPair(pair: Parameters<StateStore["saveReviewPair"]>[0]) {
    return mutateState(async (state) => {
      const review = storeAiReviewRecord(state, pair.review);
      const scan = storeFocusScanRecord(state, pair.scan);
      await writeState(state);
      return { review, scan };
    });
  }

  async function listGuideReviews(prKey: string): Promise<GuideReviewRecord[]> {
    return (await readState()).guideReviews.filter((review) => review.prKey === prKey).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  /** Save a new generation, or update only progress on an unchanged legacy artifact. */
  async function saveGuideReview(review: Omit<GuideReviewRecord, "id" | "createdAt" | "updatedAt"> & Partial<Pick<GuideReviewRecord, "id" | "createdAt">>): Promise<GuideReviewRecord> {
    return mutateState(async (state) => {
      const previous = review.id == null ? null : state.guideReviews.find((stored) => stored.id === review.id);
      assertImmutableAnalysis(previous, review);
      const now = runtime.now();
      const next: GuideReviewRecord = {
        ...review,
        ...previous,
        stepStates: mergeStepStates(previous?.stepStates, review.stepStates),
        id: review.id ?? runtime.uuid(),
        createdAt: previous?.createdAt ?? review.createdAt ?? now,
        updatedAt: now,
      };
      state.guideReviews = capRecordsPerPr([next, ...state.guideReviews.filter((stored) => stored.id !== next.id)].sort((a, b) => b.createdAt.localeCompare(a.createdAt)), maxGuideReviewsPerPr);
      await writeState(state);
      return next;
    });
  }

  /**
   * Patch progress by artifact identity without changing its generation or provenance. Steps merge into
   * the stored progress inside the serialized mutation (see mergeStepStates), so tabs marking different
   * stops keep each other's marks.
   */
  async function updateGuideReviewProgress(input: Parameters<StateStore["updateGuideReviewProgress"]>[0]): Promise<GuideReviewRecord> {
    return mutateState(async (state) => {
      const index = state.guideReviews.findIndex((stored) => stored.prKey === input.prKey && stored.id === input.id);
      if (index === -1) throw new Error("Saved analysis not found");
      const stored = state.guideReviews[index];
      const next = { ...stored, stepStates: mergeStepStates(stored.stepStates, input.stepStates), updatedAt: runtime.now() };
      state.guideReviews[index] = next;
      await writeState(state);
      return next;
    });
  }

  /** The overview page and its text explanation: immutable records, newest first, capped per PR. */
  function orientationStore(key: "overviews" | "explains") {
    return {
      list: async (prKey: string): Promise<GuideReviewRecord[]> => (await readState())[key].filter((record) => record.prKey === prKey).sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
      save: (record: Omit<GuideReviewRecord, "id" | "createdAt" | "updatedAt" | "stepStates">): Promise<GuideReviewRecord> => mutateState(async (state) => {
        const now = runtime.now();
        const next: GuideReviewRecord = { ...record, id: runtime.uuid(), createdAt: now, updatedAt: now };
        state[key] = capRecordsPerPr([next, ...state[key]], maxGuideReviewsPerPr);
        await writeState(state);
        return next;
      }),
    };
  }
  const { list: listOverviews, save: saveOverview } = orientationStore("overviews");
  const { list: listExplains, save: saveExplain } = orientationStore("explains");

  async function saveReviewMemory(record: Omit<ReviewMemoryRecord, "id" | "createdAt">): Promise<ReviewMemoryRecord> {
    return mutateState(async (state) => {
      const next: ReviewMemoryRecord = { ...record, id: runtime.uuid(), createdAt: runtime.now() };
      state.reviewMemory = [next, ...state.reviewMemory].slice(0, maxReviewMemoryRecords);
      await writeState(state);
      await writeReviewMemoryNotes(state.reviewMemory);
      return next;
    });
  }

  async function removePullRequest(prKey: string): Promise<void> {
    await mutateState(async (state) => {
      state.prs = state.prs.filter((pr) => pr.key !== prKey);
      state.fileReviews = state.fileReviews.filter((review) => review.prKey !== prKey);
      state.draftReviews = state.draftReviews.filter((review) => review.prKey !== prKey);
      state.focusScans = state.focusScans.filter((scan) => scan.prKey !== prKey);
      state.aiReviews = state.aiReviews.filter((review) => review.prKey !== prKey);
      state.guideReviews = state.guideReviews.filter((review) => review.prKey !== prKey);
      state.overviews = state.overviews.filter((review) => review.prKey !== prKey);
      state.explains = state.explains.filter((review) => review.prKey !== prKey);
      await writeState(state);
    });
  }

  return { readState, currentReviewMemoryDistillationSource, currentReviewProfile, listReviewMemoryRecords, listArchivedReviews, reviewMemoryStats, saveReviewProfile, listRecentPullRequests, upsertPullRequest, markPullRequestReviewed, listFileReviews, setFileViewed, getDraftReview, saveDraftReview, appendDraftReviewComment, updateDraftReviewComment, deleteDraftReviewComment, clearDraftReview, endDraftReview, endedDrafts, updateFocusScanProgress, updateGuideReviewProgress, listFocusScans, saveFocusScan, listAiReviews, saveAiReview, saveReviewPair, listGuideReviews, saveGuideReview, listOverviews, saveOverview, listExplains, saveExplain, saveReviewMemory, currentReviewMemoryPrompt, removePullRequest };
}

export const {
  appendDraftReviewComment,
  clearDraftReview,
  endDraftReview,
  endedDrafts,
  deleteDraftReviewComment,
  currentReviewMemoryDistillationSource,
  currentReviewMemoryPrompt,
  currentReviewProfile,
  getDraftReview,
  listAiReviews,
  listFileReviews,
  listFocusScans,
  listGuideReviews,
  listOverviews,
  listExplains,
  listRecentPullRequests,
  listReviewMemoryRecords,
  listArchivedReviews,
  markPullRequestReviewed,
  removePullRequest,
  reviewMemoryStats,
  saveAiReview,
  saveReviewPair,
  saveDraftReview,
  saveFocusScan,
  saveGuideReview,
  saveOverview,
  saveExplain,
  saveReviewMemory,
  saveReviewProfile,
  setFileViewed,
  upsertPullRequest,
  updateDraftReviewComment,
  updateFocusScanProgress,
  updateGuideReviewProgress,
} = createStateStore();
