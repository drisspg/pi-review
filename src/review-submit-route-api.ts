import { reviewEndFromPayload } from "./draft-review-api.js";
import { refFromBody } from "./http.js";
import { prKey } from "./pr.js";
import { reviewSubmitMemoryRecord } from "./review-memory-api.js";
import { githubReviewComments, reviewSubmitCommentsFromPayload, reviewSubmitFailureMessage } from "./review-submit-api.js";
import type { DraftReviewComment, DraftReviewUpdate, PullRequestRef, PullRequestReviewData, ReviewEnd, ReviewMemoryRecord, StoredPullRequest } from "./types.js";

export type ReviewSubmitRouteApiDeps = {
  endDraftReview: (prKey: string, end: ReviewEnd) => Promise<DraftReviewUpdate>;
  endedDrafts: (prKey: string, comments: DraftReviewComment[]) => Promise<DraftReviewComment[]>;
  fetchPullRequestReviewData: (ref: PullRequestRef) => Promise<PullRequestReviewData>;
  markPullRequestReviewed: (prKey: string, headSha: string, event: StoredPullRequest["lastReviewEvent"]) => Promise<StoredPullRequest | null>;
  refFromBody: (body: unknown) => PullRequestRef;
  saveReviewMemory: (record: Omit<ReviewMemoryRecord, "id" | "createdAt">) => Promise<ReviewMemoryRecord>;
  submitPullRequestReview: (ref: PullRequestRef, payload: unknown) => Promise<unknown>;
};

/** `draftReview`: what was written while the review was being published. */
export type ReviewSubmitResponse = { result: unknown; pr: StoredPullRequest | null; draftReview: DraftReviewUpdate };
export type ReviewSubmitRouteApi = {
  submit: (payload: Record<string, unknown>) => Promise<ReviewSubmitResponse>;
};

export const defaultReviewSubmitRouteApiDeps = (deps: Omit<ReviewSubmitRouteApiDeps, "refFromBody">): ReviewSubmitRouteApiDeps => ({ ...deps, refFromBody });

export function createReviewSubmitRouteApi(deps: ReviewSubmitRouteApiDeps): ReviewSubmitRouteApi {
  const publishing = new Set<string>();

  async function submit(payload: Record<string, unknown>): Promise<ReviewSubmitResponse> {
    const ref = deps.refFromBody(payload);
    const end = reviewEndFromPayload(payload);
    const key = prKey(ref);
    if (publishing.has(key)) throw new Error("A review of this pull request is already being published. Check what is left once it is.");
    publishing.add(key);
    try {
      return await publish(ref, key, payload, end);
    } finally {
      publishing.delete(key);
    }
  }

  async function publish(ref: PullRequestRef, key: string, payload: Record<string, unknown>, end: ReviewEnd): Promise<ReviewSubmitResponse> {
    const { event } = end.ended;
    const comments = reviewSubmitCommentsFromPayload(payload.comments);
    const ended = await deps.endedDrafts(key, end.ended.comments);
    if (ended.length > 0) throw new Error(`Nothing was published. These comments were already published, archived or discarded; reload this page to see what is left:\n${ended.map(({ path, line, body: text }) => `${path}:${line} — ${text.slice(0, 120)}`).join("\n")}`);
    let result: unknown;
    try {
      result = await deps.submitPullRequestReview(ref, { event, body: payload.body, comments: githubReviewComments(comments) });
    } catch (error) {
      throw new Error(reviewSubmitFailureMessage(error, comments));
    }
    try {
      const draftReview = await deps.endDraftReview(key, end);
      const reviewData = await deps.fetchPullRequestReviewData(ref);
      await deps.saveReviewMemory({ ...reviewSubmitMemoryRecord(payload, reviewData, key), disposition: "published" });
      return { result, pr: await deps.markPullRequestReviewed(key, typeof payload.headSha === "string" ? payload.headSha : "", event), draftReview };
    } catch (error) {
      throw new Error(`The review is on GitHub; do not publish it again. Recording that here failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  return { submit };
}
