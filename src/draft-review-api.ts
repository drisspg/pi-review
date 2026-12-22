import type { DraftReview, DraftReviewComment, DraftReviewSave } from "./types.js";

export type DraftReviewApiDeps = {
  clearDraftReview: (prKey: string) => Promise<void>;
  getDraftReview: (prKey: string) => Promise<DraftReview | null>;
  /** Tell the PR's open pages; every change goes through here, so no page keeps, and later saves back, an older version. */
  notifyDraftReview: (prKey: string, draftReview: DraftReview) => Promise<void>;
  saveDraftReview: (review: DraftReviewSave) => Promise<DraftReview>;
};

export type DraftReviewApi = {
  clear: (prKey: string) => Promise<void>;
  discard: (payload: Record<string, unknown>) => Promise<{ ok: true }>;
  get: (payload: Record<string, unknown>) => Promise<{ draftReview: DraftReview | null }>;
  save: (payload: Record<string, unknown>) => Promise<{ draftReview: DraftReview }>;
};

function draftCommentFromPayload(value: unknown): DraftReviewComment {
  if (typeof value !== "object" || value == null) throw new Error("Expected draft comment");
  const comment = value as Record<string, unknown>;
  if (typeof comment.id !== "string" || typeof comment.path !== "string" || (comment.line !== null && typeof comment.line !== "number") || (comment.side !== "RIGHT" && comment.side !== "LEFT") || typeof comment.body !== "string") throw new Error("Expected draft comment fields");
  if (comment.startLine !== undefined && comment.startLine !== null && typeof comment.startLine !== "number") throw new Error("Expected draft startLine");
  return { id: comment.id, path: comment.path, line: comment.line, startLine: comment.startLine as number | null | undefined, side: comment.side, body: comment.body };
}

function draftReviewFromPayload(payload: Record<string, unknown>): DraftReviewSave {
  if (typeof payload.prKey !== "string" || typeof payload.headSha !== "string" || (payload.event !== "COMMENT" && payload.event !== "APPROVE" && payload.event !== "REQUEST_CHANGES") || typeof payload.body !== "string" || !Array.isArray(payload.comments)) throw new Error("Expected draft review payload");
  const { deletedIds } = payload;
  if (deletedIds !== undefined && (!Array.isArray(deletedIds) || !deletedIds.every((id) => typeof id === "string"))) throw new Error("Expected deletedIds to be draft ids");
  return { prKey: payload.prKey, headSha: payload.headSha, event: payload.event, body: payload.body, comments: payload.comments.map(draftCommentFromPayload), deletedIds };
}

/** What pages are told about a PR without drafts. */
export function noDrafts(prKey: string): DraftReview {
  return { prKey, headSha: "", event: "COMMENT", body: "", comments: [], updatedAt: new Date().toISOString() };
}

export function createDraftReviewApi(deps: DraftReviewApiDeps): DraftReviewApi {
  /** Only after the drafts are gone, so no page can autosave them back. */
  async function clear(prKey: string): Promise<void> {
    await deps.clearDraftReview(prKey);
    await deps.notifyDraftReview(prKey, noDrafts(prKey));
  }

  async function discard(payload: Record<string, unknown>): Promise<{ ok: true }> {
    if (typeof payload.prKey !== "string" || payload.prKey.trim().length === 0) throw new Error("Expected prKey");
    await clear(payload.prKey.trim());
    return { ok: true };
  }

  async function get(payload: Record<string, unknown>): Promise<{ draftReview: DraftReview | null }> {
    if (typeof payload.prKey !== "string" || payload.prKey.trim().length === 0) throw new Error("Expected prKey");
    return { draftReview: await deps.getDraftReview(payload.prKey.trim()) };
  }

  async function save(payload: Record<string, unknown>): Promise<{ draftReview: DraftReview }> {
    const draftReview = await deps.saveDraftReview(draftReviewFromPayload(payload));
    await deps.notifyDraftReview(draftReview.prKey, draftReview);
    return { draftReview };
  }

  return { clear, discard, get, save };
}
