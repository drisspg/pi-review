/**
 * Output contract for the review editor pass (`review-distill`): a rewritten verdict and, per
 * finding, a rewritten title and explanation. Locations, Repro and Evidence never pass through the
 * editor; the server splices its prose back around them.
 */
import { fromMarkdown } from "mdast-util-from-markdown";
import type { Heading } from "mdast";

import { focusAreaLocation, type FocusArea } from "./focus.js";

export class InvalidDistillError extends Error {}

export type DistilledFinding = { title: string; explanation: string };
export type DistilledReview = { verdict: string; findings: DistilledFinding[] };

function headingText(heading: Heading): string {
  return heading.children.map((child) => ("value" in child ? child.value : "")).join("").trim();
}

/** Models often wrap the whole answer in one markdown fence; the content is the answer. */
function unwrapOuterFence(text: string): string {
  const fenced = /^(`{3,}|~{3,})(?:markdown|md)?[ \t]*\n([\s\S]*)\n\1[ \t]*$/.exec(text.trim());
  return fenced ? fenced[2] : text;
}

/** Parse `## Verdict` then exactly `## Finding 1..count`, in order; fenced blocks cannot fake a heading. */
export function parseDistilledReview(raw: string, count: number): DistilledReview {
  const text = unwrapOuterFence(raw);
  const headings = fromMarkdown(text).children.filter((node): node is Heading => node.type === "heading" && node.depth === 2);
  const expected = ["Verdict", ...Array.from({ length: count }, (_, index) => `Finding ${index + 1}`)];
  const actual = headings.map(headingText);
  if (actual.join("\n") !== expected.join("\n")) throw new InvalidDistillError(`Expected sections ${expected.join(", ")}; got ${actual.join(", ") || "none"}.`);
  const sections = headings.map((heading, index) => text.slice(heading.position!.end.offset, headings[index + 1]?.position!.start.offset ?? text.length).trim());
  const verdict = sections[0];
  if (!verdict) throw new InvalidDistillError("The rewritten verdict is empty.");
  const findings = sections.slice(1).map((section, index) => {
    const title = /^(?:\*\*Title:\*\*|Title:)[ \t]*(\S[^\n]*)\n?/.exec(section);
    const explanation = title ? section.slice(title[0].length).trim() : "";
    if (!title || !explanation) throw new InvalidDistillError(`Finding ${index + 1} needs a Title line and an explanation.`);
    return { title: title[1].replace(/\*\*$/, "").trim(), explanation };
  });
  return { verdict, findings };
}

export type FindingProseEdit = { area: FocusArea; explanation: string; rewrite: DistilledFinding };

/**
 * Replace each finding's heading title and explanation, leaving its location text, Repro, Evidence
 * and everything else untouched. Every finding is located in the original answer before any edit,
 * so one rewrite cannot make another ambiguous; one that is not uniquely located directly under its
 * heading keeps the reviewer's text and is reported in `kept`.
 */
export function spliceFindingProse(answer: string, edits: FindingProseEdit[]): { answer: string; kept: string[] } {
  const kept: string[] = [];
  const located = edits.flatMap(({ area, explanation, rewrite }) => {
    const at = answer.indexOf(explanation);
    const headingStart = answer.lastIndexOf("\n", answer.lastIndexOf("###", at)) + 1;
    // Keep the reviewer's own location text (wrappers, range order) so the finding id is unchanged.
    const location = /^[ \t]*###[ \t]+([`*_]*.*?:\d+(?:-\d+)?[`*_]*)/.exec(answer.slice(headingStart, at));
    if (at < 0 || at !== answer.lastIndexOf(explanation) || answer.slice(headingStart, at).trimEnd().includes("\n") || !location) {
      kept.push(`${focusAreaLocation(area)}: cannot locate its explanation under its heading`);
      return [];
    }
    return [{ start: headingStart, end: at + explanation.length, text: `### ${location[1]} — ${rewrite.title.replace(/\s+/g, " ")}\n${rewrite.explanation}` }];
  });
  let next = answer;
  for (const { start, end, text } of located.sort((a, b) => b.start - a.start)) next = next.slice(0, start) + text + next.slice(end);
  return { answer: next, kept };
}
