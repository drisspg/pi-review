import assert from "node:assert/strict";
import test from "node:test";

import { createReviewPromptApi } from "../../src/review-prompt-api.js";

const files = [
  {
    additions: 3,
    deletions: 1,
    filename: "src/a.ts",
    patch: "@@ -1 +1 @@\n-old\n+new",
    status: "modified",
  },
];

function api() {
  return createReviewPromptApi({
    async currentReviewMemoryPrompt() {
      return "memory rules";
    },
  });
}

test("review prompt API builds code walk prompts with flow-dag purpose", async () => {
  const result = await api().build({ mode: "code-walk", prKey: "pr", prTitle: "Title", files });

  assert.equal(result.purpose, "flow-dag");
  assert.match(result.prompt, /Show me what's going on in PR pr and why, as a show-me HTML page/);
  assert.match(result.prompt, /frontier-editorial/);
  assert.match(result.prompt, /lead of two or three plain sentences under the title that carries the motivation/);
  assert.match(result.prompt, /Size the page to the change. A small fix gets one or two figures; a large feature at most four/);
  assert.match(result.prompt, /these extras count toward the figure limit/);
  assert.match(result.prompt, /Static by default/);
  assert.match(result.prompt, /about 150 words for a small change and 300 for a large one/);
  assert.match(result.prompt, /never a boxed badge/);
  assert.match(result.prompt, /No provenance footer, call-path inventory, tensor table, change map, file list or reviewer-notes section/);
  assert.match(result.prompt, /data-ref="path\/to\/file.py:123"/);
  assert.match(result.prompt, /:root\[data-theme="dark"\]/);
  assert.match(result.prompt, /Return only the HTML document/);
  assert.doesNotMatch(result.prompt, /## Change map/);
  assert.match(result.prompt, /PR title: Title/);
  assert.match(result.prompt, /Status: modified, \+3\/-1/);
});

test("the explain prompt asks for a terminal-style markdown explanation grounded in the diff", async () => {
  const result = await api().build({ mode: "explain", prKey: "pr", prTitle: "Title", files });
  assert.equal(result.purpose, "explain");
  assert.match(result.prompt, /What is PR pr doing\? Explain it to a reviewer the way the show-me skill's terminal route would/);
  assert.match(result.prompt, /Return markdown only/);
  assert.match(result.prompt, /Mermaid flowchart/);
  assert.match(result.prompt, /PR title: Title/);
  assert.match(result.prompt, /Status: modified, \+3\/-1/);
});

test("review prompt API builds conceptual guide walkthroughs", async () => {
  const result = await api().build({ mode: "guide-review", prKey: "pr", prTitle: "Title", files });

  assert.equal(result.purpose, "guide-review");
  assert.match(result.prompt, /conceptual review walkthrough/);
  assert.match(result.prompt, /not a risk scan/);
  assert.match(result.prompt, /not filesystem order/);
  assert.match(result.prompt, /path:startLine-endLine/);
  assert.match(result.prompt, /Do not pad to a minimum, impose a fixed maximum/);
  assert.match(result.prompt, /full-file navigation references, not publishable comment anchors/);
  assert.match(result.prompt, /surrounding unchanged code outside the supplied patch/);
  assert.match(result.prompt, /Inspect the HEAD file before citing lines/);
  assert.doesNotMatch(result.prompt, /reviewable changed line/);
  assert.match(result.prompt, /Every stop must earn its place/);
  assert.match(result.prompt, /Never emit one stop per hunk, per file/);
  assert.match(result.prompt, /Always explain how the implementation fits together/);
});

test("review prompt API injects memory for main and focus review prompts", async () => {
  const main = await api().build({ mode: "main-review", prKey: "pr", previousAiReview: "old review", previousFocusAreas: "old focus", files });
  const focus = await api().build({ mode: "focus-review", prKey: "pr", prTitle: "Title", previousFocusAreas: "old focus", files });

  assert.equal(main.purpose, "main-review");
  assert.match(main.prompt, /Reviewer preference memory:\nmemory rules/);
  assert.match(main.prompt, /Previous full review:\nold review/);
  assert.equal(focus.purpose, "focus-review");
  assert.match(focus.prompt, /Previous focus scan state:\nold focus/);
  assert.match(main.prompt, /provisional maintainer judgment/i);
  assert.match(main.prompt, /previous report.*not proof/i);
  assert.match(focus.prompt, /one or two highest-consequence risks/i);
  assert.match(focus.prompt, /supported user overrides/i);
  assert.match(focus.prompt, /No focus areas found\./);
});

test("verification requests counterevidence outside the navigable findings list", async () => {
  const { purpose, prompt } = await api().build({ mode: "review-verify", prKey: "pr", files, maintainerDraft: "Possible stale cache", investigation: "Eviction is serialized" });
  assert.equal(purpose, "focus-review");
  for (const input of ["Possible stale cache", "Eviction is serialized", "src/a.ts"]) assert.ok(prompt.includes(input));
  assert.match(prompt, /disprove each provisional blocker/i);
  assert.match(prompt, /refuted.*uncertain/i);
  assert.match(prompt, /before.*## Focus areas/);
  assert.match(prompt, /path:startLine-endLine — short title/);
  assert.match(prompt, /do not guess line numbers or anchor at deleted files/);
  assert.match(prompt, /without the clean marker/);
  assert.match(prompt, /`### Repro` heading after the explanation/);
  assert.match(prompt, /public entry point real callers use/);
  assert.match(prompt, /whether you ran it/);
});

test("synthesis reconciles the draft against verification without duplicating inline feedback", async () => {
  const { purpose, prompt } = await api().build({ mode: "review-synthesis", prKey: "pr", files, maintainerDraft: "Request changes: possible stale cache", investigation: "Refuted: eviction takes the same lock.\nNo focus areas found." });
  assert.equal(purpose, "main-review");
  for (const input of ["Request changes: possible stale cache", "Refuted: eviction takes the same lock.", "src/a.ts"]) assert.ok(prompt.includes(input));
  assert.match(prompt, /do not resurrect refuted claims/i);
  assert.match(prompt, /name its trigger and observable consequence/i);
  assert.match(prompt, /triggering call as a short fenced snippet tagged with the caller's language \(never `text` or `diff`\)/);
  assert.match(prompt, /leave their details and action items inline/i);
  assert.match(prompt, /unverified.*why/i);
});

test("every stage that can create, keep or state a blocker shares the realistic-trigger bar", async () => {
  const handoff = { files, maintainerDraft: "Hold: count overflows at 2**31", investigation: "Needs 2**31 selections in one row" };
  for (const mode of ["main-review", "focus-review", "review-verify", "review-synthesis"]) {
    const { prompt } = await api().build({ mode, prKey: "pr", prTitle: "Title", ...handoff });
    assert.match(prompt, /behavior blocker needs a trigger that a realistic caller of this code can hit/, mode);
    assert.match(prompt, /estimate the smallest triggering input and the memory it needs/, mode);
    assert.match(prompt, /opt-in override of the runtime environment/, mode);
    assert.match(prompt, /unverified suspicion is a question, not a blocker/, mode);
  }
  const { prompt: verify } = await api().build({ mode: "review-verify", prKey: "pr", ...handoff });
  assert.match(verify, /follow-up as a finding whose body starts with \*\*Non-blocking\.\*\*/);
  const { prompt: synthesis } = await api().build({ mode: "review-synthesis", prKey: "pr", ...handoff });
  assert.match(synthesis, /promote a question or follow-up into a blocker/);
});

test("with fan-out, verification merges duplicates with a pass count and synthesis reconciles without voting", async () => {
  const handoff = { mode: "review-verify", prKey: "pr", files, maintainerDraft: "Draft", investigation: "Investigation" };
  const single = await api().build(handoff);
  assert.doesNotMatch(single.prompt, /independent passes/);
  const verify = await api().build({ ...handoff, generalPasses: 1, focusPasses: 3 });
  assert.match(verify.prompt, /the investigation from 3 independent Focus passes/);
  assert.doesNotMatch(verify.prompt, /General passes/, "a single General pass is handed over unlabeled");
  assert.match(verify.prompt, /how many passes raised it/);
  assert.match(verify.prompt, /"no report" did not finish, which is not evidence of a clean result/);
  const synthesis = (generalPasses: number) => api().build({ ...handoff, mode: "review-synthesis", generalPasses, focusPasses: 3 });
  assert.match((await synthesis(3)).prompt, /the maintainer draft from 3 independent General passes[\s\S]*do not count votes/);
  assert.doesNotMatch((await synthesis(1)).prompt, /independent .* passes/, "synthesis sees one verified investigation, so only its drafts can be plural");
});

test("a fan-out discovery pass gets a suggested starting point, not a scope", async () => {
  for (const mode of ["main-review", "focus-review"]) {
    const base = { mode, prKey: "pr", prTitle: "Title", files };
    assert.doesNotMatch((await api().build(base)).prompt, /You are pass/, mode);
    const { prompt } = await api().build({ ...base, pass: 2, passCount: 4, startFiles: ["src/a.ts", "src/b.ts"] });
    assert.match(prompt, /You are pass 2 of 4[\s\S]*start with src\/a\.ts, src\/b\.ts/, mode);
    assert.match(prompt, /only a starting point: follow callers, tests and the rest of the diff/, mode);
  }
});

test("both handoff stages require the two reports and the changed files", async () => {
  for (const mode of ["review-verify", "review-synthesis"]) {
    const complete = { mode, prKey: "pr", files, maintainerDraft: "Draft", investigation: "Investigation" };
    for (const key of ["maintainerDraft", "investigation", "files"]) {
      await assert.rejects(api().build({ ...complete, [key]: undefined }), new RegExp(`Expected ${key}`));
    }
  }
});

test("the editor pass gets the finished review, keeps its claims, and leaves Repro and Evidence out of its output", async () => {
  const finding = { location: "src/a.ts:1", title: "guard row overwritten", explanation: "An empty split writes a row.", repro: "run(rows=64)", evidence: "src/a.ts:1 writes row 64." };
  const { purpose, prompt } = await api().build({ mode: "review-distill", prKey: "pr", verdict: "Hold: empty splits corrupt the guard.", findings: [finding] });
  assert.equal(purpose, "review-distill");
  for (const input of Object.values(finding)) assert.ok(prompt.includes(input), input);
  assert.ok(prompt.includes("Hold: empty splits corrupt the guard."));
  assert.match(prompt, /## Verdict[\s\S]*## Finding 1\nTitle:/);
  assert.match(prompt, /Never add a claim, soften or strengthen one/);
  assert.match(prompt, /Repro and Evidence stay visible below it/);
  assert.match(prompt, /Do not write Repro or Evidence sections/);
  await assert.rejects(api().build({ mode: "review-distill", prKey: "pr", findings: [] }), /Expected verdict/);
  await assert.rejects(api().build({ mode: "review-distill", prKey: "pr", verdict: "v", findings: [{ ...finding, explanation: "" }] }), /finding 1/);
});

test("review prompt API builds test-pr prompts for CLI-first validation", async () => {
  const result = await api().build({ mode: "test-pr", prKey: "pr", testIntent: "verify the new backend endpoint", gpuRequired: true, files });

  assert.equal(result.purpose, "test-pr");
  assert.match(result.prompt, /Test PR pr from the command line/);
  assert.match(result.prompt, /verify the new backend endpoint/);
  assert.match(result.prompt, /exercise the backend contract directly first/);
  assert.match(result.prompt, /GPU validation was requested/);
  assert.match(result.prompt, /src\/a\.ts/);
});

test("review prompt API builds chat prompts with typed purposes", async () => {
  const inline = await api().build({ mode: "inline-chat", prKey: "pr", path: "src/a.ts", line: 12, startLine: 10, side: "RIGHT", hunk: "@@", question: "why?" });
  const focus = await api().build({ mode: "focus-chat", prKey: "pr", path: "src/a.ts", startLine: 4, endLine: 6, body: "finding", question: "what now?" });
  const chat = await api().build({ mode: "ai-chat", prKey: "pr", previousDialogue: "User: hi", question: "next?" });

  assert.equal(inline.purpose, "inline-chat");
  assert.match(inline.prompt, /File: src\/a\.ts\. Lines: 10-12\. Side: RIGHT/);
  assert.match(inline.prompt, /draft_review_comment tool/);
  // Review chats never edit the checkout; proposed diffs ship as draft comments.
  assert.match(inline.prompt, /never modify repository files/);
  assert.match(inline.prompt, /```suggestion block/);
  for (const { prompt } of [inline, focus, chat]) assert.match(prompt, /use suggest_change for exact replacement code/);
  assert.doesNotMatch(inline.prompt, /only edit code when the user explicitly asks/);
  assert.match(inline.prompt, /gh pr view <number-or-url>/);
  assert.match(inline.prompt, /Question: why\?/);
  assert.equal(focus.purpose, "focus-chat");
  assert.match(focus.prompt, /Focus area: src\/a\.ts:4-6/);
  assert.match(focus.prompt, /draft_review_comment tool/);
  assert.match(focus.prompt, /Do not check out, rebase, push, or modify ghstack's synthetic branches/);
  assert.equal(chat.purpose, "chat");
  assert.match(chat.prompt, /Previous dialogue:\nUser: hi/);
  assert.match(chat.prompt, /git log -n 20 --format=full/);
  assert.match(chat.prompt, /Do not create drafts for ordinary questions/);
});

test("review prompt API builds copyable review feedback bundles", async () => {
  const result = await api().build({
    mode: "review-feedback",
    prKey: "org/repo#1",
    prTitle: "Improve review panel",
    prUrl: "https://github.com/org/repo/pull/1",
    headSha: "abc123",
    userComments: [{ kind: "Inline review comment", author: "reviewer", location: "src/a.ts:4", state: "unresolved", body: "please handle this edge case", url: "comment-url" }],
    aiComments: [{ role: "user", kind: "chat", text: "what should I test?" }, { role: "pi", title: "Follow-up", kind: "chat", text: "add a regression test" }],
    focusAreas: [
      { path: "src/a.ts", startLine: 4, endLine: 6, title: "edge case", body: "src/a.ts:4-6 — check error state", viewed: false },
      { path: "src/b.ts", startLine: 10, endLine: 12, title: "dismissed concern", body: "src/b.ts:10-12 — not worth addressing", viewed: true },
    ],
    globalFeedback: "Global review says the flow is sound.",
    maintainerDraft: "Provisional candidate, not feedback",
    investigation: "Private verification notes, not feedback",
  });

  assert.equal(result.purpose, "review-feedback");
  assert.match(result.prompt, /Role: I am the reviewer/);
  assert.match(result.prompt, /scoped AGENTS\.md or REVIEW\.md/);
  assert.match(result.prompt, /not permission to expand the task/);
  assert.match(result.prompt, /Mode: Act\. My notes that are clear and correct are already approved/);
  assert.match(result.prompt, /Do not ask me to sign off on them and do not restate them back to me/);
  assert.match(result.prompt, /Stop to ask only when a note is ambiguous, technically wrong/);
  assert.match(result.prompt, /\*\*Done\*\* — one line per change/);
  assert.match(result.prompt, /\*\*Questions\*\* — only for what you could not decide/);
  assert.match(result.prompt, /\*\*Not changed\*\*.*serious bug left open/);
  assert.match(result.prompt, /AI items .* suggestions only/);
  assert.match(result.prompt, /Never present AI items as my requests/);
  // My own review notes are not incoming threads or communication tasks.
  assert.match(result.prompt, /Never draft, suggest, or return reply text/);
  assert.doesNotMatch(result.prompt, /suggest reply text/);
  assert.doesNotMatch(result.prompt, /For each thread that needs a human response/);
  assert.match(result.prompt, /Do not add "needs reply" or communication follow-up tasks/);
  assert.match(result.prompt, /PR: org\/repo#1/);
  assert.match(result.prompt, /Inline review comment · @reviewer · src\/a\.ts:4 · unresolved/);
  assert.match(result.prompt, /please handle this edge case/);
  assert.match(result.prompt, /User · chat\nwhat should I test\?/);
  assert.match(result.prompt, /Pi · Follow-up · chat\nadd a regression test/);
  assert.match(result.prompt, /src\/a\.ts:4-6 — edge case/);
  // Checked-off focus areas stay out of the feedback pool.
  assert.doesNotMatch(result.prompt, /dismissed concern|Provisional candidate|Private verification notes/);
  assert.match(result.prompt, /Use AI-GLOBAL as context only/);
  assert.match(result.prompt, /checked off 1 focus area as handled or not worth addressing/);
  assert.match(result.prompt, /Global review says the flow is sound/);
});

test("feedback provenance separates my five review instructions from GitHub discussion and AI findings", async () => {
  const notes = ["Why False here?", "Why two variables?", "Do both settings carry one policy?", "Tighten the K3 formatting", "Use my supplied default rationale"];
  const { prompt } = await api().build({
    mode: "review-feedback", prKey: "org/repo#1",
    userComments: [
      ...notes.map((body, index) => ({ source: "requester-draft", id: `D${index + 1}`, kind: "Local draft comment", author: "You", body })),
      { source: "github", id: "G-conversation-7", kind: "Conversation comment", author: "bot", body: "Review completed with no findings" },
    ],
    globalFeedback: "Routing mocks might have a signature mismatch; verify independently.",
  });
  const ownSection = prompt.split("## Requester-authored private review notes")[1].split("## GitHub discussion")[0];
  const githubSection = prompt.split("## GitHub discussion")[1].split("## AI panel dialogue")[0];
  for (const [index, body] of notes.entries()) {
    assert.ok(ownSection.includes(`### D${index + 1}.`));
    assert.ok(ownSection.includes(body));
    assert.ok(!githubSection.includes(body));
  }
  assert.match(ownSection, /Requester \(you\)/);
  assert.match(githubSection, /G-conversation-7.*@bot/);
  assert.match(prompt, /AI global feedback \[AI-GLOBAL\]/);
  assert.match(prompt, /technical claims still need verification/);
  assert.match(prompt, /independently verified findings from unchecked claims/);
  assert.match(prompt, /Deduplicate overlapping points while retaining all contributing IDs/);
  assert.match(prompt, /Bot\/status-only comments do not create action items/);
  assert.doesNotMatch(prompt, /## GitHub\/user comments/);
});

test("legacy drafts are classified by known kind while explicit provenance wins", async () => {
  const { prompt } = await api().build({ mode: "review-feedback", prKey: "pr", userComments: [
    { kind: "Local overall review", author: "You", body: "Legacy overall note" },
    { kind: "Local draft comment", author: "You", body: "Legacy requester note" },
    { source: "github", kind: "Local draft comment", author: "You", body: "Explicit GitHub context" },
    { kind: "Inline review comment", author: "You", body: "A GitHub username is not proof of ownership" },
  ] });
  const ownSection = prompt.split("## Requester-authored private review notes")[1].split("## GitHub discussion")[0];
  assert.match(ownSection, /### R0\. Local overall review/);
  assert.match(ownSection, /### D1\. Local draft comment/);
  assert.match(ownSection, /Legacy requester note/);
  assert.doesNotMatch(ownSection, /Explicit GitHub context|A GitHub username/);
});

test("review prompt API builds private GitHub draft handoff prompts", async () => {
  const result = await api().build({
    mode: "github-draft-handoff",
    prKey: "org/repo#1",
    prTitle: "Fix edge case",
    prUrl: "https://github.com/org/repo/pull/1",
    headSha: "abc123",
    comments: [{ path: "src/a.ts", startLine: 4, line: 6, body: "handle the empty case", diffHunk: "@@ -4,3 +4,3 @@" }],
  });

  assert.equal(result.purpose, "github-draft-handoff");
  assert.doesNotMatch(result.prompt, /scoped AGENTS\.md or REVIEW\.md/);
  assert.match(result.prompt, /private GitHub review drafts/);
  assert.match(result.prompt, /I am the reviewer who authored these private drafts/);
  assert.match(result.prompt, /Task: Implement each valid requested change/);
  assert.match(result.prompt, /do not mark them as needing replies/);
  assert.match(result.prompt, /D1\. Private draft: src\/a\.ts:4-6/);
  assert.match(result.prompt, /handle the empty case/);
  assert.match(result.prompt, /Do not publish, submit, edit, or delete/);
});

test("review prompt API validates mode and required inputs", async () => {
  await assert.rejects(api().build({}), /Expected mode/);
  await assert.rejects(api().build({ mode: "missing" }), /Unknown prompt mode missing/);
  await assert.rejects(api().build({ mode: "main-review", prKey: "pr" }), /Expected files/);
  await assert.rejects(api().build({ mode: "test-pr", prKey: "pr" }), /Expected testIntent/);
  await assert.rejects(api().build({ mode: "focus-chat", prKey: "pr", path: "p", startLine: 1, body: "b", question: "q" }), /Expected focus range/);
  await assert.rejects(api().build({ mode: "review-feedback", prKey: "pr", userComments: [{ body: "" }] }), /Expected userComments\.body/);
  await assert.rejects(api().build({ mode: "review-feedback", prKey: "pr", aiComments: [{ role: "pi" }] }), /Expected aiComments role and text/);
  await assert.rejects(api().build({ mode: "review-feedback", prKey: "pr", focusAreas: [{ path: "p", body: "b", startLine: 1 }] }), /Expected focusAreas location/);
  // A scan can emit a location with a title but no description; the copy must not fail on it.
  const bodyless = await api().build({ mode: "review-feedback", prKey: "pr", focusAreas: [{ path: "src/a.ts", startLine: 4, endLine: 4, title: "edge case", body: "" }] });
  assert.match(bodyless.prompt, /### F1\. src\/a\.ts:4 — edge case\n\n/);
  await assert.rejects(api().build({ mode: "review-feedback", prKey: "pr", userComments: [{ source: "unknown", body: "note" }] }), /Expected userComments.source/);
  await assert.rejects(api().build({ mode: "github-draft-handoff", prKey: "pr", comments: [] }), /Expected GitHub draft comments/);
  await assert.rejects(api().build({ mode: "github-draft-handoff", prKey: "pr", comments: [{ path: "p", body: "" }] }), /Expected GitHub draft comment location and body/);
});

test("PyTorch pre-review prompt asks the four guide questions, one recommendation, and summarizes files without patches", async () => {
  const result = await api().build({ mode: "pytorch-pre-review", prKey: "github.com/pytorch/pytorch#1", prTitle: "Fix grad", author: "alice", body: "Fixes #9", labels: ["triaged"], linkedIssues: [{ number: 9, title: "grad bug", labels: ["actionable"] }], files });

  assert.equal(result.purpose, "pytorch-pre-review");
  assert.match(result.prompt, /under a minute/);
  assert.match(result.prompt, /Recommendation: Accept/);
  assert.match(result.prompt, /Recommendation: Back to draft/);
  assert.match(result.prompt, /Recommendation: Close/);
  assert.match(result.prompt, /- #9 grad bug \[actionable\]/);
  assert.match(result.prompt, /- src\/a\.ts \(\+3\/-1\)/);
  assert.doesNotMatch(result.prompt, /\+new/);
});

test("PyTorch pre-review prompt judges direction: stale descriptions are not a draft reason, an already-fixed issue is", async () => {
  const { prompt } = await api().build({ mode: "pytorch-pre-review", prKey: "github.com/pytorch/pytorch#1" });

  assert.match(prompt, /Descriptions often lag the code/);
  assert.match(prompt, /still Accept when the direction is sound/);
  assert.match(prompt, /linked issue is already fixed or closed/);
  assert.match(prompt, /Stay high level: read the diff only for the shape of the change/);
  assert.doesNotMatch(prompt, /checkout/i, "pre-review never asks the model to inspect a checkout");
});
