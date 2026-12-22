import type { DraftReview, DraftReviewComment, DraftReviewSave, DraftReviewUpdate, ReviewEnd } from "./types.js";
import { reviewSubmitCommentsFromPayload } from "./review-submit-api.js";

export type DraftReviewApiDeps = {
  clearDraftReview: (prKey: string) => Promise<void>;
  endDraftReview: (prKey: string, end: ReviewEnd) => Promise<DraftReviewUpdate>;
  getDraftReview: (prKey: string) => Promise<DraftReview | null>;
  /** Tell the PR's open pages; every change goes through here, so no page keeps, and later saves back, an older version. */
  notifyDraftReview: (prKey: string, draftReview: DraftReviewUpdate) => Promise<void>;
  saveDraftReview: (review: DraftReviewSave) => Promise<DraftReviewUpdate>;
};

export type DraftReviewApi = {
  /** After a review was published or archived. */
  end: (prKey: string, end: ReviewEnd) => Promise<DraftReviewUpdate>;
  discard: (payload: Record<string, unknown>) => Promise<{ ok: true }>;
  get: (payload: Record<string, unknown>) => Promise<{ draftReview: DraftReview | null }>;
  save: (payload: Record<string, unknown>) => Promise<{ draftReview: DraftReviewUpdate }>;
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

/** What a publish or archive request takes. Its comments name their draft in `draft_id`; a page from before an upgrade sends no `known`. */
export function reviewEndFromPayload(payload: Record<string, unknown>): ReviewEnd {
  if (payload.event !== "COMMENT" && payload.event !== "APPROVE" && payload.event !== "REQUEST_CHANGES") throw new Error("Expected review event");
  const comments = reviewSubmitCommentsFromPayload(payload.comments).filter(({ draft_id }) => typeof draft_id === "string").map(({ draft_id, start_line, ...comment }) => ({ ...comment, id: draft_id, startLine: start_line }));
  const known = Array.isArray(payload.known) ? payload.known : [];
  return { ended: draftReviewFromPayload({ body: "", ...payload, prKey: "", headSha: "", comments, deletedIds: undefined }), known: known.map(draftReviewFromPayload) };
}

/** What pages are told about a PR without drafts. */
export function noDrafts(prKey: string): DraftReview {
  return { prKey, headSha: "", event: "COMMENT", body: "", comments: [], updatedAt: new Date().toISOString() };
}

export function createDraftReviewApi(deps: DraftReviewApiDeps): DraftReviewApi {
  async function end(prKey: string, review: ReviewEnd): Promise<DraftReviewUpdate> {
    const draftReview = await deps.endDraftReview(prKey, review);
    await deps.notifyDraftReview(prKey, draftReview);
    return draftReview;
  }

  async function discard(payload: Record<string, unknown>): Promise<{ ok: true }> {
    if (typeof payload.prKey !== "string" || payload.prKey.trim().length === 0) throw new Error("Expected prKey");
    const prKey = payload.prKey.trim();
    await deps.clearDraftReview(prKey);
    // Only once the drafts are gone, so no page can autosave them back.
    await deps.notifyDraftReview(prKey, noDrafts(prKey));
    return { ok: true };
  }

  async function get(payload: Record<string, unknown>): Promise<{ draftReview: DraftReview | null }> {
    if (typeof payload.prKey !== "string" || payload.prKey.trim().length === 0) throw new Error("Expected prKey");
    return { draftReview: await deps.getDraftReview(payload.prKey.trim()) };
  }

  async function save(payload: Record<string, unknown>): Promise<{ draftReview: DraftReviewUpdate }> {
    const draftReview = await deps.saveDraftReview(draftReviewFromPayload(payload));
    await deps.notifyDraftReview(draftReview.prKey, draftReview);
    return { draftReview };
  }

  return { discard, end, get, save };
}
