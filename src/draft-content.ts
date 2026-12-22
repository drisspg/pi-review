import type { DraftReviewComment } from "./types.js";

/** Equal for two copies of one draft with the same place and text, however a page or the server stored them. */
export function draftContent({ id, path, line, startLine, side, body }: DraftReviewComment): string {
  return JSON.stringify([id, path, line, startLine === line ? null : startLine ?? null, side, body]);
}
