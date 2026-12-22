import type { DraftReview, DraftReviewComment } from "./types.js";

/** A PR without drafts. Pages order versions by `updatedAt`: one that no server sent is older than any. */
export function noDrafts(prKey: string, updatedAt = ""): DraftReview {
  return { prKey, headSha: "", event: "COMMENT", body: "", comments: [], updatedAt };
}

/** Equal for two copies of one draft with the same place and text, however a page or the server stored them. */
export function draftContent({ id, path, line, startLine, side, body }: DraftReviewComment): string {
  return JSON.stringify([id, path, line, startLine === line ? null : startLine ?? null, side, body]);
}
