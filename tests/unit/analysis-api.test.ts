import assert from "node:assert/strict";
import test from "node:test";

import { createAnalysisApi, type AnalysisApiDeps } from "../../src/analysis-api.js";
import { ANALYSIS_STOPPED, EXPLAIN_VERSION, OVERVIEW_VERSION, REVIEW_PAIR_VERSION, type AnalysisRun } from "../../src/analysis-types.js";
import { validateReviewDraftTarget, type ReviewDraftToolContext } from "../../src/review-draft-tool.js";
import type { AiReviewRecord, FocusScanRecord, StoredPullRequest } from "../../src/types.js";

const context: ReviewDraftToolContext = { headSha: "head", files: [{ filename: "Makefile", status: "modified", additions: 2, deletions: 0, changes: 2, patch: "@@ -1 +1,3 @@\n target:\n+\techo build\n+\techo done" }] };

const visual = ["```review-visual", "Base: source → old result", "HEAD: source → new result", "```"].join("\n");
const graph = (edges: Array<{ from: string; to: string }>) => "```schematic\n" + JSON.stringify({
  nodes: [{ id: "worker", label: "Worker 0" }, { id: "rows", label: "Rows [0, n)" }], edges,
}, null, 2) + "\n```";
const assignment = graph([{ from: "worker", to: "rows" }]);
const verdict = `Verified verdict.\n\n${visual}`;

function fixture(answer = "No focus areas found.") {
  let current: ReviewDraftToolContext | null = context;
  const saved: unknown[] = [];
  const prompts: Record<string, unknown>[] = [];
  const deps: AnalysisApiDeps = {
    contextForPr: () => current,
    listRecentPullRequests: async () => [],
    listAiReviews: async () => [], listFocusScans: async () => [], listGuideReviews: async () => [], listOverviews: async () => [], listExplains: async () => [],
    buildPrompt: async (payload) => { prompts.push(payload); return { prompt: String(payload.mode), purpose: String(payload.mode) }; },
    askPi: async (_pr, _prompt, mode) => mode === "review-verify" ? `Verification evidence\n## Focus areas\n${answer.replace(/^## Focus areas\s*\n/, "")}` : ["guide-review", "code-walk"].includes(mode) ? answer : mode === "review-synthesis" ? verdict : `${mode} result`,
    modelForRun: async () => ({ model: "openai-codex/gpt-6-astra", thinkingLevel: "medium" }),
    saveReviewPair: async pair => {
      saved.push(pair);
      const timestamps = { createdAt: "now", updatedAt: "now" };
      return { review: { ...pair.review, ...timestamps, id: "review" }, scan: { ...pair.scan, ...timestamps, id: "scan" } };
    },
    saveGuideReview: async (record) => { saved.push(record); return { ...record, id: "guide", createdAt: "now", updatedAt: "now" }; },
    saveOverview: async (record) => { saved.push(record); return { ...record, id: "overview", createdAt: "now", updatedAt: "now" }; },
    saveExplain: async (record) => { saved.push(record); return { ...record, id: "explain", createdAt: "now", updatedAt: "now" }; },
  };
  return { deps, saved, prompts, setContext: (next: ReviewDraftToolContext | null) => { current = next; } };
}

/** Wait for deterministic fake work without coupling tests to polling intervals. */
async function settled(run: AnalysisRun): Promise<AnalysisRun> {
  for (let i = 0; i < 100 && run.status === "running"; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.notEqual(run.status, "running");
  return run;
}

test("analysis persists without a browser and ignores client-supplied prompts/files", async () => {
  const f = fixture();
  const api = createAnalysisApi(f.deps);
  const { run } = await api.start({ prKey: "pr", headSha: "head", kind: "focus-review", prompt: "untrusted", files: [] });
  await settled(run);
  assert.equal(run.status, "complete");
  assert.equal(f.saved.length, 1);
  assert.deepEqual(f.prompts[0].files, context.files);
  assert.equal(run.result?.record.provenance?.version, REVIEW_PAIR_VERSION);
  assert.equal(run.result?.record.headSha, "head");
  assert.deepEqual((await api.status({ runId: run.id })).run, run);
});

test("simultaneous requests join one run, including forced refreshes", async () => {
  const f = fixture();
  let finish!: (answer: string) => void;
  const ask = f.deps.askPi;
  f.deps.askPi = (pr, mode, purpose) => mode === "focus-review" ? new Promise((resolve) => { finish = resolve; }) : ask(pr, mode, purpose);
  const api = createAnalysisApi(f.deps);
  const [a, b] = await Promise.all([api.start({ prKey: "pr", headSha: "head", kind: "focus-review" }), api.start({ prKey: "pr", headSha: "head", kind: "focus-review", force: true })]);
  assert.equal(a.run.id, b.run.id);
  await new Promise((resolve) => setImmediate(resolve));
  finish("No focus areas found.");
  await settled(a.run);
  assert.equal(f.saved.length, 1);
});

test("invalid output and invalid anchors never persist or count as clean", async () => {
  for (const answer of ["I could not complete this scan.", "Pi completed without assistant text.", "### other.ts:2 — Bug\nWrong file.", "### Makefile:0 — Bug\nInvalid line.", "### Makefile:9007199254740992 — Bug\nUnsafe line number.", "### Makefile:2", "### Makefile:2 — Headline only", "### Makefile:2 — Trace only\n### Evidence\nstack frame", "- Makefile:2 — Untitled section\nAn explanation.\n### Evidence\n- Makefile:3 — Citation\nA trace, not another finding."]) {
    const f = fixture(answer);
    const { run } = await createAnalysisApi(f.deps).start({ prKey: "pr", headSha: "head", kind: "focus-review" });
    await settled(run);
    assert.equal(run.status, "invalid", answer);
    assert.ok(run.rawAnswer?.endsWith(answer));
    assert.equal(f.saved.length, 0);
  }
});

test("extensionless file findings are validated and returned as typed areas", async () => {
  const f = fixture(`### Makefile:2-3 — Build failure\nThe target exits early.\n\n${visual}`);
  const { run } = await createAnalysisApi(f.deps).start({ prKey: "pr", headSha: "head", kind: "focus-review" });
  await settled(run);
  assert.equal(run.status, "complete");
  assert.equal(run.result?.kind, "focus-review");
  if (run.result?.kind === "focus-review") assert.equal(run.result.areas[0].path, "Makefile");
});

test("mixed prose and a clean marker below the publication boundary do not count as clean", async () => {
  const answer = "Checked the routing algebra, staged backward contracts, nightly collective autograd support, and nearby tests. The PR reports 14 passing two-GPU tests plus GB200 graph validation; I couldn’t independently rerun CUDA/NCCL tests on this macOS host. No high-signal concern survived the read-only investigation.No focus areas found.";
  const f = fixture(answer);
  const { run } = await createAnalysisApi(f.deps).start({ prKey: "pr", headSha: "head", kind: "focus-review" });
  await settled(run);
  assert.equal(run.status, "invalid");
  assert.equal(f.saved.length, 0);
});

for (const kind of ["guide-review", "focus-review"] as const) {
  test(`${kind} navigates surrounding HEAD code without requiring a reviewable patch`, async () => {
    for (const patch of [context.files[0].patch, undefined]) {
      const location = `${kind === "guide-review" ? "-" : "###"} model.py:542-550 — Follow the caller\nInspect surrounding implementation.`;
      const f = fixture(kind === "guide-review" ? `## Review guide\n### 1. Call path\n${location}` : `## Focus areas\n${location}\n\n${visual}`);
      const navigationContext = { ...context, files: [{ ...context.files[0], filename: "model.py", patch }] };
      f.setContext(navigationContext);
      const { run } = await createAnalysisApi(f.deps).start({ prKey: "pr", headSha: "head", kind });
      await settled(run);
      assert.equal(run.status, "complete", run.error);
      assert.equal(f.saved.length, 1);
      const areas = run.result?.kind === "guide-review" ? run.result.chapters[0].steps : run.result?.kind === "focus-review" ? run.result.areas : [];
      assert.deepEqual(areas.map(({ path, startLine, endLine }) => ({ path, startLine, endLine })), [{ path: "model.py", startLine: 542, endLine: 550 }]);
      assert.throws(() => validateReviewDraftTarget(navigationContext, { path: "model.py", line: 542, body: "Actual inline comment" }), /not reviewable|patch.*unavailable/);
    }
  });

  test(`${kind} rejects deleted-file navigation targets`, async () => {
    const location = `${kind === "guide-review" ? "-" : "###"} Makefile:2 — Removed code\nThis location is gone from HEAD.`;
    const f = fixture(kind === "guide-review" ? `## Review guide\n### 1. Removal\n${location}` : location);
    f.setContext({ ...context, files: [{ ...context.files[0], status: "removed" }] });
    const { run } = await createAnalysisApi(f.deps).start({ prKey: "pr", headSha: "head", kind });
    await settled(run);
    assert.equal(run.status, "invalid");
    assert.equal(f.saved.length, 0);
  });

  test(`${kind} ranges may connect two reviewable diff hunks`, async () => {
    const location = `${kind === "guide-review" ? "-" : "###"} Makefile:2-21 — Follow the build path\nCheck how setup connects to the later target.`;
    const f = fixture(kind === "guide-review" ? `## Review guide\n### 1. Build lifecycle\n${location}` : `## Focus areas\n${location}\n\n${visual}`);
    const twoHunks = { ...context, files: [{ ...context.files[0], patch: "@@ -1,3 +1,3 @@\n target:\n-\techo old\n+\techo new\n context\n@@ -20,3 +20,3 @@\n later:\n-\techo before\n+\techo after\n end" }] };
    f.setContext(twoHunks);
    const { run } = await createAnalysisApi(f.deps).start({ prKey: "pr", headSha: "head", kind });
    await settled(run);
    assert.equal(run.status, "complete", run.error);
    assert.equal(f.saved.length, 1);
    assert.throws(() => validateReviewDraftTarget(twoHunks, { path: "Makefile", startLine: 2, line: 21, body: "Actual inline comment" }), /same diff hunk/);
  });
}

test("refresh invalidates old work before it can save", async () => {
  const f = fixture();
  let finish!: (answer: string) => void;
  const ask = f.deps.askPi;
  f.deps.askPi = (pr, mode, purpose) => mode === "focus-review" ? new Promise((resolve) => { finish = resolve; }) : ask(pr, mode, purpose);
  const api = createAnalysisApi(f.deps);
  const { run } = await api.start({ prKey: "pr", headSha: "head", kind: "focus-review" });
  await new Promise((resolve) => setImmediate(resolve));
  api.invalidate("pr");
  f.setContext({ ...context, headSha: "new" });
  finish("No focus areas found.");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(run.status, "cancelled");
  assert.equal(f.saved.length, 0);
  await assert.rejects(api.start({ prKey: "pr", headSha: "head", kind: "focus-review" }), /current PR revision/);
});

test("same-HEAD metadata refreshes do not cancel an active analysis", async () => {
  const f = fixture();
  let finish!: (answer: string) => void;
  const ask = f.deps.askPi;
  f.deps.askPi = (pr, mode, purpose) => mode === "focus-review" ? new Promise((resolve) => { finish = resolve; }) : ask(pr, mode, purpose);
  const api = createAnalysisApi(f.deps);
  const { run } = await api.start({ prKey: "pr", headSha: "head", kind: "focus-review" });
  await new Promise((resolve) => setImmediate(resolve));
  f.setContext({ ...context, files: [...context.files] });
  finish("No focus areas found.");
  await settled(run);
  assert.equal(run.status, "complete");
  assert.equal(f.saved.length, 1);
  await assert.rejects(api.status({ runId: "unknown" }), /Unknown analysis run/);
});

test("failures can be retried and do not poison deduplication", async () => {
  const f = fixture();
  const ask = f.deps.askPi;
  f.deps.askPi = async () => { throw new Error("model unavailable"); };
  const api = createAnalysisApi(f.deps);
  const { run } = await api.start({ prKey: "pr", headSha: "head", kind: "focus-review" });
  await settled(run);
  assert.equal(run.status, "failed");
  f.deps.askPi = ask;
  const retry = await api.start({ prKey: "pr", headSha: "head", kind: "focus-review" });
  await settled(retry.run);
  assert.equal(retry.run.status, "complete");
  assert.notEqual(run.id, retry.run.id);
});

test("guide and overview contracts reject incomplete artifacts", async () => {
  for (const kind of ["guide-review", "code-walk"] as const) {
    const f = fixture("Partial response");
    const { run } = await createAnalysisApi(f.deps).start({ prKey: "pr", headSha: "head", kind });
    await settled(run);
    assert.equal(run.status, "invalid");
    assert.equal(f.saved.length, 0);
  }
});

test("the text explanation saves the markdown answer on its own and is reused for the same head", async () => {
  const text = "PR widens the tiles.\n\n### Flow\n```mermaid\nflowchart TD\n  a --> b\n```";
  const f = fixture(text);
  const ask = f.deps.askPi;
  f.deps.listRecentPullRequests = async () => [{ key: "pr", title: "Widen tiles", body: "Why the tiles are too narrow." } as StoredPullRequest];
  f.deps.askPi = (pr, prompt, mode) => mode === "explain" ? Promise.resolve(text) : ask(pr, prompt, mode);
  const { run } = await createAnalysisApi(f.deps).start({ prKey: "pr", headSha: "head", kind: "explain" });
  await settled(run);
  assert.equal(run.status, "complete", run.error);
  assert.equal(run.result?.kind, "explain");
  assert.equal(run.result?.record.answer, text);
  assert.equal(run.result?.record.provenance?.version, EXPLAIN_VERSION);
  assert.equal(f.prompts[0].mode, "explain");
  assert.equal(f.prompts[0].prBody, "Why the tiles are too narrow.");

  const reuse = fixture();
  reuse.deps.listExplains = async () => [{ ...run.result!.record }];
  reuse.deps.askPi = async () => { throw new Error("a current explanation is reused"); };
  const { run: reused } = await createAnalysisApi(reuse.deps).start({ prKey: "pr", headSha: "head", kind: "explain" });
  await settled(reused);
  assert.equal(reused.result?.record.answer, text);
});

test("the overview saves only its HTML page, and a markdown overview from before is rebuilt", async () => {
  const page = "<!doctype html>\n<html><body><h2>1. The fix</h2><svg></svg></body></html>";
  const f = fixture("Here is the page:\n\n```html\n" + page + "\n```");
  const legacy = { id: "old", prKey: "pr", headSha: "head", answer: "## TL;DR\nOld.\n## Schematic\nx\n## Change map\n- a\n## Reviewer notes\n- b", provenance: { runId: "old", version: 1 }, createdAt: "then", updatedAt: "then" };
  f.deps.listOverviews = async () => [legacy];
  const { run } = await createAnalysisApi(f.deps).start({ prKey: "pr", headSha: "head", kind: "code-walk" });
  await settled(run);
  assert.equal(run.status, "complete", run.error);
  assert.equal(run.result?.record.answer, page);
  assert.equal(f.saved.length, 1);

  const reuse = fixture("unused");
  reuse.deps.listOverviews = async () => [{ ...legacy, answer: page, provenance: { runId: "new", version: OVERVIEW_VERSION } }];
  reuse.deps.askPi = async () => { throw new Error("a current HTML overview is reused"); };
  const { run: reused } = await createAnalysisApi(reuse.deps).start({ prKey: "pr", headSha: "head", kind: "code-walk" });
  await settled(reused);
  assert.equal(reused.status, "complete", reused.error);
  assert.equal(reused.result?.record.answer, page);

  const truncated = fixture(page.replace("</html>", ""));
  const { run: cut } = await createAnalysisApi(truncated.deps).start({ prKey: "pr", headSha: "head", kind: "code-walk" });
  await settled(cut);
  assert.equal(cut.status, "invalid");
  assert.equal(truncated.saved.length, 0);
});

test("reuse a current pair, but regenerate on force or a missing companion", async () => {
  const f = fixture();
  f.deps.listAiReviews = async () => [{ id: "review", prKey: "pr", headSha: "head", answer: verdict, createdAt: "now", updatedAt: "now", provenance: { runId: "main", reviewPairId: "pair", version: REVIEW_PAIR_VERSION, model: "astra", thinkingLevel: "medium" } }];
  f.deps.listFocusScans = async () => [{ id: "cached", prKey: "pr", headSha: "head", answer: "No focus areas found.", areaStates: {}, createdAt: "now", updatedAt: "now", provenance: { runId: "old", reviewPairId: "pair", version: REVIEW_PAIR_VERSION, model: "astra", thinkingLevel: "medium" } }];
  const api = createAnalysisApi(f.deps);
  const { run } = await api.start({ prKey: "pr", headSha: "head", kind: "focus-review" });
  await settled(run);
  assert.equal(run.result?.record.id, "cached");
  assert.equal(f.prompts.length, 0);
  const refreshed = await api.start({ prKey: "pr", headSha: "head", kind: "focus-review", force: true });
  await settled(refreshed.run);
  assert.equal(f.prompts.length, 4);
  // A same-HEAD legacy/imported half is not evidence for this verdict.
  f.deps.listAiReviews = async () => [];
  const orphan = await api.start({ prKey: "pr", headSha: "head", kind: "focus-review" });
  await settled(orphan.run);
  assert.notEqual(orphan.run.result?.record.id, "cached");
  assert.equal(f.prompts.length, 8);
});

test("both views join one investigation; only verified evidence and the reconciled verdict survive", async () => {
  const f = fixture();
  const answers: Record<string, string> = {
    "main-review": "Possible blocker: unsupported flag",
    "focus-review": "Investigate cache lifetime",
    "review-verify": `Makefile:1 — flag claim refuted; no supported caller.\n## Focus areas\n### Makefile:2 — retired build retained\nObserved after clear and relaunch.\n\n${visual}`,
    "review-synthesis": `Address the verified cache regression before landing.\n\n${visual}`,
  };
  const freshTurns: string[] = [];
  f.deps.askPi = async (_, mode, _purpose, freshConversation) => {
    if (freshConversation) freshTurns.push(mode);
    return answers[mode];
  };
  const api = createAnalysisApi(f.deps);
  const start = (kind: string) => api.start({ prKey: "pr", headSha: "head", kind });
  const [{run: main}, {run: focus}] = await Promise.all([start("main-review"), start("focus-review")]);
  await settled(main);
  assert.equal(focus.status, "complete");
  assert.equal(main.result?.record.answer, answers["review-synthesis"]);
  assert.deepEqual(main.companion, focus.result);
  assert.deepEqual(focus.companion, main.result);
  assert.equal(main.result?.record.provenance?.reviewPairId, focus.result?.record.provenance?.reviewPairId);
  assert.equal(focus.result?.kind, "focus-review");
  if (focus.result?.kind === "focus-review") assert.deepEqual(focus.result.areas.map(a => a.title), ["retired build retained"]);
  assert.ok(!JSON.stringify(f.saved).includes("flag"));
  assert.deepEqual(f.prompts.map(p => p.mode), ["main-review", "focus-review", "review-verify", "review-synthesis"]);
  assert.deepEqual(freshTurns.sort(), ["focus-review", "main-review"]);
  assert.equal(f.prompts[2].maintainerDraft, answers["main-review"]);
  assert.equal(f.prompts[2].investigation, answers["focus-review"]);
  assert.equal(f.prompts[3].investigation, answers["review-verify"]);
});

test("an unavailable decisive check persists as inconclusive, not clean or a defect", async () => {
  const answer = "Investigation inconclusive: no device to test accumulation order.";
  const f = fixture(answer);
  const { run } = await createAnalysisApi(f.deps).start({ prKey: "pr", headSha: "head", kind: "main-review" });
  await settled(run);
  assert.equal(run.status, "complete");
  assert.equal(run.companion?.record.answer, answer);
});

test("a main-review request exposes malformed verifier diagnostics without publishing findings", async () => {
  for (const malformed of ["Makefile:1 — private hypothesis", "## Focus areas\n## Focus areas\nNo focus areas found."]) {
    const f = fixture();
    const ask = f.deps.askPi;
    f.deps.askPi = async (...args) => args[1] === "review-verify" ? malformed : ask(...args);
    const { run } = await createAnalysisApi(f.deps).start({ prKey: "pr", headSha: "head", kind: "main-review" });
    await settled(run);
    assert.equal(run.status, "invalid");
    assert.equal(run.rawAnswer, malformed);
    assert.equal(f.saved.length, 0);
  }
});

test("a failed synthesis cannot publish a new focus artifact by itself", async () => {
  const f = fixture();
  const ask = f.deps.askPi;
  f.deps.askPi = async (...args) => {
    if (args[1] === "review-synthesis") throw new Error("model unavailable");
    return ask(...args);
  };
  const { run } = await createAnalysisApi(f.deps).start({ prKey: "pr", headSha: "head", kind: "focus-review" });
  await settled(run);
  assert.equal(run.status, "failed");
  assert.equal(f.saved.length, 0);
});

test("a finding without a visual of its own gets one diagram repair, then publishes as written", async () => {
  const answer = `### Makefile:2 — Build stops\nThe command fails.\n\n${visual}\n### Makefile:3 — Output is missing\nThe missing output breaks the caller.\n### Evidence\n${visual}`;
  const f = fixture(answer);
  const ask = f.deps.askPi;
  let verify = 0;
  f.deps.askPi = (...args) => (args[2] === "review-verify" && verify++, ask(...args));
  const { run } = await createAnalysisApi(f.deps).start({ prKey: "pr", headSha: "head", kind: "focus-review" });
  await settled(run);
  assert.equal(run.status, "complete", run.error);
  assert.equal(verify, 2, "one repair turn, whose answer is not a lone diagram");
  assert.deepEqual(run.result?.kind === "focus-review" && run.result.areas.map((area) => area.title), ["Build stops", "Output is missing"]);
  assert.equal(run.result?.record.answer, answer);
});

test("a repaired focus visual reaches synthesis and the saved finding without changing Evidence", async () => {
  const head = "## Focus areas\n### Makefile:2 — Build stops\nThe build exits early.";
  const evidence = "\n\n### Evidence\nCompared both revisions.";
  const corrected = head + "\n\n" + visual + evidence;
  const f = fixture();
  const ask = f.deps.askPi;
  f.deps.askPi = (...args) => args[2] === "review-verify"
    ? Promise.resolve(args[1] === "review-verify" ? head + evidence : visual) : ask(...args);
  const { run } = await createAnalysisApi(f.deps).start({ prKey: "pr", headSha: "head", kind: "focus-review" });
  await settled(run);
  assert.equal(run.status, "complete");
  assert.ok(run.result?.record.answer.endsWith(visual + evidence));
  assert.equal(f.prompts.at(-1)?.investigation, corrected);
});

test("the diagram-only retry replaces a multiline schematic without rewriting either finding or its evidence", async () => {
  const prefix = "## Focus areas\n### Makefile:2 — Missing rows\nA worker exits early.  \n\n```diff excerpt\n- old bound\n+ new bound\n```\n\n";
  const suffix = `\n\nCheck the last assigned row.\n\n### Evidence\nOriginal trace.\n### Makefile:3 — Missing output\nSecond finding.\n\n${assignment}`;
  const invalid = graph([{ from: "worker", to: "rows" }, { from: "worker", to: "missing" }]);
  const f = fixture();
  const ask = f.deps.askPi;
  f.deps.askPi = (...args) => args[2] === "review-verify"
    ? Promise.resolve(args[1] === "review-verify" ? prefix + invalid + suffix : assignment) : ask(...args);
  const { run } = await createAnalysisApi(f.deps).start({ prKey: "pr", headSha: "head", kind: "focus-review" });
  await settled(run);
  assert.equal(run.status, "complete", run.error);
  assert.equal(f.prompts.at(-1)?.investigation, prefix + assignment + suffix);
  assert.equal(run.result?.record.answer, (prefix + assignment + suffix).slice("## Focus areas\n".length));
});

test("a row sketch can explain the finding in place, before the discriminating check", async () => {
  const sketch = ["```text", "rows      0 … 63 | 64 … 71", "output    [valid]| [guard]", "unexpected write   ^^^^^^^", "```"].join("\n");
  const body = `There is no row left to write.\n\n${sketch}\n\nCheck that the guard stays unchanged.`;
  const f = fixture(`### Makefile:2 — Empty work writes into the guard\n${body}`);
  const { run } = await createAnalysisApi(f.deps).start({ prKey: "pr", headSha: "head", kind: "focus-review" });
  await settled(run);
  assert.equal(run.status, "complete", run.error);
  assert.equal(run.result?.record.answer.includes(body), true);
});

test("a finding's caller-tagged repro is kept beside its illustration without a repair turn", async () => {
  const sketch = ["```text", "rows      0 … 63 | 64 … 71", "output    [valid]| [guard]", "```"].join("\n");
  const repro = ["```python", "out = run(rows=64)  # expected: guard unchanged", "```", "Predicted from source; not run."].join("\n");
  const body = `There is no row left to write.\n\n${sketch}\n\n### Repro\n${repro}\n\n### Evidence\nMakefile:2 writes row 64.`;
  const f = fixture(`### Makefile:2 — Empty work writes into the guard\n${body}`);
  const ask = f.deps.askPi;
  let verify = 0;
  f.deps.askPi = (...args) => (args[2] === "review-verify" && verify++, ask(...args));
  const { run } = await createAnalysisApi(f.deps).start({ prKey: "pr", headSha: "head", kind: "focus-review" });
  await settled(run);
  assert.equal(run.status, "complete", run.error);
  assert.equal(verify, 1);
  assert.equal(run.result?.record.answer.includes(body), true);
});

test("a verdict's caller-tagged trigger snippet is not a second figure", async () => {
  const answer = `Hold it.\n\n${["```text", "alone   -> bits differ", "```"].join("\n")}\n\nThe trigger:\n\n${["```python", "gemm(a, b)  # raises", "```"].join("\n")}`;
  const f = fixture();
  const ask = f.deps.askPi;
  let synthesis = 0;
  f.deps.askPi = (...args) => args[2] === "review-synthesis" ? (synthesis++, Promise.resolve(answer)) : ask(...args);
  const { run } = await createAnalysisApi(f.deps).start({ prKey: "pr", headSha: "head", kind: "main-review" });
  await settled(run);
  assert.equal(run.status, "complete", run.error);
  assert.equal(synthesis, 1);
  assert.equal(run.result?.record.answer, answer);
});

test("an untagged fenced sketch counts as the verdict's text figure, without a repair turn", async () => {
  const verdictWithSketch = "Land it.\n\n" + ["```", "alone     piece chain   -> bits differ", "packed    uncut         -> bits equal", "```"].join("\n");
  const f = fixture();
  const ask = f.deps.askPi;
  let synthesis = 0;
  f.deps.askPi = (...args) => args[2] === "review-synthesis" ? (synthesis++, Promise.resolve(verdictWithSketch)) : ask(...args);
  const { run } = await createAnalysisApi(f.deps).start({ prKey: "pr", headSha: "head", kind: "main-review" });
  await settled(run);
  assert.equal(run.status, "complete", run.error);
  assert.equal(synthesis, 1);
  assert.equal(run.result?.record.answer, verdictWithSketch);
});

test("an untagged excerpt beside a tagged sketch is not a second figure", async () => {
  for (const excerpt of ["```\npython test.py\n```", "    python test.py"]) {
    const answer = `Land it.\n\n${["```text", "alone   -> bits differ", "```"].join("\n")}\n\nRun:\n\n${excerpt}`;
    const f = fixture();
    const ask = f.deps.askPi;
    f.deps.askPi = (...args) => args[2] === "review-synthesis" ? Promise.resolve(answer) : ask(...args);
    const { run } = await createAnalysisApi(f.deps).start({ prKey: "pr", headSha: "head", kind: "main-review" });
    await settled(run);
    assert.equal(run.status, "complete", run.error);
    assert.equal(run.result?.record.answer, answer);
  }
});

test("a repair may answer with an untagged fenced sketch", async () => {
  const sketch = ["```", "alone     piece chain   -> bits differ", "```"].join("\n");
  const f = fixture();
  const ask = f.deps.askPi;
  f.deps.askPi = (...args) => args[2] === "review-synthesis" ? Promise.resolve(args[1] === "review-synthesis" ? "Land it." : sketch) : ask(...args);
  const { run } = await createAnalysisApi(f.deps).start({ prKey: "pr", headSha: "head", kind: "main-review" });
  await settled(run);
  assert.equal(run.status, "complete", run.error);
  assert.equal(run.result?.record.answer, `Land it.\n\n${sketch}`);
});

test("a verdict with valid figures needs no repair; a malformed or missing figure never blocks publishing it", async () => {
  for (const figure of [assignment, assignment + "\n\n" + visual, graph([]), graph([{ from: "worker", to: "missing" }]), assignment.slice(0, -3), ""]) {
    const f = fixture();
    const ask = f.deps.askPi;
    const answer = ("The worker owns the tile.\n\n" + figure).trim();
    let synthesis = 0;
    f.deps.askPi = (...args) => args[2] === "review-synthesis" ? (synthesis++, Promise.resolve(answer)) : ask(...args);
    const { run } = await createAnalysisApi(f.deps).start({ prKey: "pr", headSha: "head", kind: "main-review" });
    await settled(run);
    assert.equal(run.status, "complete", run.error);
    // An unclosed figure fence is closed rather than repaired.
    const unclosed = figure === assignment.slice(0, -3);
    assert.equal(run.result?.record.answer, unclosed ? answer + "\n```" : answer);
    assert.equal(synthesis, [assignment, assignment + "\n\n" + visual].includes(figure) || unclosed ? 1 : 2, figure);
  }
});

test("repair only a malformed verdict visual in the existing maintainer session", async () => {
  const f = fixture();
  const ask = f.deps.askPi;
  let attempts = 0;
  f.deps.askPi = async (...args) => {
    if (args[2] !== "review-synthesis") return ask(...args);
    attempts++;
    if (attempts === 1) return "Verified verdict.\n\n```review-visual\nOnly one lane\n```";
    assert.ok(!args[3], "a formatting correction must not reset the conversation");
    return visual;
  };
  const { run } = await createAnalysisApi(f.deps).start({ prKey: "pr", headSha: "head", kind: "main-review" });
  await settled(run);
  assert.equal(attempts, 2);
  assert.equal(run.result?.record.answer, verdict);
  assert.equal(f.prompts.length, 4, "discovery and verification aren't rerun");
});

for (const suffix of ["", "\n    ```"]) test(`evidence swallowed by ${suffix ? "an indented closer" : "an unterminated fence"} is restored and only the empty figure is repaired`, async () => {
  const original = "## Focus areas\n### Makefile:2 — Build stops\nThe target fails.\n\n```review-visual\n### Evidence\nOriginal trace" + suffix;
  const f = fixture();
  const ask = f.deps.askPi;
  f.deps.askPi = (...args) => args[2] === "review-verify" ? Promise.resolve(args[1] === "review-verify" ? original : visual) : ask(...args);
  const { run } = await createAnalysisApi(f.deps).start({ prKey: "pr", headSha: "head", kind: "focus-review" });
  await settled(run);
  assert.equal(run.status, "complete", run.error);
  assert.equal(run.result?.record.answer, `### Makefile:2 — Build stops\nThe target fails.\n\n${visual}\n### Evidence\nOriginal trace${suffix}`);
});

test("an unclosed figure fence cannot swallow the next finding", async () => {
  const f = fixture("### Makefile:2 — Build stops\nThe target fails.\n\n```text\nrow 0 | row 1\n### Makefile:3 — Output is missing\nThe caller breaks.\n\n```text\nout: none\n```");
  const { run } = await createAnalysisApi(f.deps).start({ prKey: "pr", headSha: "head", kind: "focus-review" });
  await settled(run);
  assert.equal(run.status, "complete", run.error);
  assert.deepEqual(run.result?.kind === "focus-review" && run.result.areas.map((area) => area.title), ["Build stops", "Output is missing"]);
});

test("one repair turn fills what it can when several findings lack a visual", async () => {
  const answer = "### Makefile:2 — Build stops\nThe target fails.\n### Makefile:3 — Output is missing\nThe caller breaks.";
  const f = fixture(answer);
  const ask = f.deps.askPi;
  let verify = 0;
  f.deps.askPi = (...args) => args[2] === "review-verify" && args[1] !== "review-verify" ? (verify++, Promise.resolve(visual)) : ask(...args);
  const { run } = await createAnalysisApi(f.deps).start({ prKey: "pr", headSha: "head", kind: "focus-review" });
  await settled(run);
  assert.equal(run.status, "complete", run.error);
  assert.equal(verify, 1);
  assert.equal(run.result?.record.answer, `### Makefile:2 — Build stops\nThe target fails.\n\n${visual}\n### Makefile:3 — Output is missing\nThe caller breaks.`);
});

test("a saved verdict without a figure still loads", async () => {
  const f = fixture();
  const provenance = { reviewPairId: "pair", version: REVIEW_PAIR_VERSION, model: "m", thinkingLevel: "medium", runId: "r" };
  f.deps.listAiReviews = async () => [{ id: "review", prKey: "pr", headSha: "head", answer: "Ready to land.", createdAt: "now", updatedAt: "now", provenance }];
  f.deps.listFocusScans = async () => [{ id: "scan", prKey: "pr", headSha: "head", answer: "No focus areas found.", areaStates: {}, createdAt: "now", updatedAt: "now", provenance }];
  const { run } = await createAnalysisApi(f.deps).start({ prKey: "pr", headSha: "head", kind: "main-review" });
  await settled(run);
  assert.equal(run.status, "complete", run.error);
  assert.equal(run.result?.record.answer, "Ready to land.");
  assert.equal(f.saved.length, 0, "reused, not regenerated");
});

test("a broken schematic cannot swallow reviewer prose during repair", async () => {
  const original = "The verdict.\n\n```schematic\n{\"nodes\": []}\n\nOnly land after checking the retry.\n```";
  const f = fixture();
  const ask = f.deps.askPi;
  f.deps.askPi = (...args) => args[2] === "review-synthesis" ? Promise.resolve(args[1] === "review-synthesis" ? original : assignment) : ask(...args);
  const { run } = await createAnalysisApi(f.deps).start({ prKey: "pr", headSha: "head", kind: "main-review" });
  await settled(run);
  assert.equal(run.status, "complete", run.error);
  assert.equal(run.result?.record.answer, original, "the prose stays; the repair is refused");
});

test("a verdict whose path step contains an arrow, beside a blocker's own sketch, publishes without a repair turn", async () => {
  // Shape of a real verdict (pytorch#200433) that used to be thrown away as "invalid".
  const answer = [
    "**Do not land yet.** The fallback path upcasts before forcing a contiguous last dim.",
    "```review-visual\nDecoding: FP8 K/V → contiguous_last_dim → micro_gemm FP8→FP32 loads → output\nFallback: FP8 K/V → to_dtype → contiguous_last_dim skipped → general template\n```",
    "**Blocking defect:** column-major V is read along the wrong stride.",
    "```python\nout = torch.compile(flex_attention)(q, k, v)  # predicted: silently diverges\n```",
    "```text\noffset: 0 1 ... 128\nstored: (0,0) (1,0) ... (0,1)\n```",
  ].join("\n\n");
  const f = fixture();
  const ask = f.deps.askPi;
  let synthesis = 0;
  f.deps.askPi = (...args) => args[2] === "review-synthesis" ? (synthesis++, Promise.resolve(answer)) : ask(...args);
  const { run } = await createAnalysisApi(f.deps).start({ prKey: "pr", headSha: "head", kind: "main-review" });
  await settled(run);
  assert.equal(run.status, "complete", run.error);
  assert.equal(synthesis, 1);
  assert.equal(run.result?.record.answer, answer);
});

test("a clean verdict without a visual is published after one repair attempt", async () => {
  const f = fixture();
  const ask = f.deps.askPi;
  f.deps.askPi = (...args) => args[2] === "review-synthesis" ? Promise.resolve("Ready to land. No regression.") : ask(...args);
  const { run } = await createAnalysisApi(f.deps).start({ prKey: "pr", headSha: "head", kind: "main-review" });
  await settled(run);
  assert.equal(run.status, "complete", run.error);
  assert.equal(run.result?.record.answer, "Ready to land. No regression.");
});

for (const repair of ["## Focus areas\nNo focus areas found.", new Error("repair unavailable")]) {
  test(`a failed diagram repair publishes the original finding: ${repair instanceof Error ? "error" : "dropped finding"}`, async () => {
    const original = "## Focus areas\n### Makefile:2 — build stops\nBuild exits early.\n### Evidence\nConfirmed on base and HEAD.";
    const f = fixture();
    const ask = f.deps.askPi;
    f.deps.askPi = async (...args) => {
      if (args[2] !== "review-verify") return ask(...args);
      if (args[1] === "review-verify") return original;
      if (repair instanceof Error) throw repair;
      return repair;
    };
    const { run } = await createAnalysisApi(f.deps).start({ prKey: "pr", headSha: "head", kind: "main-review" });
    await settled(run);
    assert.equal(run.status, "complete", run.error);
    assert.equal(run.companion?.record.answer, original.slice("## Focus areas\n".length));
  });
}


/** A distill-enabled fixture whose editor returns `rewrite` (or fails) for the review-distill turn. */
function distillFixture(finding: string, rewrite: string | Error) {
  const f = fixture(finding);
  f.deps.distillReviews = () => true;
  const ask = f.deps.askPi;
  const records: Record<string, unknown>[] = [];
  f.deps.record = (name, data) => { if (name === "analysis:distill") records.push(data); };
  f.deps.modelForRun = async (_pr, purpose) => ({ model: purpose === "review-distill" ? "google/gemini-4-neon" : "anthropic/opus", thinkingLevel: "high" });
  f.deps.askPi = async (...args) => {
    if (args[2] !== "review-distill") return ask(...args);
    if (rewrite instanceof Error) throw rewrite;
    return rewrite;
  };
  return { ...f, records };
}

const reviewedFinding = `### Makefile:2-3 — guard row is overwritten when the split is empty
The kernel's epilogue, which runs after the main loop in the case where a split has no rows assigned, nonetheless proceeds to write.

${visual}

### Repro
\`\`\`python
out = run(rows=64)  # expected: guard unchanged
\`\`\`
Not run.

### Evidence
Makefile:2 writes row 64.`;

test("the editor pass rewrites prose only; locations, Repro and Evidence stay as reviewed", async () => {
  const rewrite = `## Verdict\nDon't land yet: empty splits corrupt the guard row.\n\n${visual}\n## Finding 1\nTitle: Empty split overwrites the guard row\nAn empty split still writes one row.\n\n${visual}`;
  const f = distillFixture(reviewedFinding, rewrite);
  const { run } = await createAnalysisApi(f.deps).start({ prKey: "pr", headSha: "head", kind: "main-review" });
  await settled(run);
  assert.equal(run.status, "complete", run.error);
  assert.equal(run.result?.record.answer, `Don't land yet: empty splits corrupt the guard row.\n\n${visual}`);
  const scan = run.companion;
  assert.equal(scan?.kind, "focus-review");
  if (scan?.kind !== "focus-review") return;
  assert.deepEqual(scan.areas.map(area => [area.path, area.startLine, area.endLine, area.title]), [["Makefile", 2, 3, "Empty split overwrites the guard row"]]);
  assert.ok(scan.record.answer.includes("An empty split still writes one row."));
  assert.ok(scan.record.answer.endsWith(reviewedFinding.slice(reviewedFinding.indexOf("### Repro"))), "Repro and Evidence are verbatim");
  assert.ok(!scan.record.answer.includes("nonetheless"));
  assert.equal(run.result?.record.provenance?.distilledBy, "google/gemini-4-neon");
  assert.equal(scan.record.provenance?.model, "anthropic/opus", "the reviewer stays the finding's author");
  const editorPayload = f.prompts.find(p => p.mode === "review-distill");
  assert.equal(editorPayload?.verdict, verdict);
  assert.deepEqual(f.prompts.map(p => p.mode).slice(-1), ["review-distill"]);
});

for (const [name, rewrite] of [
  ["a malformed rewrite", "Here is a clearer version: ..."],
  ["a missing finding", `## Verdict\nShorter verdict.\n\n${visual}`],
  ["an editor error", new Error("model unavailable")],
] as const) {
  test(`${name} publishes the review as reviewed`, async () => {
    const f = distillFixture(reviewedFinding, rewrite);
    const { run } = await createAnalysisApi(f.deps).start({ prKey: "pr", headSha: "head", kind: "main-review" });
    await settled(run);
    assert.equal(run.status, "complete", run.error);
    assert.equal(run.result?.record.answer, verdict);
    assert.equal(run.companion?.record.answer, reviewedFinding);
    assert.equal(run.result?.record.provenance?.distilledBy, undefined);
    assert.match(String(f.records[0]?.outcome), /^published as reviewed/);
  });
}

test("a rewrite that drops the reviewer's figure keeps that part as reviewed", async () => {
  const rewrite = `## Verdict\nShorter verdict, figure dropped.\n## Finding 1\nTitle: Empty split overwrites the guard row\nAn empty split still writes one row.`;
  const f = distillFixture(reviewedFinding, rewrite);
  const { run } = await createAnalysisApi(f.deps).start({ prKey: "pr", headSha: "head", kind: "main-review" });
  await settled(run);
  assert.equal(run.status, "complete", run.error);
  assert.equal(run.result?.record.answer, verdict);
  assert.equal(run.companion?.record.answer, reviewedFinding);
});

test("a clean scan distills only the verdict, and a heading inside a fence is not a section", async () => {
  const rewrite = `## Verdict\nReady to land.\n\n\`\`\`text\n## Finding 1\nbase → HEAD\n\`\`\``;
  const f = distillFixture("No focus areas found.", rewrite);
  const { run } = await createAnalysisApi(f.deps).start({ prKey: "pr", headSha: "head", kind: "main-review" });
  await settled(run);
  assert.equal(run.status, "complete", run.error);
  assert.equal(run.result?.record.answer, rewrite.slice("## Verdict\n".length));
  assert.equal(run.companion?.record.answer, "No focus areas found.");
  assert.deepEqual(f.prompts.find(p => p.mode === "review-distill")?.findings, []);
});

test("without a distillModel the review is published exactly as reviewed", async () => {
  const f = fixture(reviewedFinding);
  const { run } = await createAnalysisApi(f.deps).start({ prKey: "pr", headSha: "head", kind: "main-review" });
  await settled(run);
  assert.equal(run.status, "complete", run.error);
  assert.ok(!f.prompts.some(p => p.mode === "review-distill"));
  assert.equal(run.companion?.record.answer, reviewedFinding);
});

const secondFinding = `### Makefile:3 — output goes missing
**Non-blocking.** The caller never sees the result.

${visual}

### Evidence
Makefile:3 drops the write.`;

test("two findings: one rewritten, one kept as reviewed when it loses its figure or Non-blocking marker", async () => {
  for (const second of ["Title: Output vanishes\nThe result is dropped.", `Title: Output vanishes\nThe result is dropped.\n\n${visual}`]) {
    const rewrite = `\`\`\`markdown\n## Verdict\nShort verdict.\n\n${visual}\n## Finding 1\n**Title:** Empty split overwrites the guard row\nAn empty split still writes one row.\n\n${visual}\n## Finding 2\n${second}\n\`\`\``;
    const f = distillFixture(`${reviewedFinding}\n\n${secondFinding}`, rewrite);
    const { run } = await createAnalysisApi(f.deps).start({ prKey: "pr", headSha: "head", kind: "main-review" });
    await settled(run);
    assert.equal(run.status, "complete", run.error);
    const scan = run.companion;
    if (scan?.kind !== "focus-review") return assert.fail("expected a focus result");
    assert.deepEqual(scan.areas.map(area => area.title), ["Empty split overwrites the guard row", "output goes missing"]);
    assert.ok(scan.record.answer.endsWith(secondFinding), "the second finding is kept byte-for-byte");
    assert.equal(run.result?.record.provenance?.distilledBy, "google/gemini-4-neon");
    assert.match(String(f.records[0]?.outcome), /1\/2 findings; kept as reviewed: Makefile:3: dropped its (figure|Non-blocking marker)/);
  }
});

test("a rewrite that smuggles in a heading or a Repro is rejected, keeping the review as reviewed", async () => {
  for (const injected of ["### Repro\n\`\`\`python\nrun()\n\`\`\`", "### Makefile:1 — a new finding\nInvented."]) {
    const rewrite = `## Verdict\nShort verdict.\n\n${visual}\n## Finding 1\nTitle: Empty split overwrites the guard row\nAn empty split still writes one row.\n\n${visual}\n\n${injected}`;
    const f = distillFixture(reviewedFinding, rewrite);
    const { run } = await createAnalysisApi(f.deps).start({ prKey: "pr", headSha: "head", kind: "main-review" });
    await settled(run);
    assert.equal(run.status, "complete", run.error);
    assert.equal(run.companion?.record.answer, reviewedFinding);
    assert.equal(run.result?.record.answer, verdict);
  }
});

test("a workspace change during the editor pass cancels the review instead of publishing it", async () => {
  for (const outcome of ["answer", "error"] as const) {
    const f = distillFixture(reviewedFinding, "unused");
    const ask = f.deps.askPi;
    f.deps.askPi = async (...args) => {
      if (args[2] !== "review-distill") return ask(...args);
      f.setContext({ ...context, headSha: "newer" });
      if (outcome === "error") throw new Error("session disposed");
      return "## Verdict\nShort.";
    };
    const { run } = await createAnalysisApi(f.deps).start({ prKey: "pr", headSha: "head", kind: "main-review" });
    await settled(run);
    assert.notEqual(run.status, "complete", outcome);
    assert.equal(f.saved.length, 0, outcome);
  }
});


/** Real timers drive the discovery deadline; poll until the run settles. */
async function settledWithin(run: AnalysisRun, ms = 2_000): Promise<AnalysisRun> {
  const end = Date.now() + ms;
  while (run.status === "running" && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.notEqual(run.status, "running");
  return run;
}

function fanoutFixture(fanout: { general: number; focus: number; deadlineMs?: number }) {
  const f = fixture();
  const purposes: string[] = [];
  const aborted: string[] = [];
  const records: Record<string, unknown>[] = [];
  const hangs = new Map<string, (error: Error) => void>();
  const late = new Map<string, (answer: string) => void>();
  f.deps.reviewFanout = () => fanout;
  f.deps.modelForRun = async (_pr, purpose) => ({ model: `model-of-${purpose}`, thinkingLevel: "high" });
  f.deps.record = (name, data) => { if (name === "analysis:discovery") records.push(data); };
  f.deps.abortPi = async (_pr, purpose) => { aborted.push(purpose); if (behave.get(purpose) === "hang") hangs.get(purpose)?.(new Error("Pi prompt aborted.")); };
  f.deps.plannedModel = (purpose) => `planned-${purpose}`;
  f.deps.sessionIdFor = async (_pr, purpose) => `5e55${purpose.length.toString(16).padStart(4, "0")}`;
  f.deps.discoveryAbortGraceMs = 20;
  const freshTurns: string[] = [];
  const laterStages: string[] = [];
  const behave = new Map<string, "hang" | "ignore-abort" | "fail">();
  const ask = f.deps.askPi;
  f.deps.askPi = (pr, prompt, purpose, fresh) => {
    if (fresh) freshTurns.push(prompt);
    if (purpose.startsWith("main-review") || purpose.startsWith("focus-review")) {
      if (prompt === "main-review" || prompt === "focus-review") purposes.push(purpose);
      if (behave.get(purpose) === "hang" || behave.get(purpose) === "ignore-abort") return new Promise((resolve, reject) => { hangs.set(purpose, reject); late.set(purpose, resolve); });
      if (behave.get(purpose) === "fail") return Promise.reject(new Error(`${purpose} crashed`));
      if (prompt === "main-review" || prompt === "focus-review") return Promise.resolve(`report from ${purpose}`);
    }
    // Later stages can run in an extra pass's session; the base fixture answers by stage.
    if (purpose.startsWith("focus-review") || purpose.startsWith("main-review")) laterStages.push(`${prompt}@${purpose}`);
    return ask(pr, prompt, purpose.includes("-pass-") ? prompt : purpose, fresh);
  };
  return { ...f, purposes, aborted, records, behave, freshTurns, laterStages, late };
}

test("fan-out runs every pass in its own session and hands verification all labeled reports", async () => {
  const f = fanoutFixture({ general: 3, focus: 3 });
  const { run } = await createAnalysisApi(f.deps).start({ prKey: "pr", headSha: "head", kind: "main-review" });
  await settledWithin(run);
  assert.equal(run.status, "complete", run.error);
  assert.deepEqual(f.purposes.sort(), ["focus-review", "focus-review-pass-2", "focus-review-pass-3", "main-review", "main-review-pass-2", "main-review-pass-3"]);
  const verify = f.prompts.find(p => p.mode === "review-verify")!;
  assert.deepEqual([verify.generalPasses, verify.focusPasses], [3, 3]);
  for (const index of [1, 2, 3]) assert.match(String(verify.investigation), new RegExp(`\\[Focus pass ${index} of 3 · model-of-focus-review${index === 1 ? "" : `-pass-${index}`}\\]\\nreport from focus-review`));
  assert.match(String(f.prompts.find(p => p.mode === "review-synthesis")?.maintainerDraft), /\[General pass 3 of 3 · model-of-main-review-pass-3\]/);
});

test("fan-out passes start on different files, largest first, and each side covers the whole diff", async () => {
  const f = fanoutFixture({ general: 2, focus: 3 });
  const file = (filename: string, changes: number) => ({ ...context.files[0], filename, changes });
  const wide = { headSha: "head", files: [file("small.py", 1), file("big.py", 90), file("mid.py", 40), file("tiny.py", 0)] };
  f.setContext(wide);
  const { run } = await createAnalysisApi(f.deps).start({ prKey: "pr", headSha: "head", kind: "main-review" });
  await settledWithin(run);
  const starts = (mode: string) => f.prompts.filter(p => p.mode === mode).map(p => [p.pass, p.passCount, p.startFiles]);
  assert.deepEqual(starts("main-review"), [[1, 2, ["big.py", "small.py"]], [2, 2, ["mid.py", "tiny.py"]]]);
  assert.deepEqual(starts("focus-review"), [[1, 3, ["big.py", "tiny.py"]], [2, 3, ["mid.py"]], [3, 3, ["small.py"]]]);

  // A few files per pass, never a partition of a large PR; deleted and patchless files are not entry points.
  const many = fanoutFixture({ general: 2, focus: 2 });
  many.setContext({ headSha: "head", files: [...Array.from({ length: 20 }, (_, index) => file(`f${index}.py`, 100 - index)), { ...file("gone.py", 500), status: "removed" }, { ...file("lock.json", 400), patch: undefined }] });
  const large = await createAnalysisApi(many.deps).start({ prKey: "pr", headSha: "head", kind: "main-review" });
  await settledWithin(large.run);
  assert.deepEqual(many.prompts.filter(p => p.mode === "focus-review").map(p => p.startFiles), [["f0.py", "f2.py", "f4.py"], ["f1.py", "f3.py", "f5.py"]]);
  const sparse = fanoutFixture({ general: 1, focus: 3 });
  sparse.setContext({ headSha: "head", files: [file("a.py", 2), file("b.py", 1)] });
  const few = await createAnalysisApi(sparse.deps).start({ prKey: "pr", headSha: "head", kind: "main-review" });
  await settledWithin(few.run);
  assert.deepEqual(sparse.prompts.filter(p => p.mode === "focus-review").map(p => p.startFiles), [["a.py"], ["b.py"], undefined], "a pass left without files gets no hint");
  const single = fanoutFixture({ general: 1, focus: 1 });
  const solo = await createAnalysisApi(single.deps).start({ prKey: "pr", headSha: "head", kind: "main-review" });
  await settledWithin(solo.run);
  assert.ok(single.prompts.every(p => p.startFiles === undefined), "a single pass gets no hint");
});

test("at the deadline unfinished passes are aborted and the review continues without them", async () => {
  const f = fanoutFixture({ general: 2, focus: 3, deadlineMs: 20 });
  f.behave.set("focus-review-pass-3", "hang");
  f.behave.set("main-review-pass-2", "fail");
  const { run } = await createAnalysisApi(f.deps).start({ prKey: "pr", headSha: "head", kind: "main-review" });
  await settledWithin(run);
  assert.equal(run.status, "complete", run.error);
  assert.deepEqual(f.aborted, ["focus-review-pass-3"]);
  const verify = f.prompts.find(p => p.mode === "review-verify")!;
  assert.match(String(verify.investigation), /\[Focus pass 3 of 3: timed out; no report\]/);
  assert.match(String(verify.maintainerDraft), /\[General pass 2 of 2: failed; no report\]/, "a crash is not a timeout");
  const passes = (f.records[0].passes as Array<Record<string, unknown>>).map(p => `${p.side}${p.pass}:${p.outcome}:${p.model}`).sort();
  assert.deepEqual(passes, ["Focus1:complete:model-of-focus-review", "Focus2:complete:model-of-focus-review-pass-2", "Focus3:timed out:planned-focus-review-pass-3", "General1:complete:model-of-main-review", "General2:failed:planned-main-review-pass-2"]);
  assert.deepEqual(f.laterStages, [], "with pass 1 finished, later stages stay in its sessions");
  // The pipeline a viewer follows, live and as saved with the review.
  const live = run.progress!;
  assert.deepEqual(live.passes.map(p => `${p.side}${p.index}:${p.status}`), ["General1:complete", "General2:failed", "Focus1:complete", "Focus2:complete", "Focus3:timed out"]);
  assert.match(String(live.passes[1].error), /main-review-pass-2 crashed/);
  // Only a finished pass names a session to open in Pi; a failed or timed-out one has no report to show.
  assert.deepEqual(live.passes.map(p => p.terminal ?? null), ["pass-main-review--5e55000b", null, "pass-focus-review--5e55000c", "pass-focus-review-pass-2--5e550013", null]);
  assert.deepEqual(live.stages.map(s => s.stage), ["discovery", "verification", "synthesis"], "no distill stage when distill is off");
  assert.ok(live.stages.every(s => s.startedAt && s.finishedAt && s.startedAt <= s.finishedAt) && live.deadlineAt);
  const saved = f.saved[0].review.provenance?.progress;
  assert.deepEqual(saved?.passes.map(p => [p.side, p.index, p.status, p.model]), live.passes.map(p => [p.side, p.index, p.status, p.model]));
  assert.ok(saved?.passes.every(p => p.purpose === undefined && p.activity === undefined) && saved.stages.every(s => s.purpose === undefined), "saved without session purposes");
});

test("status reports every running pass's activity, then the stage's own session", async () => {
  const f = fanoutFixture({ general: 2, focus: 2, deadlineMs: 400 });
  f.behave.set("focus-review", "ignore-abort");
  const asked: string[] = [];
  f.deps.activity = async (_pr, purpose) => { asked.push(purpose); return { purpose, status: "running", label: `using ${purpose}`, elapsedMs: 1, idleMs: 0, answerChars: 0 }; };
  const api = createAnalysisApi(f.deps);
  const { run } = await api.start({ prKey: "pr", headSha: "head", kind: "main-review" });
  for (let i = 0; i < 100 && run.progress?.passes.filter(p => p.status === "complete").length !== 3; i++) await new Promise(resolve => setTimeout(resolve, 2));
  const during = (await api.status({ runId: run.id })).run;
  assert.equal(during.reviewStage, "discovery");
  assert.deepEqual(during.progress?.passes.map(p => [p.index, p.status, p.activity?.label]), [[1, "complete", undefined], [2, "complete", undefined], [1, "running", "using focus-review"], [2, "complete", undefined]]);
  assert.equal(during.activity?.label, "discovery · using focus-review");
  assert.equal(run.progress?.passes[2].activity, undefined, "live activity is never written into the run");
  const verifying = f.deps.askPi;
  let resume!: () => void;
  f.deps.askPi = (pr, prompt, purpose, fresh) => prompt === "review-verify" ? new Promise(resolve => { resume = () => resolve(verifying(pr, prompt, purpose, fresh)); }) : verifying(pr, prompt, purpose, fresh);
  for (let i = 0; i < 200 && run.reviewStage !== "verification"; i++) await new Promise(resolve => setTimeout(resolve, 5));
  asked.length = 0;
  const verification = (await api.status({ runId: run.id })).run;
  assert.equal(verification.activity?.label, "verification · using focus-review-pass-2", "not the stuck pass 1 session");
  assert.deepEqual(asked, ["focus-review-pass-2"]);
  resume();
  await settledWithin(run);
  assert.equal(run.status, "complete", run.error);
});

test("a pass 1 that ignores its abort is left behind, and verification continues the first finished pass", async () => {
  const f = fanoutFixture({ general: 1, focus: 2, deadlineMs: 20 });
  f.behave.set("focus-review", "ignore-abort");
  // The stuck pass answers once discovery is over: too late to count, and its record must say so.
  const verifyTurn = f.deps.askPi;
  f.deps.askPi = (pr, prompt, purpose, fresh) => { if (prompt === "review-verify") f.late.get("focus-review")?.("late report"); return verifyTurn(pr, prompt, purpose, fresh); };
  const { run } = await createAnalysisApi(f.deps).start({ prKey: "pr", headSha: "head", kind: "main-review" });
  await settledWithin(run);
  assert.equal(run.status, "complete", run.error);
  assert.deepEqual(f.aborted, ["focus-review"]);
  const savedPass = f.saved[0].review.provenance?.progress?.passes.find(p => p.side === "Focus" && p.index === 1);
  assert.equal(savedPass?.status, "timed out", "what verification was told, not the late answer");
  assert.ok(savedPass?.finishedAt, "a pass that never settled still ends at discovery's end");
  const verify = f.prompts.find(p => p.mode === "review-verify")!;
  assert.match(String(verify.investigation), /\[Focus pass 1 of 2: timed out; no report\]\n\n\[Focus pass 2 of 2 · model-of-focus-review-pass-2\]/);
  assert.equal(verify.maintainerDraft, "report from main-review", "a single General pass is handed over as written");
  assert.deepEqual(f.laterStages, ["review-verify@focus-review-pass-2"], "verification avoids the stuck session's queue");
  assert.equal(run.companion?.record.provenance?.model, "model-of-focus-review-pass-2", "the verifier is the finding's author");
});

test("a side with no finished pass fails the review without publishing", async () => {
  const f = fanoutFixture({ general: 2, focus: 2, deadlineMs: 20 });
  f.behave.set("focus-review", "hang");
  f.behave.set("focus-review-pass-2", "fail");
  const { run } = await createAnalysisApi(f.deps).start({ prKey: "pr", headSha: "head", kind: "focus-review" });
  await settledWithin(run);
  assert.equal(run.status, "failed");
  assert.equal(f.saved.length, 0);
  assert.ok(!f.prompts.some(p => p.mode === "review-verify"));
  // The failure view shows where it stopped, with nothing left counting up.
  assert.deepEqual(run.progress?.stages.map(s => [s.stage, Boolean(s.finishedAt), s.failed ?? false]), [["discovery", true, true], ["verification", false, false], ["synthesis", false, false]]);
  assert.deepEqual(run.progress?.passes.map(p => `${p.side}${p.index}:${p.status}:${Boolean(p.finishedAt)}`), ["General1:complete:true", "General2:complete:true", "Focus1:timed out:true", "Focus2:failed:true"]);
});

test("the emergency stop cancels both halves of a running review, aborts every pass session, and saves nothing", async () => {
  const f = fanoutFixture({ general: 2, focus: 2, deadlineMs: 60_000 });
  for (const purpose of ["main-review", "main-review-pass-2", "focus-review", "focus-review-pass-2"]) f.behave.set(purpose, "hang");
  const api = createAnalysisApi(f.deps);
  const { run } = await api.start({ prKey: "pr", headSha: "head", kind: "main-review" });
  while (f.purposes.length < 4) await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(await api.stop({ prKey: "pr", headSha: "head", kind: "focus-review" }), { stopped: 2 });
  await settledWithin(run);
  assert.equal(run.status, "cancelled");
  assert.equal(run.error, ANALYSIS_STOPPED);
  assert.deepEqual(f.aborted.sort(), ["focus-review", "focus-review-pass-2", "main-review", "main-review-pass-2"]);
  assert.equal(f.saved.length, 0);
  assert.ok(run.progress?.passes.every(pass => pass.status !== "running"));
  // A second stop is a no-op. The stop sticks for this revision: a PR open (unforced) shows it stopped
  // without asking Pi anything, and only a forced start runs the review again.
  assert.deepEqual(await api.stop({ prKey: "pr", headSha: "head", kind: "main-review" }), { stopped: 0 });
  const asked = f.purposes.length;
  const reopened = await settledWithin((await api.start({ prKey: "pr", headSha: "head", kind: "focus-review" })).run);
  assert.deepEqual([reopened.status, reopened.error], ["cancelled", ANALYSIS_STOPPED]);
  assert.equal(f.purposes.length, asked);
  f.behave.clear();
  const forced = (await api.start({ prKey: "pr", headSha: "head", kind: "main-review", force: true })).run;
  assert.equal((await settledWithin(forced)).status, "complete", forced.error);
  assert.equal(f.saved.length, 1);
  await assert.rejects(api.stop({ prKey: "pr", headSha: "head", kind: "explain" }), /review kind/);
});

test("a stop closes the pipeline at once, even when a pass ignores its abort", async () => {
  const f = fanoutFixture({ general: 2, focus: 1 });
  f.behave.set("main-review-pass-2", "ignore-abort");
  f.behave.set("main-review", "hang");
  f.behave.set("focus-review", "hang");
  const api = createAnalysisApi(f.deps);
  const { run } = await api.start({ prKey: "pr", headSha: "head", kind: "main-review" });
  while (f.purposes.length < 3) await new Promise(resolve => setImmediate(resolve));
  await api.stop({ prKey: "pr", headSha: "head", kind: "main-review" });
  // The pass that ignored its abort is still pending, but the pipeline the browser sees is final.
  const { run: seen } = await api.status({ runId: run.id });
  assert.equal(seen.status, "cancelled");
  assert.ok(seen.progress?.passes.every(pass => pass.status === "failed" && pass.error === ANALYSIS_STOPPED));
  assert.ok(seen.progress?.stages.every(stage => !stage.startedAt || stage.finishedAt));
  f.late.get("main-review-pass-2")?.("late report");
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(f.saved.length, 0);
  // The late answer does not reopen the stopped pipeline.
  assert.ok(run.progress?.passes.every(pass => pass.status === "failed" && pass.error === ANALYSIS_STOPPED));
});

test("after a stop, a PR open still shows the revision's saved review instead of the stop", async () => {
  const f = fanoutFixture({ general: 1, focus: 1 });
  const pair: { review?: AiReviewRecord; scan?: FocusScanRecord } = {};
  const save = f.deps.saveReviewPair;
  f.deps.saveReviewPair = async next => Object.assign(pair, await save(next));
  f.deps.listAiReviews = async () => pair.review ? [pair.review] : [];
  f.deps.listFocusScans = async () => pair.scan ? [pair.scan] : [];
  const api = createAnalysisApi(f.deps);
  const first = (await api.start({ prKey: "pr", headSha: "head", kind: "main-review" })).run;
  assert.equal((await settledWithin(first)).status, "complete", first.error);
  f.behave.set("main-review", "hang");
  const refresh = (await api.start({ prKey: "pr", headSha: "head", kind: "main-review", force: true })).run;
  while (!f.purposes.includes("main-review") || f.purposes.length < 4) await new Promise(resolve => setImmediate(resolve));
  await api.stop({ prKey: "pr", headSha: "head", kind: "main-review" });
  assert.equal((await settledWithin(refresh)).status, "cancelled");
  const reopened = await settledWithin((await api.start({ prKey: "pr", headSha: "head", kind: "main-review" })).run);
  assert.equal(reopened.status, "complete", reopened.error);
  assert.equal(reopened.result?.record.id, "review");
});

test("a stop that arrives while the pair is saving is too late: the saved review completes", async () => {
  const f = fanoutFixture({ general: 1, focus: 1 });
  let api!: ReturnType<typeof createAnalysisApi>;
  const save = f.deps.saveReviewPair;
  let stoppedDuringSave: { stopped: number } | undefined;
  f.deps.saveReviewPair = async pair => {
    stoppedDuringSave = await api.stop({ prKey: "pr", headSha: "head", kind: "main-review" });
    return save(pair);
  };
  api = createAnalysisApi(f.deps);
  const { run } = await api.start({ prKey: "pr", headSha: "head", kind: "main-review" });
  await settledWithin(run);
  assert.deepEqual(stoppedDuringSave, { stopped: 0 });
  assert.equal(run.status, "complete", run.error);
  // Nothing was stopped, so a reopen still reuses the saved review rather than reporting a stop.
  const reopened = (await api.start({ prKey: "pr", headSha: "head", kind: "main-review" })).run;
  assert.notEqual(reopened.error, ANALYSIS_STOPPED);
});

test("the emergency stop leaves other analyses of the PR running", async () => {
  const f = fixture();
  let release!: (answer: string) => void;
  f.deps.askPi = (_pr, _prompt, purpose) => purpose === "explain" ? new Promise(resolve => { release = resolve; }) : new Promise(() => {});
  const aborted: string[] = [];
  f.deps.abortPi = async (_pr, purpose) => { aborted.push(purpose); };
  const api = createAnalysisApi(f.deps);
  const { run: review } = await api.start({ prKey: "pr", headSha: "head", kind: "main-review" });
  const { run: explain } = await api.start({ prKey: "pr", headSha: "head", kind: "explain" });
  while (release == null) await new Promise(resolve => setImmediate(resolve));
  await api.stop({ prKey: "pr", headSha: "head", kind: "main-review" });
  assert.equal(review.status, "cancelled");
  assert.ok(!aborted.includes("explain"));
  assert.equal(explain.status, "running");
});
