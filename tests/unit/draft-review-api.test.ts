import assert from "node:assert/strict";
import test from "node:test";

import { createDraftReviewApi, reviewEndFromPayload } from "../../src/draft-review-api.js";
import type { DraftReview, DraftReviewSave, ReviewEnd } from "../../src/types.js";

function fakeDeps() {
  const saved: DraftReview[] = [];
  const announced: DraftReview[] = [];
  return {
    announced,
    saved,
    deps: {
      async clearDraftReview(prKey: string) {
        const index = saved.findIndex((review) => review.prKey === prKey);
        if (index !== -1) saved.splice(index, 1);
      },
      async endDraftReview(prKey: string, { ended }: ReviewEnd) {
        return { prKey, headSha: "", event: "COMMENT" as const, body: "", comments: [], updatedAt: "now", ended };
      },
      async getDraftReview(prKey: string) {
        return saved.find((review) => review.prKey === prKey) ?? null;
      },
      async notifyDraftReview(_prKey: string, draftReview: DraftReview) {
        announced.push(draftReview);
      },
      async saveDraftReview({ deletedIds: _deletedIds, ...save }: DraftReviewSave) {
        const review = { ...save, updatedAt: "2026-07-13T21:30:00.000Z" };
        saved.push(review);
        return review;
      },
    },
  };
}

test("draft review API validates and saves review drafts", async () => {
  const { deps, saved } = fakeDeps();
  const response = await createDraftReviewApi(deps).save({
    prKey: "github.com/o/r#1",
    headSha: "head",
    event: "REQUEST_CHANGES",
    body: "overall",
    comments: [{ id: "draft-1", path: "a.ts", line: 12, startLine: 10, side: "RIGHT", body: "local note" }],
  });

  assert.deepEqual(response.draftReview, {
    prKey: "github.com/o/r#1",
    headSha: "head",
    event: "REQUEST_CHANGES",
    body: "overall",
    comments: [{ id: "draft-1", path: "a.ts", line: 12, startLine: 10, side: "RIGHT", body: "local note" }],
    updatedAt: "2026-07-13T21:30:00.000Z",
  });
  assert.deepEqual(saved, [response.draftReview]);
});

test("draft review API gets the current PR draft", async () => {
  const { deps, saved } = fakeDeps();
  saved.push({ prKey: "github.com/o/r#1", headSha: "head", event: "COMMENT", body: "", comments: [], updatedAt: "now" });

  assert.deepEqual(await createDraftReviewApi(deps).get({ prKey: "github.com/o/r#1" }), { draftReview: saved[0] });
  assert.deepEqual(await createDraftReviewApi(deps).get({ prKey: " github.com/o/r#1 " }), { draftReview: saved[0] });
  assert.deepEqual(await createDraftReviewApi(deps).get({ prKey: "github.com/o/r#2" }), { draftReview: null });
});

test("draft review API discards the current PR draft", async () => {
  const { deps, saved } = fakeDeps();
  saved.push({ prKey: "github.com/o/r#1", headSha: "head", event: "COMMENT", body: "", comments: [], updatedAt: "now" });

  assert.deepEqual(await createDraftReviewApi(deps).discard({ prKey: " github.com/o/r#1 " }), { ok: true });
  assert.deepEqual(saved, []);
});

test("draft review API rejects malformed drafts", async () => {
  const api = createDraftReviewApi(fakeDeps().deps);

  await assert.rejects(api.discard({}), /Expected prKey/);
  await assert.rejects(api.get({}), /Expected prKey/);
  await assert.rejects(api.save({ prKey: "pr", headSha: "head", event: "BAD", body: "", comments: [] }), /Expected draft review payload/);
  await assert.rejects(api.save({ prKey: "pr", headSha: "head", event: "COMMENT", body: "", comments: [{ id: "x" }] }), /Expected draft comment fields/);
});

test("open pages hear what an ended review took, as the drafts they hold", async () => {
  const { announced, deps } = fakeDeps();
  const version = { prKey: "pr", headSha: "head", event: "COMMENT" as const, body: "", comments: [], updatedAt: "" };
  const end = reviewEndFromPayload({ event: "APPROVE", body: "Summary", known: [version], comments: [
    { draft_id: "range", path: "a.ts", line: 5, start_line: 3, start_side: "RIGHT", side: "RIGHT", body: "Range" },
    { path: "a.ts", line: 9, side: "RIGHT", body: "Not from a draft" },
  ] });
  assert.deepEqual(end.ended.comments, [{ id: "range", path: "a.ts", line: 5, startLine: 3, side: "RIGHT", body: "Range" }]);
  assert.deepEqual([end.ended.event, end.ended.body, end.known.length], ["APPROVE", "Summary", 1]);
  assert.equal(await createDraftReviewApi(deps).end("pr", end), announced[0]);
  assert.equal((announced[0] as { ended?: unknown }).ended, end.ended);
  assert.throws(() => reviewEndFromPayload({ event: "BAD" }), /Expected review event/);
});

test("open pages hear about every save, and about a clear once the drafts are gone", async () => {
  const { announced, deps, saved } = fakeDeps();
  const api = createDraftReviewApi(deps);
  const { draftReview } = await api.save({ prKey: "pr", headSha: "head", event: "COMMENT", body: "", comments: [], deletedIds: ["gone"] });
  assert.deepEqual(announced, [draftReview]);
  deps.notifyDraftReview = async (_prKey, draftReview) => { assert.deepEqual(saved, []); announced.push(draftReview); };
  await api.discard({ prKey: "pr" });
  assert.deepEqual([announced[1].comments, announced[1].body, announced[1].event], [[], "", "COMMENT"]);
  await assert.rejects(api.save({ prKey: "pr", headSha: "head", event: "COMMENT", body: "", comments: [], deletedIds: [1] }), /deletedIds/);
});
