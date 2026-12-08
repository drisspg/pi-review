import { expect, test } from "@playwright/test";
import { REVIEW_PAIR_VERSION } from "../../src/analysis-types";
import type { OpenResponse } from "../../web/src/types";

const diagram = "```schematic\n" + JSON.stringify({
  title: "Worker assignments", direction: "down",
  nodes: [
    { id: "w0", label: "Worker 0" }, { id: "w1", label: "Worker 1" },
    { id: "first", label: "Rows [0, 8)" }, { id: "tail", label: "Rows [8, 11)" },
  ],
  edges: [{ from: "w0", to: "first", label: "writes" }, { from: "w1", to: "tail", label: "writes" }],
}) + "\n```";
const body = `The second worker stops at row 11.\n\n\`\`\`diff\n+limit = 11\n\`\`\`\n\n${diagram}\n\n### Evidence\nThe input has eleven rows.`;
const url = "https://github.com/example/tiles/pull/1";
const record = { prKey: "github.com/example/tiles#1", headSha: "head", createdAt: "2025-01-01", updatedAt: "2025-01-01", provenance: { reviewPairId: "pair", runId: "run", version: REVIEW_PAIR_VERSION, model: "fixture", thinkingLevel: "medium" } };
const focusScan = { ...record, id: "focus", answer: `### tiles.py:1 — Check the tail\n${body}`, areaStates: {} };
const paired = "```schematic\n" + JSON.stringify({
  title: "Paired helper: requested rows [64, 128), 16 rows per block", direction: "down",
  nodes: [{ id: "base", label: "Base row assignment" }, { id: "pr", label: "PR: warpdrive row assignment" }, { id: "fwd", label: "Forward state" }, { id: "rev", label: "Reverse state" }],
  edges: [{ from: "base", to: "fwd", label: "4 blocks · rows [0, 64)" }, { from: "base", to: "rev", label: "4 blocks · rows [0, 64)" }, { from: "pr", to: "fwd", label: "all 8 blocks" }, { from: "pr", to: "rev", label: "0 blocks" }],
}) + "\n```";
const aiReview = { ...record, id: "general", answer: `Review the output bounds.\n\n${paired}` };
const review: OpenResponse = {
  pr: { key: record.prKey, headSha: record.headSha, url, title: "Bound worker writes", body: null, state: "OPEN", author: "example", baseSha: "base", filesChanged: 1, existingCommentCount: 0, lastOpenedAt: record.createdAt, lastReviewedHeadSha: null, lastReviewEvent: null, reviewDecision: null },
  files: [{ filename: "tiles.py", status: "added", additions: 1, deletions: 0, changes: 1, patch: "@@ -0,0 +1 @@\n+end = min(begin + 8, rows)" }],
  comments: [], issueComments: [], reviewSummaries: [], fileReviews: [], draftReview: null,
  focusScan, focusScans: [focusScan], aiReview, aiReviews: [aiReview], guideReview: null, overview: null,
};

test.beforeEach(async ({ page }) => {
  await page.route("**/api/pr/stack", route => route.fulfill({ json: { stack: null } }));
  await page.route("**/api/pr/checks", route => route.fulfill({ json: { checks: { total: 0, success: 0, failure: 0, pending: 0, neutral: 0, failures: [] } } }));
});

// A real verdict diagram (attention-gym#1069): two-line labels and a three-way fan-out sharing one edge label.
const fanOut = "```schematic\n" + JSON.stringify({ "nodes": [ {"id": "base", "label": "TableKernel (WarpSpecialized)\n1 raw role, PDL, no cluster, checked="}, {"id": "plan", "label": "SplitPlan (128t)\nsmem: cut"}, {"id": "scan", "label": "SplitScan (128t)\nchannel / scalar scan"}, {"id": "walk", "label": "SplitWalk (256t)\nOneShot(3d)+PdlWait; smem: partial, warmup, pre"}, {"id": "prologue", "label": "TablePrologue (1024t)\noffset check, tail_rows; smem: key, idx, spread"}, {"id": "work", "label": "WorkTable\norder_body / emit_chunk_rows"}, {"id": "chain", "label": "ChainTables\npiece_table + order / emit; +warp_main/summary"} ], "edges": [ {"from": "base", "to": "plan", "label": "launch_split_table"}, {"from": "base", "to": "scan", "label": "launch_split_table"}, {"from": "base", "to": "walk", "label": "launch_split_table"}, {"from": "base", "to": "prologue", "label": "shared prologue"}, {"from": "prologue", "to": "work", "label": "launch_work_table"}, {"from": "prologue", "to": "chain", "label": "launch_chain_tables"} ] }) + "\n```";

test("a wide fan-out verdict diagram fits its canvas, leaves the wheel to the page, and lists connections briefly", async ({ page }, testInfo) => {
  const verdictReview = { ...aiReview, answer: `Ready to land.\n\n${fanOut}\n\nOne non-blocking gap.` };
  await page.setViewportSize({ width: 1280, height: 1000 });
  await page.routeWebSocket("**/api/pi/terminal*", () => {});
  await page.route("**/api/pr/open", route => route.fulfill({ json: { ...review, aiReview: verdictReview, aiReviews: [verdictReview] } }));
  await page.goto(`/#/review?pr=${encodeURIComponent(url)}`);
  await page.getByRole("button", { name: /^Pi review/ }).click();
  const figure = page.locator(".general-review").getByRole("figure");
  await expect(figure.locator(".react-flow:not(.schematic-measuring)")).toBeVisible();
  const canvas = figure.locator(".schematic-canvas");
  await page.waitForTimeout(300);
  await figure.screenshot({ path: testInfo.outputPath("fan-out.png") });

  // A label's first line is the card title; the rest reads as its detail.
  const root = figure.locator(".schematic-card").filter({ hasText: "TableKernel" });
  await expect(root.locator(".schematic-card-label")).toHaveText("TableKernel (WarpSpecialized)");
  await expect(root.locator(".schematic-card-detail")).toHaveText("1 raw role, PDL, no cluster, checked=");

  // Every card sits inside the canvas, and the canvas is not mostly empty.
  const frame = (await canvas.boundingBox())!;
  const cards = await figure.locator(".schematic-card").evaluateAll(els => els.map(el => el.getBoundingClientRect().toJSON() as DOMRect));
  for (const card of cards) {
    expect(card.left).toBeGreaterThanOrEqual(frame.x - 1);
    expect(card.right).toBeLessThanOrEqual(frame.x + frame.width + 1);
  }
  const top = Math.min(...cards.map(card => card.top));
  const bottom = Math.max(...cards.map(card => card.bottom));
  expect(bottom - top).toBeGreaterThan(frame.height * 0.5);

  // Wheeling over the diagram scrolls the review: the diagram neither moves nor swallows the event.
  const viewport = figure.locator(".react-flow__viewport");
  const before = await viewport.evaluate(el => el.style.transform);
  await page.evaluate(() => window.addEventListener("wheel", event => { (window as unknown as { wheelPrevented: boolean }).wheelPrevented = event.defaultPrevented; }, { passive: true }));
  await page.mouse.move(frame.x + frame.width / 2, frame.y + frame.height / 2);
  await page.mouse.wheel(0, 300);
  await expect.poll(() => page.evaluate(() => (window as unknown as { wheelPrevented?: boolean }).wheelPrevented)).toBe(false);
  expect(await viewport.evaluate(el => el.style.transform)).toBe(before);

  // Too small for edge labels in this panel: the legend names each connection once, by card title.
  await expect(figure.getByRole("list", { name: "Connections" }).getByRole("listitem")).toHaveText([
    "TableKernel (WarpSpecialized) → SplitPlan (128t), SplitScan (128t), SplitWalk (256t)launch_split_table",
    "TableKernel (WarpSpecialized) → TablePrologue (1024t)shared prologue",
    "TablePrologue (1024t) → WorkTablelaunch_work_table",
    "TablePrologue (1024t) → ChainTableslaunch_chain_tables",
  ]);
});

test("flowchart labels fit their boxes even when the surrounding markdown uses a wider font", async ({ page }) => {
  const text = "Lead.\n\n### 1. Flow\n\n```mermaid\nflowchart TD\n  a[validate_decode_inputs<br/>attn_gym::gdn_recurrent_decode<br/>FP32 or BF16 pool, 1D state_indices] --> b{has_initial_state is None?}\n  b -- no --> c[ValueError: unsupported combination of inputs]\n```\n";
  const explain = { ...record, id: "explain", answer: text, provenance: { runId: "explain", version: 1, model: "fixture", thinkingLevel: "medium" } };
  await page.routeWebSocket("**/api/pi/terminal*", () => {});
  await page.route("**/api/pr/open", route => route.fulfill({ json: { ...review, explain } }));
  await page.route("**/api/analysis/start", async route => {
    const input = route.request().postDataJSON();
    const run = { id: `run-${input.kind}`, prKey: input.prKey, headSha: input.headSha, kind: input.kind, startedAt: "now" };
    if (input.kind === "explain") return route.fulfill({ json: { run: { ...run, status: "complete", result: { kind: "explain", record: explain } } } });
    return route.fulfill({ json: { run: { ...run, status: "invalid", error: "Not part of this test." } } });
  });
  await page.goto(`/#/review?pr=${encodeURIComponent(url)}`);
  // Stand-in for an app font (Mona Sans) wider than the body font Mermaid measures labels with.
  await page.addStyleTag({ content: ".markdown { font-family: 'Courier New', monospace !important; }" });
  await page.getByRole("button", { name: "Guide" }).click();
  await expect(page.locator(".mermaid-rendered svg")).toBeVisible();
  const overflow = await page.locator(".mermaid-rendered").evaluate((root) => [...root.querySelectorAll(".node foreignObject")]
    .map((box) => (box.firstElementChild as HTMLElement).scrollWidth - Number(box.getAttribute("width"))));
  expect(overflow.length).toBeGreaterThan(0);
  for (const extra of overflow) expect(extra).toBeLessThanOrEqual(1);
});

test("inline findings use the available diff width and stack in source order in a narrow diff", async ({ page }, testInfo) => {
  const explanation = "A value survives in the base kernel but rounds to zero on HEAD.";
  const check = "Compare the replay output with the full computation.";
  const sample = ["```text", "row    base       HEAD", ...Array.from({ length: 18 }, (_, i) => `${i + 1}      nonzero    zero`), "```"].join("\n");
  const scan = { ...focusScan, answer: "### tiles.py:1 — Compare the packed weights\n" + [explanation, sample, check].join("\n\n") };
  await page.route("**/api/pr/open", route => route.fulfill({ json: { ...review, focusScan: scan, focusScans: [scan] } }));
  await page.routeWebSocket("**/api/pi/terminal*", () => {});
  await page.setViewportSize({ width: 1280, height: 950 });
  await page.goto(`/#/review?pr=${encodeURIComponent(url)}`);
  const card = page.locator(".focus-area-inline");
  const prose = card.getByText(explanation, { exact: true });
  const figure = card.locator("pre");
  await expect(figure).toBeVisible();
  const box = async (el: typeof card) => (await el.boundingBox())!;
  expect((await box(card.locator(".focus-area-finding"))).height).toBeGreaterThan(240);
  const wide = await box(prose);
  expect((await box(figure)).x).toBeGreaterThanOrEqual(wide.x + wide.width);
  expect((await box(figure)).x + (await box(figure)).width).toBeGreaterThan((await box(card)).x + (await box(card)).width * 0.9);
  await card.screenshot({ path: testInfo.outputPath("wide-inline-finding.png") });
  await page.getByRole("button", { name: /^Pi review/ }).click();
  const narrow = await box(prose);
  const stacked = await box(figure);
  expect(stacked.y).toBeGreaterThanOrEqual(narrow.y + narrow.height);
  expect((await box(card.getByText(check, { exact: true }))).y).toBeGreaterThanOrEqual(stacked.y + stacked.height);
  expect(await card.locator(".focus-area-finding").evaluate(el => el.scrollHeight <= el.clientHeight && el.scrollWidth <= el.clientWidth)).toBe(true);
});

test("draws worker-to-range assignments in both focus views and the verdict, and copies the original diagram", async ({ page, context }, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 1400 });
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.routeWebSocket("**/api/pi/terminal*", () => {});
  await page.route("**/api/pr/open", route => route.fulfill({ json: review }));
  await page.goto(`/#/review?pr=${encodeURIComponent(url)}`);
  await page.getByRole("button", { name: /^Pi review/ }).click();
  const findings = page.getByRole("list", { name: "Focus findings" });
  await findings.getByRole("button", { name: "View diff: Check the tail" }).click();
  for (const view of [page.locator(".focus-area-inline"), findings]) {
    const figure = view.getByRole("figure", { name: "Worker assignments" });
    await expect(figure.locator(".react-flow:not(.schematic-measuring)")).toBeVisible();
    for (const label of ["Worker 0", "Worker 1", "Rows [0, 8)", "Rows [8, 11)"]) await expect(figure.getByText(label, { exact: true })).toBeVisible();
    await expect(figure.locator(".react-flow__edge-path[marker-end]")).toHaveCount(2);
    await expect(figure.getByText("writes", { exact: true }).filter({ visible: true })).toHaveCount(2);
  }
  const verdict = page.locator(".general-review").getByRole("figure");
  await expect(verdict.locator(".react-flow__edge-path[marker-end]")).toHaveCount(4);
  const legend = verdict.getByRole("list", { name: "Connections" });
  await expect(legend.getByRole("listitem")).toHaveText([
    "Base row assignment → Forward state, Reverse state4 blocks · rows [0, 64)",
    "PR: warpdrive row assignment → Forward stateall 8 blocks", "PR: warpdrive row assignment → Reverse state0 blocks",
  ]);
  await expect(verdict.locator(".react-flow__edge-text").first()).toBeHidden();
  await verdict.screenshot({ path: testInfo.outputPath("paired-helper.png") });
  const finding = page.locator(".focus-area-inline .focus-area-finding");
  await expect(finding.locator(".finding-illustration").getByRole("figure", { name: "Worker assignments" })).toBeVisible();
  expect(await finding.evaluate(el => el.scrollHeight <= el.clientHeight)).toBe(true);
  await page.locator(".focus-area-inline figure").screenshot({ path: testInfo.outputPath("worker-assignments.png") });
  await page.getByRole("button", { name: "Copy feedback prompt" }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toContain(body);
});
