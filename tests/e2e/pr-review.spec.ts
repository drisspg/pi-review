import { expect, test, type Page } from "@playwright/test";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { appendFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, sep } from "node:path";
import type { AnalysisKind, AnalysisResult, AnalysisRun } from "../../src/analysis-types";
import { parseFocusAreas } from "../../src/focus";
import { parseGuideChapters } from "../../src/guide";
import { herdrArgv } from "../../src/herdr-terminals";

test.describe.configure({ mode: "serial" });

const prUrl = process.env.PI_REVIEW_TEST_PR ?? "https://github.com/Dao-AILab/flash-attention/pull/2542";
let openedPr: { key: string; headSha: string; title: string } | null = null;
let openedWorktreeDir: string | undefined;

function testCheckoutDir(page: Page): string {
  const cacheRoot = resolve(tmpdir(), `pi-review-e2e-cache-${new URL(page.url()).port}`);
  if (!openedWorktreeDir?.startsWith(`${cacheRoot}${sep}`)) throw new Error("Checkout deletion tests require the isolated Playwright cache");
  return openedWorktreeDir;
}

async function openFirstFile(page: Page) {
  const firstFile = page.locator(".file").first();
  if (await firstFile.locator(".diff-row").count() === 0) await firstFile.locator(".file-summary-left").click();
  await expect(firstFile.locator(".diff-row").first()).toBeVisible();
}

async function openFileWithAddedRows(page: Page, minRows: number) {
  const files = page.locator(".file");
  for (let index = 0; index < await files.count(); index += 1) {
    const file = files.nth(index);
    if (await file.locator(".diff-row").count() === 0) await file.locator(".file-summary-left").click();
    const rows = file.locator(".diff-row.added");
    if (await rows.count() >= minRows) return rows;
  }
  throw new Error(`No file has ${minRows} added rows`);
}

async function goHome(page: Page) {
  await openTools(page);
  await page.getByRole("menuitem", { name: "New review" }).click();
}

async function showSavedOnly(page: Page) {
  await page.getByRole("navigation", { name: "Checkout availability" }).getByRole("button", { name: /^Saved only/ }).click();
}

async function openTools(page: Page) {
  await page.getByRole("button", { name: /Tools/ }).click();
}

async function openSideTab(page: Page, tab: "Review" | "Pi" | "Comments") {
  if (await page.locator(".side").count() === 0) {
    const trigger = tab === "Review" ? /Review changes/ : tab === "Pi" ? /Pi review/ : /Comments/;
    await page.locator(".files-toolbar").getByRole("button", { name: trigger }).click();
  }
  const tabButton = page.getByRole("tab", { name: new RegExp(`^${tab}`) });
  if (await tabButton.getAttribute("aria-selected") !== "true") await tabButton.click();
}

async function openReviewForm(page: Page) {
  await openSideTab(page, "Review");
}

/** Mock execution while persisting real local artifacts so progress and reload use the server contract. */
async function mockAnalysis(page: Page, kind: AnalysisKind, answer: string | (() => string)) {
  let run: AnalysisRun | undefined;
  await page.route("**/api/analysis/start", async (route) => {
    const input = route.request().postDataJSON() as { prKey: string; headSha: string; kind: AnalysisKind; force: boolean };
    if (input.kind !== kind) return route.fallback();
    // Like the server, an unforced request reuses this head's artifact instead of generating again.
    if (!input.force && run?.headSha === input.headSha) return route.fulfill({ json: { run } });
    const text = typeof answer === "function" ? answer() : answer;
    const endpoints = {
      "main-review": ["ai-review", "review"],
      "focus-review": ["focus-scan", "scan"],
      "guide-review": ["guide-review", "guide"],
      "code-walk": ["overview", "overview"],
    } as const;
    let record;
    // The text explanation has no legacy save route; its record lives only in this run.
    if (kind === "explain") record = { id: "mock-explain", prKey: input.prKey, headSha: input.headSha, answer: text, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
    else {
      const [endpoint, field] = endpoints[kind];
      const saved = await page.request.post(`/api/${endpoint}/save`, {
        data: { prKey: input.prKey, headSha: input.headSha, answer: text, areaStates: {}, stepStates: {} },
      });
      expect(saved.ok()).toBe(true);
      record = (await saved.json())[field];
    }
    const result: AnalysisResult = kind === "focus-review"
      ? { kind, record, areas: parseFocusAreas(text) }
      : kind === "guide-review" ? { kind, record, chapters: parseGuideChapters(text) } : { kind, record };
    run = { id: `mock-${kind}-${record.id}`, prKey: input.prKey, headSha: input.headSha, kind, status: "complete", startedAt: record.createdAt, result };
    await route.fulfill({ json: { run: { ...run, status: "running", result: undefined } } });
  });
  await page.route("**/api/analysis/status", async (route) => {
    if (run == null || route.request().postDataJSON().runId !== run.id) return route.fallback();
    await route.fulfill({ json: { run } });
  });
}

/** With `autoReady: false`, the terminal stays connecting until `connectNativeTerminal`. */
async function mockNativeTerminal(page: Page, { autoReady = true } = {}): Promise<() => Promise<string[]>> {
  await page.evaluate((autoReady) => {
    const terminalMessages: string[] = [];
    Object.assign(window, { __terminalMessages: terminalMessages });
    class MockTerminalWebSocket extends EventTarget {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSING = 2;
      static CLOSED = 3;
      readyState = MockTerminalWebSocket.CONNECTING;
      constructor(url?: string) {
        super();
        const urls = window as unknown as { __terminalUrls?: string[] };
        (urls.__terminalUrls ??= []).push(String(url));
        const counted = window as unknown as { __terminalConnections?: number };
        counted.__terminalConnections = (counted.__terminalConnections ?? 0) + 1;
        const connect = () => {
          this.readyState = MockTerminalWebSocket.OPEN;
          this.dispatchEvent(new Event("open"));
          this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ type: "ready", pid: 42 }) }));
          window.setTimeout(() => this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ type: "output", data: "\u001b[32mNative Pi ready\u001b[0m\r\n" }) })), 50);
        };
        Object.assign(window, { __terminalSocket: this, __connectTerminal: connect });
        if (autoReady) window.setTimeout(connect, 50);
      }
      send(message: string) { terminalMessages.push(message); }
      close() {
        this.readyState = MockTerminalWebSocket.CLOSED;
        this.dispatchEvent(new CloseEvent("close"));
      }
    }
    // The page's other connection, its draft watch, still goes to the server.
    const RealWebSocket = window.WebSocket;
    const value = new Proxy(MockTerminalWebSocket, { construct: (mock, [url]) => new URL(String(url)).pathname === "/api/pi/terminal" ? new mock(String(url)) : new RealWebSocket(String(url)) });
    Object.defineProperty(window, "WebSocket", { configurable: true, value });
  }, autoReady);
  return () => page.evaluate(() => (window as unknown as { __terminalMessages: string[] }).__terminalMessages);
}

async function connectNativeTerminal(page: Page) {
  await page.evaluate(() => (window as unknown as { __connectTerminal: () => void }).__connectTerminal());
}

async function emitNativeTerminalMessage(page: Page, message: Record<string, unknown>) {
  await page.evaluate((payload) => {
    const socket = (window as unknown as { __terminalSocket: EventTarget }).__terminalSocket;
    socket.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(payload) }));
  }, message);
}

async function loadDraftReview(page: Page, comments: Array<{ id: string; path: string; line: number; startLine?: number; side: "RIGHT" | "LEFT"; body: string }>, body = "") {
  if (openedPr == null) throw new Error("Missing opened PR");
  const saved = await page.request.post("/api/draft-review/save", { data: { prKey: openedPr.key, headSha: openedPr.headSha, event: "COMMENT", body, comments } });
  expect(saved.ok()).toBe(true);
  await expect(page.locator(".files .draft-card")).toHaveCount(comments.length);
}

function inboxPrItem(id: string, title: string, url: string) {
  return { id, tier: "review-requests", score: 1, reason: "review_requested", title, repo: "example/repo", number: Number(id), kind: "pr", url, updatedAt: new Date().toISOString(), state: "OPEN", isDraft: false, author: "octocat", reviewDecision: null, checks: null, localPrKey: null, latest: null, why: ["review requested"] };
}

/** Serve a fixed inbox (one authored PR on the board) and record every mark-done request. */
async function mockInbox(page: Page, items: ReturnType<typeof inboxPrItem>[]): Promise<string[][]> {
  const doneRequests: string[][] = [];
  const myPr = { key: "github.com/example/mine#7", repo: "example/mine", number: 7, title: "My own PR", url: "https://github.com/example/mine/pull/7", state: "OPEN", closedAt: null, isDraft: false, reviewDecision: null, mergeable: "MERGEABLE", checks: "PENDING", failingChecks: [], reviewers: [], updatedAt: new Date().toISOString(), headSha: "abc", localPrKey: null };
  await page.route((url) => url.pathname === "/api/inbox", (route) => route.fulfill({ json: {
    login: "octocat", fetchedAt: new Date().toISOString(), refreshing: false, backlog: 0, pausedUntil: null, items,
    tiers: { "needs-you": 0, "review-requests": items.length, "your-prs": 0, fyi: 0, resolved: 0 },
    pytorchIssues: [], pytorchFlowCount: 0, myPrs: [myPr], recentlyClosedPrs: [], warnings: [],
  } }));
  await page.route("**/api/inbox/done", async (route) => {
    doneRequests.push((route.request().postDataJSON() as { threadIds: string[] }).threadIds);
    await route.fulfill({ json: { ok: true } });
  });
  return doneRequests;
}

let autoStartedKinds: string[] = [];

test.beforeEach(async ({ page }, testInfo) => {
  openedPr = null;
  // Terminal assertions read xterm's DOM rows; only the WebGL test keeps the default GPU renderer.
  if (!testInfo.title.includes("WebGL")) await page.addInitScript(() => localStorage.setItem("pi-review-terminal-renderer", "dom"));
  // Unexpected analysis must never escape to live Pi, including after a reload.
  await page.route("**/api/analysis/{start,status}", (route) => route.fulfill({ status: 500, json: { error: "Unmocked analysis request" } }));
  if (testInfo.tags.includes("@walkthrough")) await mockWalkthrough(page);
  autoStartedKinds = [];
  if (testInfo.tags.includes("@auto-reviews")) {
    // A server with auto reviews on: record which analyses an open warms (they still answer 500 above).
    await page.route("**/api/config", (route) => route.fulfill({ json: { autoReviews: true, localFileText: true } }));
    await page.route("**/api/analysis/start", (route) => { autoStartedKinds.push((route.request().postDataJSON() as { kind: string }).kind); return route.fallback(); });
  }
  await page.goto("/");
  await page.locator("input").first().fill(prUrl);
  const responsePromise = page.waitForResponse((response) => response.url().endsWith("/api/pr/open") && response.request().method() === "POST");
  await page.getByRole("button", { name: "Open", exact: true }).click();
  const response = await responsePromise;
  const data = await response.json() as { pr: { key: string; headSha: string; title: string }; worktreeDir?: string };
  openedPr = data.pr;
  openedWorktreeDir = data.worktreeDir;
  await expect(page.locator(".review-layout")).toBeVisible({ timeout: 60_000 });
});

test.afterEach(async ({ page, request }) => {
  // Background refreshes (e.g. a follow-up after a comment write) may still be in a test's route
  // handler when the page closes; they are not part of what the test asserts.
  await page.unrouteAll({ behavior: "ignoreErrors" });
  // A page left open would still autosave what the test just typed, after the reset below.
  await page.goto("about:blank");
  if (openedPr == null) return;
  const { draftReview } = await (await request.post("/api/draft-review/get", { data: { prKey: openedPr.key } })).json() as { draftReview: { comments: { id: string }[] } | null };
  await request.post("/api/draft-review/save", { data: { prKey: openedPr.key, headSha: openedPr.headSha, event: "COMMENT", body: "", comments: [], deletedIds: draftReview?.comments.map(({ id }) => id) } });
});

test("browser tab identifies the open PR and resets on home", async ({ page }) => {
  if (!openedPr) throw new Error("Missing opened PR");
  const title = `${openedPr.key.split("/").pop()} · ${openedPr.title}`;
  await expect(page).toHaveTitle(title);
  await page.reload();
  await expect(page).toHaveTitle(title);
  await goHome(page);
  await expect(page).toHaveTitle("Pi PR Review");
});

test("deletes a local checkout, preserves the saved PR and draft, and recreates it on reopen", async ({ page }) => {
  if (openedPr == null) throw new Error("Missing opened PR");
  const { key, headSha } = openedPr;
  const worktreeDir = testCheckoutDir(page);
  expect(existsSync(worktreeDir)).toBe(true);
  const cacheRoot = await realpath(resolve(tmpdir(), `pi-review-e2e-cache-${new URL(page.url()).port}`));
  const gitDir = (await readFile(resolve(worktreeDir, ".git"), "utf8")).trim().replace(/^gitdir: /, "");
  expect((await realpath(gitDir)).startsWith(`${cacheRoot}${sep}repos${sep}`)).toBe(true);
  const metadataMarker = `metadata-e2e-${Date.now()}`;
  await mkdir(resolve(gitDir, "sl"), { recursive: true });
  await writeFile(resolve(gitDir, "sl", metadataMarker), "Preserve Sapling metadata");
  page.on("dialog", (dialog) => dialog.accept());
  await goHome(page);
  const saved = await page.request.post("/api/draft-review/save", { data: { prKey: key, headSha, event: "COMMENT", body: "Preserve checkout deletion draft", comments: [] } });
  expect(saved.ok()).toBe(true);
  const card = page.locator(".pr-card").filter({ hasText: key });
  const deleted = page.waitForResponse((response) => response.url().endsWith("/api/pr/checkout/delete"));
  await card.getByRole("button", { name: "Delete local checkout", exact: true }).click();
  const deletion = await deleted;
  expect(deletion.ok(), await deletion.text()).toBe(true);
  expect(await deletion.json()).toEqual({ ok: true, prKey: key, worktreeDir });
  expect(existsSync(worktreeDir)).toBe(false);
  const recoveryRoot = resolve("test-results", `e2e-state-${new URL(page.url()).port}.json.data`, "checkout-metadata");
  const copies = (await readdir(recoveryRoot, { recursive: true })).filter((name) => name.endsWith(`${sep}sl${sep}${metadataMarker}`));
  expect(copies).toHaveLength(1);
  expect(await readFile(resolve(recoveryRoot, copies[0]), "utf8")).toBe("Preserve Sapling metadata");
  await expect(page.getByRole("status")).toContainText("Saved reviews, drafts, and session history were kept");
  await expect(page.getByRole("status")).toBeInViewport();
  await expect(card).toHaveCount(0);
  const history = await page.request.get("/api/prs");
  expect((await history.json()).prs.some((pr: { key: string; checkoutPresent: boolean }) => pr.key === key && !pr.checkoutPresent)).toBe(true);
  const draft = await page.request.post("/api/draft-review/get", { data: { prKey: key } });
  expect((await draft.json()).draftReview.body).toBe("Preserve checkout deletion draft");
  await page.reload();
  await expect(page.getByText("No local checkouts. Your saved reviews are under Saved only.")).toBeVisible();
  await expect(card).toHaveCount(0);
  await showSavedOnly(page);
  await expect(card).toBeVisible();
  await expect(card).toContainText("No local checkout");
  await expect(card.getByRole("button", { name: "Delete local checkout", exact: true })).toHaveCount(0);

  const reopened = page.waitForResponse((response) => response.url().endsWith("/api/pr/open"));
  await card.locator(".pr-card-body").click();
  const response = await reopened;
  expect(response.ok()).toBe(true);
  const review = await response.json();
  expect(review.worktreeDir).toBe(worktreeDir);
  expect(review.draftReview.body).toBe("Preserve checkout deletion draft");
  expect(existsSync(worktreeDir)).toBe(true);
  await expect(page.locator(".review-layout")).toBeVisible();
  await openReviewForm(page);
  await expect(page.getByPlaceholder("Overall review body")).toHaveValue("Preserve checkout deletion draft");
  await goHome(page);
  await expect(card).toBeVisible();
  await expect(card).toContainText("Local checkout");
});

test("recovers a blocked PR open from the start page only after an explicit checkout reset", async ({ page }) => {
  if (openedPr == null) throw new Error("Missing opened PR");
  const { key, headSha } = openedPr;
  await goHome(page);
  await page.reload(); // Drop the client cache: reproduce a fresh tab opening an older checkout.
  await page.request.post("/api/draft-review/save", { data: { prKey: key, headSha, event: "COMMENT", body: "Preserve recovery draft", comments: [] } });
  let conflict = false;
  let resets = 0;
  await page.route("**/api/pr/open", (route) => route.fulfill({
    status: conflict ? 409 : 500,
    json: conflict ? { error: "This checkout is on an older or local revision.", code: "CHECKOUT_RESET_REQUIRED" } : { error: "GitHub unavailable" },
  }));
  await page.route("**/api/pr/refresh", async (route) => {
    resets++;
    expect(route.request().postDataJSON()).toEqual({ input: prUrl });
    await route.fulfill({ response: await route.fetch() });
  });
  await page.locator("input").first().fill(prUrl);
  await page.getByRole("button", { name: "Open", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("GitHub unavailable");
  await expect(page.getByRole("button", { name: "Reset checkout and open" })).toHaveCount(0);

  conflict = true;
  await page.getByRole("button", { name: "Open", exact: true }).click();
  const recovery = page.getByRole("button", { name: "Reset checkout and open" });
  await expect(recovery).toBeVisible();
  await expect(page.getByRole("alert")).toContainText("Reset discards local code edits");
  await expect(page.locator(".review-layout")).toHaveCount(0);
  expect(resets).toBe(0);
  const refreshed = page.waitForResponse((response) => response.url().endsWith("/api/pr/refresh"));
  await recovery.click();
  const response = await refreshed;
  expect(response.ok()).toBe(true);
  expect((await response.json()).draftReview.body).toBe("Preserve recovery draft");
  await expect(page.locator(".review-layout")).toBeVisible();
  await expect(recovery).toHaveCount(0);
  expect(resets).toBe(1);
});

test("protected checkout deletion refusal keeps local files, the saved PR, and draft", async ({ page }) => {
  if (openedPr == null) throw new Error("Missing opened PR");
  const { key, headSha } = openedPr;
  const markerDir = await mkdtemp(resolve(testCheckoutDir(page), ".pi-review-e2e-protected-"));
  const marker = resolve(markerDir, "local-work.txt");
  try {
    await writeFile(marker, "Preserve local work");
    page.on("dialog", (dialog) => dialog.accept());
    await goHome(page);
    const saved = await page.request.post("/api/draft-review/save", { data: { prKey: key, headSha, event: "COMMENT", body: "Preserve this review", comments: [] } });
    expect(saved.ok()).toBe(true);
    await page.locator(".pr-card").filter({ hasText: key }).getByRole("button", { name: "Delete local checkout", exact: true }).click();
    await expect(page.getByRole("alert")).toContainText("files need preservation");
    await expect(page.getByRole("alert")).toBeInViewport();
    await expect(page.locator(".pr-card").filter({ hasText: key })).toBeVisible();
    await expect(page.getByRole("status").filter({ hasText: "Deleted" })).toHaveCount(0);
    expect(await readFile(marker, "utf8")).toBe("Preserve local work");
    const draft = await page.request.post("/api/draft-review/get", { data: { prKey: key } });
    expect((await draft.json()).draftReview.body).toBe("Preserve this review");
    const reopened = page.waitForResponse((response) => response.url().endsWith("/api/pr/open"));
    await page.locator(".pr-card").filter({ hasText: key }).locator(".pr-card-body").click();
    expect((await reopened).ok()).toBe(true);
    await expect(page.locator(".review-layout")).toBeVisible();
    expect(await readFile(marker, "utf8")).toBe("Preserve local work");
  } finally {
    await rm(markerDir, { recursive: true, force: true });
  }
});

test("analysis remains usable after refreshing to a new HEAD", async ({ page }) => {
  await mockNativeTerminal(page);
  const headSha = "ffffffffffffffffffffffffffffffffffffffff";
  await page.route("**/api/pr/refresh", async (route) => {
    const response = await route.fetch();
    const data = await response.json();
    await route.fulfill({ json: { ...data, pr: { ...data.pr, headSha } } });
  });
  const requestedHeads: string[] = [];
  await page.route("**/api/analysis/start", async (route) => {
    const input = route.request().postDataJSON();
    requestedHeads.push(input.headSha);
    const record = { id: "refreshed", prKey: input.prKey, headSha: input.headSha, answer: "Review of the refreshed revision.", createdAt: "now", updatedAt: "now" };
    await route.fulfill({ json: { run: { id: "refreshed", prKey: input.prKey, headSha: input.headSha, kind: "main-review", status: "complete", startedAt: "now", result: { kind: "main-review", record } } } });
  });
  const refreshed = page.waitForResponse((response) => response.url().endsWith("/api/pr/refresh"));
  await page.getByRole("button", { name: "Refresh pull request", exact: true }).click();
  await refreshed;
  await openSideTab(page, "Pi");
  await page.getByRole("button", { name: /Full review|Refresh findings/ }).click();
  await expect(page.locator(".ai-review")).toContainText("Review of the refreshed revision.");
  expect(requestedHeads).toEqual([headSha]);
});

test("a late refresh does not reopen the PR after navigation", async ({ page }) => {
  let release!: () => void;
  let received!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const started = new Promise<void>((resolve) => { received = resolve; });
  await page.route("**/api/pr/refresh", async (route) => {
    const response = await route.fetch();
    received();
    await gate;
    await route.fulfill({ response });
  });
  await page.getByRole("button", { name: "Refresh pull request", exact: true }).click();
  await started;
  await goHome(page);
  const finished = page.waitForResponse((response) => response.url().endsWith("/api/pr/refresh"));
  release();
  await finished;
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await expect(page.getByRole("heading", { name: "Review a pull request" })).toBeVisible();
  await expect(page.locator(".review-layout")).toHaveCount(0);
});

test("confirms checkout-only deletion and prevents duplicate requests while pending", async ({ page }) => {
  const dialogs: string[] = [];
  let requests = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  page.on("dialog", async (dialog) => {
    dialogs.push(dialog.message());
    if (dialogs.length === 1) await dialog.dismiss();
    else await dialog.accept();
  });
  await page.route("**/api/pr/checkout/delete", async (route) => {
    requests++;
    expect(route.request().postDataJSON()).toEqual({ input: prUrl });
    await gate;
    await route.fulfill({ json: { ok: true, prKey: openedPr?.key } });
  });

  await goHome(page);
  const card = page.locator(".pr-card").filter({ hasText: openedPr!.key });
  const button = card.getByRole("button", { name: "Delete local checkout", exact: true });
  await button.click();
  expect(requests).toBe(0);
  await expect(button).toBeEnabled();
  await button.click();
  try {
    await expect(button).toBeDisabled();
    await button.evaluate((element: HTMLButtonElement) => element.click());
    await expect.poll(() => requests).toBe(1);
  } finally {
    release();
  }
  await expect(page.getByRole("status")).toContainText("Deleted 1 local checkout");
  await expect(card).toHaveCount(0);
  await showSavedOnly(page);
  await expect(card).toBeVisible();
  await expect(button).toHaveCount(0);
  expect(dialogs).toHaveLength(2);
  expect(dialogs[1]).toContain(`Delete local checkout for ${openedPr!.key}?`);
  expect(dialogs[1]).toContain("This stops Pi work");
  expect(dialogs[1]).toContain("Saved reviews, drafts, and session history are kept");
  expect(dialogs[1]).toContain("Close external editors and jobs");
  expect(requests).toBe(1);
});

for (const partialFailure of [false, true]) {
  test(partialFailure ? "bulk checkout deletion reports partial failures and keeps failed selections" : "selects and deletes multiple local checkouts without removing saved PRs", async ({ page }) => {
    const savedPrs = [
      { key: "github.com/example/repo#1", title: "First saved PR", url: "https://github.com/example/repo/pull/1", headSha: "111111111111", lastOpenedAt: "2026-07-23T03:00:00.000Z", filesChanged: 1, existingCommentCount: 0, checkoutPresent: true },
      { key: "github.com/example/repo#2", title: "Second saved PR", url: "https://github.com/example/repo/pull/2", headSha: "222222222222", lastOpenedAt: "2026-07-23T02:00:00.000Z", filesChanged: 2, existingCommentCount: 1, checkoutPresent: true },
      { key: "github.com/example/repo#3", title: "Keep this PR", url: "https://github.com/example/repo/pull/3", headSha: "333333333333", lastOpenedAt: "2026-07-23T01:00:00.000Z", filesChanged: 3, existingCommentCount: 2, checkoutPresent: true },
    ];
    const deletionInputs: string[] = [];
    const dialogs: string[] = [];
    let activeDeletions = 0;
    let maxActiveDeletions = 0;
    page.on("dialog", async (dialog) => {
      dialogs.push(dialog.message());
      await dialog.accept();
    });
    await page.route("**/api/prs", async (route) => {
      await route.fulfill({ contentType: "application/json", body: JSON.stringify({ prs: savedPrs }) });
    });
    await page.route("**/api/pr/checkout/delete", async (route) => {
      const input = (route.request().postDataJSON() as { input: string }).input;
      deletionInputs.push(input);
      activeDeletions += 1;
      maxActiveDeletions = Math.max(maxActiveDeletions, activeDeletions);
      await new Promise((resolve) => setTimeout(resolve, 25));
      activeDeletions -= 1;
      await route.fulfill(partialFailure && input === savedPrs[1].url
        ? { status: 409, json: { error: "Checkout protected: local files need preservation" } }
        : { json: { ok: true } });
    });

    await page.goto("/");
    await expect(page.locator(".pr-card")).toHaveCount(3);
    await page.getByRole("button", { name: "Select", exact: true }).click();
    await page.getByLabel("Select github.com/example/repo#1").check();
    await page.getByLabel("Select github.com/example/repo#2").check();
    await page.getByRole("button", { name: "Delete local checkouts (2)" }).click();

    await expect(page.getByRole("status")).toContainText(`Deleted ${partialFailure ? 1 : 2} local checkout`);
    await expect(page.locator(".pr-card")).toHaveCount(partialFailure ? 2 : 1);
    if (partialFailure) {
      await expect(page.getByRole("alert")).toContainText("github.com/example/repo#2: Checkout protected");
      await expect(page.getByLabel("Select github.com/example/repo#1")).toHaveCount(0);
      await expect(page.getByLabel("Select github.com/example/repo#2")).toBeChecked();
      await expect(page.getByRole("button", { name: "Delete local checkouts (1)" })).toBeEnabled();
    } else {
      await expect(page.getByRole("button", { name: "Select", exact: true })).toBeVisible();
    }
    expect(deletionInputs).toEqual(savedPrs.slice(0, 2).map((pr) => pr.url));
    expect(maxActiveDeletions).toBe(1);
    expect(dialogs).toHaveLength(1);
    expect(dialogs[0]).toContain("Delete local checkouts for 2 selected PRs?");
    expect(dialogs[0]).toContain("Saved reviews, drafts, and session history are kept");
    await showSavedOnly(page);
    await expect(page.locator(".pr-card")).toHaveCount(partialFailure ? 1 : 2);
    await expect(page.getByRole("button", { name: "Select", exact: true })).toHaveCount(0);
  });
}

test("stacked PRs show their position, member status, and hop links in the review header", async ({ page }) => {
  const member = (number: number, position: number, status: string, isCurrent = false) => ({ number, title: `PR ${number}`, url: `https://github.com/Dao-AILab/flash-attention/pull/${number}`, position, isCurrent, status, additions: 1, deletions: 0, viewerReview: status === "approved" ? { state: "APPROVED", freshness: "current" } : null });
  await page.route("**/api/pr/stack", (route) => route.fulfill({ json: { stack: { format: "sp", currentPosition: 1, nextToLand: 11, counts: { total: 3, landed: 0, reviewedByViewer: 1, approved: 1 }, members: [member(11, 0, "approved"), member(2542, 1, "needs-review", true), member(13, 2, "draft")] } } }));
  await page.reload(); // beforeEach opened the PR before this mock existed; the hash route reopens it.
  await expect(page.locator(".review-layout")).toBeVisible({ timeout: 60_000 });
  const strip = page.getByRole("navigation", { name: "PR stack" });
  await expect(strip).toContainText("Stack 2/3");
  await expect(strip.locator(".stack-chip")).toHaveText(["#11✓", "#2542", "#13"]);
  await expect(strip.locator(".stack-chip.current")).toHaveText("#2542");
  await expect(strip.locator("a.stack-chip").first()).toHaveAttribute("href", /pull%2F11$/);
  await expect(strip.locator("a.stack-hop")).toHaveText(["#11", "#13"]);
  await expect(strip).toContainText("next to land #11");
});

test("prune previews landed checkouts, deletes only the confirmed ones, and moves them to Saved only", async ({ page }) => {
  const savedPrs = [
    { key: "github.com/pytorch/pytorch#1", title: "Landed by merge bot", url: "https://github.com/pytorch/pytorch/pull/1", headSha: "111111111111", lastOpenedAt: "2026-07-23T03:00:00.000Z", filesChanged: 1, existingCommentCount: 0, checkoutPresent: true },
    { key: "github.com/example/repo#2", title: "Abandoned PR", url: "https://github.com/example/repo/pull/2", headSha: "222222222222", lastOpenedAt: "2026-07-23T02:00:00.000Z", filesChanged: 2, existingCommentCount: 1, checkoutPresent: true },
    { key: "github.com/example/repo#3", title: "Still open", url: "https://github.com/example/repo/pull/3", headSha: "333333333333", lastOpenedAt: "2026-07-23T01:00:00.000Z", filesChanged: 3, existingCommentCount: 2, checkoutPresent: true },
  ];
  const pruneRequests: unknown[] = [];
  await page.route("**/api/prs", (route) => route.fulfill({ contentType: "application/json", body: JSON.stringify({ prs: savedPrs }) }));
  await page.route("**/api/pr/checkout/prune/preview", (route) => route.fulfill({ json: { candidates: [
    { prKey: savedPrs[0].key, url: savedPrs[0].url, title: savedPrs[0].title, status: "landed", blocked: null },
    { prKey: savedPrs[1].key, url: savedPrs[1].url, title: savedPrs[1].title, status: "closed", blocked: null },
    { prKey: savedPrs[2].key, url: savedPrs[2].url, title: savedPrs[2].title, status: "open", blocked: null },
  ] } }));
  await page.route("**/api/pr/checkout/prune", (route) => {
    pruneRequests.push(route.request().postDataJSON());
    return route.fulfill({ json: { deleted: [savedPrs[0].key], kept: [], preserved: 2 } });
  });

  await page.goto("/");
  await expect(page.locator(".pr-card")).toHaveCount(3);
  await page.getByRole("button", { name: "Prune landed…" }).click();
  const dialog = page.getByRole("dialog", { name: "Prune landed checkouts" });
  await expect(dialog.getByRole("checkbox")).toHaveCount(2);
  await expect(dialog.getByRole("checkbox").nth(0)).toBeChecked();
  await expect(dialog.getByRole("checkbox").nth(1)).not.toBeChecked();
  await expect(dialog).toContainText("1 checkout for open PRs is left alone");
  await dialog.getByRole("button", { name: "Delete 1 checkout" }).click();

  await expect(dialog).toContainText("Deleted 1 checkout");
  await expect(dialog).toContainText("re-fetched 2 older reviewed revisions from GitHub");
  expect(pruneRequests).toEqual([{ prKeys: [savedPrs[0].key], includeClosed: false }]);
  await dialog.getByRole("button", { name: "Done" }).click();
  await expect(page.getByRole("status")).toContainText("Pruned 1 landed checkout");
  await expect(page.locator(".pr-card")).toHaveCount(2);
  await showSavedOnly(page);
  await expect(page.locator(".pr-card")).toHaveCount(1);
});

test("saved-only reviews are hidden by default and cannot be selected for checkout deletion", async ({ page }) => {
  const prs = [
    { key: "github.com/example/repo#1", url: "https://github.com/example/repo/pull/1", title: "Active checkout", headSha: "111111111111", lastOpenedAt: "2026-09-21T00:00:00Z", checkoutPresent: true },
    { key: "github.com/example/repo#2", url: "https://github.com/example/repo/pull/2", title: "Preserved review", headSha: "222222222222", lastOpenedAt: "2026-09-20T00:00:00Z", checkoutPresent: false },
  ];
  await page.route("**/api/prs", (route) => route.fulfill({ json: { prs } }));
  await page.goto("/");
  await expect(page.locator(".pr-card")).toHaveCount(1);
  await expect(page.locator(".pr-card")).toContainText("Active checkout");
  const availability = page.getByRole("navigation", { name: "Checkout availability" });
  await expect(availability.getByRole("button", { name: /^Local checkouts/ })).toHaveAttribute("aria-pressed", "true");
  await expect(availability.getByRole("button", { name: /^Saved only/ }).locator(".start-filter-count")).toHaveText("1");
  await page.getByRole("button", { name: "Select", exact: true }).click();
  await page.getByLabel("Select github.com/example/repo#1").check();
  await showSavedOnly(page);
  await expect(page.locator(".pr-card")).toHaveCount(1);
  await expect(page.locator(".pr-card")).toContainText("Preserved review");
  await expect(page.locator(".pr-card")).toContainText("No local checkout");
  await expect(page.getByRole("button", { name: "Delete local checkout", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Select", exact: true })).toHaveCount(0);
  await page.reload();
  await expect(page.locator(".pr-card")).toContainText("Active checkout");
  await expect(availability.getByRole("button", { name: /^Local checkouts/ })).toHaveAttribute("aria-pressed", "true");
});

test("a stale history response cannot restore a deleted checkout to the default view", async ({ page }) => {
  const prs = [{ key: "github.com/example/repo#1", url: "https://github.com/example/repo/pull/1", title: "Checkout to delete", headSha: "111111111111", lastOpenedAt: "2026-09-21T00:00:00Z", checkoutPresent: true }];
  let delay = false;
  let release!: () => void;
  let received!: () => void;
  const gate = new Promise<void>((done) => { release = done; });
  const started = new Promise<void>((done) => { received = done; });
  await page.route("**/api/prs", async (route) => {
    const snapshot = JSON.stringify({ prs });
    if (delay) { received(); await gate; }
    await route.fulfill({ contentType: "application/json", body: snapshot });
  });
  await page.route("**/api/pr/checkout/delete", (route) => {
    prs[0].checkoutPresent = false;
    return route.fulfill({ json: { ok: true } });
  });
  page.on("dialog", (dialog) => dialog.accept());
  await page.goto("/");
  await expect(page.locator(".pr-card")).toHaveCount(1);
  delay = true;
  await page.evaluate(() => window.dispatchEvent(new HashChangeEvent("hashchange")));
  await started;
  try {
    await page.getByRole("button", { name: "Delete local checkout", exact: true }).click();
    await expect(page.locator(".pr-card")).toHaveCount(0);
    const finished = page.waitForResponse((response) => response.url().endsWith("/api/prs"));
    release();
    await finished;
    await page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
    await expect(page.locator(".pr-card")).toHaveCount(0);
    await showSavedOnly(page);
    await expect(page.locator(".pr-card")).toHaveCount(1);
  } finally { release(); }
});

test("large checkout deletion failures are collapsed into a per-PR list", async ({ page }) => {
  const prs = Array.from({ length: 16 }, (_, index) => ({
    key: `github.com/example/repo#${index + 1}`, url: `https://github.com/example/repo/pull/${index + 1}`,
    title: `Saved review ${index + 1}`, headSha: "111111111111", lastOpenedAt: "2026-07-23T00:00:00.000Z", checkoutPresent: true,
  }));
  await page.route("**/api/prs", (route) => route.fulfill({ json: { prs } }));
  await page.route("**/api/pr/checkout/delete", (route) => route.fulfill({ status: 409, json: { error: "Checkout protected: commit history needs preservation" } }));
  page.on("dialog", (dialog) => dialog.accept());
  await page.goto("/");
  await expect(page.locator(".pr-card")).toHaveCount(16);
  await page.getByRole("button", { name: "Select", exact: true }).click();
  await page.getByText("Select visible", { exact: true }).click();
  await page.getByRole("button", { name: "Delete local checkouts (16)" }).click();
  const alert = page.getByRole("alert");
  await expect(alert.locator("summary")).toHaveText("16 checkouts kept — review protection reasons");
  await expect(alert.locator("details")).toHaveJSProperty("open", false);
  await expect(alert.locator("li")).toHaveCount(16);
  await alert.locator("summary").click();
  await expect(alert.locator("li").first()).toContainText("github.com/example/repo#1: Checkout protected");
  await expect(page.locator(".pr-card")).toHaveCount(16);
});

test("reopens a previously loaded PR from the client cache", async ({ page }) => {
  let openRequests = 0;
  await page.route("**/api/pr/open", async (route) => {
    openRequests += 1;
    await route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "cache miss" }) });
  });

  await goHome(page);
  await page.locator(".pr-card").first().locator(".pr-card-body").click();

  await expect(page.locator(".review-layout")).toBeVisible();
  await expect(page.getByRole("heading", { name: /Fully enable varlen split KV/ })).toBeVisible();
  await page.waitForTimeout(250);
  expect(openRequests).toBe(0);
});

test("can cancel a slow pull request open", async ({ page }) => {
  await goHome(page);
  await page.route("**/api/pr/open", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 500));
    await route.abort();
  });

  await page.locator("input").first().fill("https://github.com/example/repo/pull/999");
  await page.getByRole("button", { name: "Open", exact: true }).click();
  await expect(page.getByRole("button", { name: "Cancel", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();

  await expect(page.getByRole("heading", { name: "Review a pull request" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Cancel", exact: true })).toHaveCount(0);
});

test("inbox keyboard triage ignores arrow keys aimed at the Your PRs board", async ({ page }) => {
  const doneRequests = await mockInbox(page, [inboxPrItem("101", "First request", "https://github.com/example/repo/pull/101"), inboxPrItem("102", "Second request", "https://github.com/example/repo/pull/102")]);
  await goHome(page);
  const rows = page.getByRole("region", { name: "GitHub inbox" }).locator(".inbox-row:not(.skeleton)");
  await expect(rows).toHaveCount(2);

  await page.getByRole("complementary", { name: "Your pull requests" }).getByRole("tab", { name: /^Open/ }).click();
  await page.keyboard.press("ArrowLeft");
  await page.waitForTimeout(300);
  expect(doneRequests).toEqual([]);
  await expect(rows).toHaveCount(2);

  // The same key still triages a row the reviewer selected in the list.
  await rows.nth(1).locator(".inbox-row-meta").click();
  await page.keyboard.press("ArrowLeft");
  await expect.poll(() => doneRequests).toEqual([["102"]]);
  await expect(rows).toHaveCount(1);
});

test("inbox keyboard selection carries a focused row control along, so Enter acts on the selected row", async ({ page }) => {
  const doneRequests = await mockInbox(page, [inboxPrItem("101", "First request", "https://github.com/example/repo/pull/101"), inboxPrItem("102", "Second request", "https://github.com/example/repo/pull/102")]);
  await goHome(page);
  const rows = page.getByRole("region", { name: "GitHub inbox" }).locator(".inbox-row:not(.skeleton)");
  await expect(rows).toHaveCount(2);
  await page.getByRole("button", { name: "Mark First request done" }).focus();
  await page.keyboard.press("j");
  await expect(rows.nth(1)).toHaveClass(/selected/);
  await expect(page.getByRole("button", { name: "Mark Second request done" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect.poll(() => doneRequests).toEqual([["102"]]);
});

test("the inbox's initial selection does not scroll the start page", async ({ page }) => {
  await mockInbox(page, Array.from({ length: 8 }, (_, index) => inboxPrItem(String(300 + index), `Request ${index}`, `https://github.com/example/repo/pull/${300 + index}`)));
  // Short enough that the first inbox row starts below the fold whatever the queues above it hold.
  await page.setViewportSize({ width: 390, height: 600 });
  await goHome(page);
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.reload();
  await expect(page.getByRole("region", { name: "GitHub inbox" }).locator(".inbox-row.selected")).toHaveCount(1);
  await page.waitForTimeout(300);
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
});

test("an inbox PR that fails to open keeps its notification until an open succeeds", async ({ page }) => {
  const failingUrl = "https://github.com/example/repo/pull/4242";
  const doneRequests = await mockInbox(page, [inboxPrItem("4242", "Broken checkout", failingUrl), inboxPrItem("2542", "Cached review", prUrl)]);
  await page.route("**/api/pr/open", async (route) => {
    if ((route.request().postDataJSON() as { input: string }).input !== failingUrl) return route.fallback();
    await route.fulfill({ status: 500, json: { error: "checkout failed" } });
  });
  await goHome(page);

  await page.getByRole("link", { name: "Broken checkout" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "checkout failed" })).toBeVisible();
  await page.waitForTimeout(300);
  expect(doneRequests).toEqual([]);

  await page.getByRole("link", { name: "Cached review" }).click();
  await expect(page.locator(".review-layout")).toBeVisible();
  await expect.poll(() => doneRequests).toEqual([["2542"]]);
});

test("opens a previous PR from its review link in a separate page", async ({ page, context }) => {
  await goHome(page);
  const href = await page.locator(".pr-card").first().locator(".pr-card-body").getAttribute("href");
  expect(href).toContain("#/review?pr=");

  const reviewPage = await context.newPage();
  await reviewPage.goto(new URL(href!, page.url()).toString());
  await expect(reviewPage.locator(".review-layout")).toBeVisible({ timeout: 60_000 });
  await expect(reviewPage.getByRole("heading", { name: /Fully enable varlen split KV/ })).toBeVisible();
});

test("opens a PR and renders GitHub-style file diffs", async ({ page }) => {
  await expect(page.getByRole("heading", { name: /Fully enable varlen split KV/ })).toBeVisible();
  await expect.poll(() => page.locator(".file").count()).toBeGreaterThanOrEqual(2);
  await openFirstFile(page);
  await expect(page.locator(".diff-row.added").first()).toBeVisible();
});

test("title refresh spins while refetching and updates pull request activity", async ({ page }) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  await page.route("**/api/pr/refresh", async (route) => {
    const response = await route.fetch();
    const review = await response.json() as { pr: Record<string, unknown> } & Record<string, unknown>;
    await gate;
    await route.fulfill({ response, json: { ...review, pr: { ...review.pr, state: "closed", merged: true } } });
  });

  const refresh = page.locator(".pr-header-title-row").getByRole("button", { name: "Refresh pull request", exact: true });
  await refresh.focus();
  await page.keyboard.press("Enter");
  await expect(refresh).toBeDisabled();
  await expect(refresh).toHaveAttribute("aria-busy", "true");
  await expect(refresh.locator("svg")).toHaveCSS("animation-name", "spinner-rotate");
  release();
  await expect(refresh).toBeEnabled();
  await expect(refresh).toHaveAttribute("aria-busy", "false");
  await expect(page.locator(".pr-header-strip .review-status")).toHaveText("Merged");
  await openTools(page);
  await expect(page.getByRole("menuitem", { name: "Refresh", exact: true })).toHaveCount(0);
});

test("opens PR description references on GitHub in new tabs", async ({ page, context }) => {
  const sourceResponse = await page.request.post("/api/pr/open", { data: { input: prUrl } });
  const sourceReview = await sourceResponse.json() as { pr: Record<string, unknown> } & Record<string, unknown>;
  const linkedPrUrl = "https://github.com/example/stack/pull/190596";
  await goHome(page);
  await page.route("**/api/pr/open", async (route) => {
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ ...sourceReview, pr: { ...sourceReview.pr, key: "github.com/example/stack#190596", url: linkedPrUrl, body: "Stack from ghstack (oldest at bottom):\n\n* #190594\n* [#190595](https://github.com/example/stack/pull/190595)\n* -> #190596" } }) });
  });
  await page.locator("input").first().fill(linkedPrUrl);
  await page.getByRole("button", { name: "Open", exact: true }).click();
  await expect(page.locator(".review-layout")).toBeVisible();
  await page.getByRole("button", { name: "Expand PR summary" }).click();

  for (const number of [190594, 190595]) {
    const url = `https://github.com/example/stack/pull/${number}`;
    await context.route(url, (route) => route.fulfill({ contentType: "text/html", body: `<title>PR ${number}</title>` }));
    const reference = page.getByRole("link", { name: `#${number}` });
    await expect(reference).toHaveAttribute("href", url);
    await expect(reference).toHaveAttribute("target", "_blank");
    const popupPromise = page.waitForEvent("popup");
    await reference.click();
    const popup = await popupPromise;
    await expect(popup).toHaveURL(url);
    await popup.close();
  }
});

test("shows GPU workspace MVP constraints for unsupported repos", async ({ page }) => {
  await openTools(page);
  await page.getByRole("menuitem", { name: "GPU workspace" }).click();
  const dialog = page.getByRole("dialog", { name: "GPU workspace" });
  await expect(dialog.getByText("1 GPU", { exact: true })).toBeVisible();
  await expect(dialog.getByText("no persistent disk", { exact: true })).toBeVisible();
  await expect(dialog.getByText("15m TTL", { exact: true })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Open GPU workspace" })).toBeDisabled();
  await expect(dialog.getByRole("button", { name: "Ask workspace agent" })).toHaveCount(0);
  await expect(dialog.getByText("only supports pytorch/pytorch PR checkouts")).toBeVisible();
});

test("closing the GPU workspace dialog keeps the workspace until it is explicitly deleted", async ({ page }) => {
  const deleteRequests: unknown[] = [];
  await page.route("**/api/gpu/workspaces/status", async (route) => {
    const data = await (await route.fetch()).json() as Record<string, unknown>;
    await route.fulfill({ json: { ...data, workspace: { id: "ws-1", uri: "gpu-dev://ws-1", prRef: "pull/2542/head", gpuType: "H100", gpuCount: 1, ttlHours: 0.25, command: "gpu-dev reserve", attachCommand: null, showCommand: null, sshHost: null, setupProfile: "default", setupCommand: "setup", setupScript: "", stdout: "", stderr: "", createdAt: new Date().toISOString() } } });
  });
  await page.route("**/api/gpu/workspaces/delete", async (route) => {
    deleteRequests.push(route.request().postDataJSON());
    await route.fulfill({ json: { ok: true } });
  });
  const dialog = page.getByRole("dialog", { name: "GPU workspace" });

  await openTools(page);
  await page.getByRole("menuitem", { name: "GPU workspace" }).click();
  await expect(dialog.getByText("Workspace ready")).toBeVisible();
  await expect(dialog).toContainText("Closing this dialog keeps the workspace");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await page.waitForTimeout(300);
  expect(deleteRequests).toEqual([]);

  await openTools(page);
  await page.getByRole("menuitem", { name: "GPU workspace" }).click();
  await dialog.getByRole("button", { name: "Delete workspace" }).click();
  await expect.poll(() => deleteRequests.length).toBe(1);
  await expect(dialog.getByText("Workspace ready")).toHaveCount(0);
});

test("expands neighboring context lines", async ({ page }) => {
  await openFirstFile(page);
  const firstFile = page.locator(".file").first();
  const before = await firstFile.locator(".diff-row").count();
  await firstFile.getByRole("button", { name: "Expand lines above" }).first().click();
  await expect.poll(() => firstFile.locator(".diff-row").count()).toBeGreaterThan(before);
  const below = firstFile.getByRole("button", { name: "Expand lines below" }).first();
  const last = below.locator("xpath=preceding-sibling::div[contains(@class,'diff-row')][1]");
  const oldLine = Number(await last.locator(".old-num").innerText());
  const newLine = Number(await last.locator(".new-num").innerText());
  expect(oldLine).not.toBe(newLine);
  await below.click();
  const expanded = firstFile.locator(`.expanded-context[data-line="${newLine + 1}"]`);
  await expect(expanded.locator(".old-num")).toHaveText(String(oldLine + 1));
});

test("uses a compact files toolbar and collapsible review panel", async ({ page }) => {
  const toolbar = page.locator(".files-toolbar");
  await expect(toolbar).toContainText("Files");
  await expect(page.locator(".side")).toHaveCount(0);

  await openFirstFile(page);
  const firstFile = page.locator(".file").first();
  const rows = firstFile.locator(".diff-row");
  await rows.nth(Math.min(30, await rows.count() - 1)).evaluate((row) => row.scrollIntoView({ block: "center" }));
  const stickyPositions = await page.evaluate(() => {
    const barRect = document.querySelector(".review-bar")!.getBoundingClientRect();
    const modeRect = document.querySelector(".review-mode-tabs")!.getBoundingClientRect();
    const fileHeaderRect = document.querySelector(".file .file-summary")!.getBoundingClientRect();
    return { barTop: barRect.top, barBottom: barRect.bottom, modeTop: modeRect.top, modeBottom: modeRect.bottom, fileHeaderTop: fileHeaderRect.top };
  });
  // The single review bar sticks at the top of the viewport with the mode tabs inside it.
  expect(stickyPositions.barTop).toBeLessThanOrEqual(1);
  expect(stickyPositions.modeTop).toBeGreaterThanOrEqual(stickyPositions.barTop);
  expect(stickyPositions.modeBottom).toBeLessThanOrEqual(stickyPositions.barBottom + 1);
  expect(stickyPositions.fileHeaderTop).toBeGreaterThanOrEqual(stickyPositions.barBottom - 1);
  await expect(firstFile.locator(".file-path")).toBeVisible();

  await toolbar.getByRole("button", { name: "Review changes" }).click();
  const side = page.locator(".side");
  await expect(side).toBeVisible();
  const resizeHandle = page.getByRole("separator", { name: "Resize side panel" });
  const resizeBox = await resizeHandle.boundingBox();
  if (resizeBox == null) throw new Error("Missing side panel resize handle");
  await page.mouse.move(resizeBox.x + resizeBox.width / 2, resizeBox.y + 100);
  await page.mouse.down();
  await page.mouse.move(resizeBox.x - 600, resizeBox.y + 100);
  await page.mouse.up();
  expect(await side.evaluate((element) => element.getBoundingClientRect().width)).toBeGreaterThan(720);
  await page.getByRole("button", { name: "Focus review panel" }).click();
  await expect(page.locator(".review-layout")).toHaveClass(/side-focused/);
  await expect(page.locator(".files")).toBeHidden();
  expect(await side.evaluate((element) => element.getBoundingClientRect().width)).toBeGreaterThan(900);
  await page.keyboard.press("Escape");
  await expect(page.locator(".review-layout")).not.toHaveClass(/side-focused/);
  await expect(page.locator(".files")).toBeVisible();
  // The Review tab is the form itself: no second "Start review" gate, and the actions stay pinned to the bottom with no drafts.
  await expect(page.getByPlaceholder("Overall review body")).toBeVisible();
  await expect(page.getByRole("button", { name: "Start review" })).toHaveCount(0);
  const actionsBox = await page.locator(".review-summary .review-actions").boundingBox();
  const sideBox = await side.boundingBox();
  if (actionsBox == null || sideBox == null) throw new Error("Missing review actions layout");
  expect(sideBox.y + sideBox.height - (actionsBox.y + actionsBox.height)).toBeLessThan(24);

  await page.getByRole("button", { name: "Hide review panel" }).click();
  await expect(page.locator(".side")).toHaveCount(0);
  await toolbar.getByRole("button", { name: /Pi review/ }).click();
  await expect(page.locator(".side")).toBeVisible();
  await expect(page.getByRole("region", { name: "Pi terminal session" })).toBeVisible();

  await toolbar.locator(".file-navigator > summary").click();
  await expect(toolbar.locator(".file-navigator-list")).toBeVisible();
});

test("the files navigator dismisses on Escape and outside clicks and keeps unviewed bullets neutral", async ({ page }) => {
  const navigator = page.locator(".files-toolbar .file-navigator");
  const list = navigator.locator(".file-navigator-list");
  await navigator.locator("> summary").click();
  await expect(list).toBeVisible();
  const colors = await navigator.locator("li:not(.viewed) .file-nav-check").first().evaluate((element) => {
    const probe = document.createElement("span");
    probe.style.color = "var(--success)";
    document.body.append(probe);
    const success = getComputedStyle(probe).color;
    probe.remove();
    return { bullet: getComputedStyle(element).color, success };
  });
  expect(colors.bullet).not.toBe(colors.success);

  await page.keyboard.press("Escape");
  await expect(list).toBeHidden();

  await navigator.locator("> summary").click();
  await expect(list).toBeVisible();
  await page.locator(".pr-header-title").click();
  await expect(list).toBeHidden();
});

test("keeps collapsed files attached to the header beside a tall side panel", async ({ page }) => {
  await page.setViewportSize({ width: 2000, height: 1000 });
  const files = page.locator(".file");
  for (let index = 0; index < await files.count(); index += 1) {
    const file = files.nth(index);
    if (await file.locator(".diff-row").count() > 0) await file.locator(".file-summary-left").click();
  }
  await openSideTab(page, "Review");

  const geometry = await page.evaluate(() => {
    const header = document.querySelector(".review-mode-tabs")!.getBoundingClientRect();
    const fileList = document.querySelector(".files")!.getBoundingClientRect();
    const side = document.querySelector(".side")!.getBoundingClientRect();
    return { contentGap: fileList.top - header.bottom, sideHeight: side.height };
  });
  expect(geometry.contentGap).toBeLessThanOrEqual(24);
  expect(geometry.sideHeight).toBeGreaterThan(800);
});

test("keeps the diff and files toolbar within a mobile viewport", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 667 });
  const toolbar = page.locator(".files-toolbar");
  await expect(toolbar).toBeVisible();
  expect(await toolbar.evaluate((element) => element.getBoundingClientRect().right)).toBeLessThanOrEqual(await page.evaluate(() => window.innerWidth));
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  await expect(toolbar.getByRole("button", { name: /^View/ })).toBeInViewport();
  await expect(toolbar.getByRole("button", { name: "Review changes" })).toBeInViewport();
  await toolbar.getByRole("button", { name: /^View/ }).click();
  await expect(page.getByRole("menuitem", { name: "Split view" })).toBeVisible();
  await page.keyboard.press("Escape");
  expect((await page.locator(".file").first().boundingBox())?.width).toBeLessThanOrEqual(359);
});

test("keeps compact Review actions separate on mobile", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openSideTab(page, "Review");
  await page.locator(".github-draft-review > summary").click();
  const actions = page.locator(".github-draft-review-actions button");
  await expect(actions).toHaveCount(3);
  for (let index = 0; index < await actions.count(); index += 1) {
    const bounds = await actions.nth(index).boundingBox();
    if (bounds == null) throw new Error("Missing private GitHub review action");
    expect(bounds.x).toBeGreaterThanOrEqual(0);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(390);
  }
  const pull = await actions.nth(1).boundingBox();
  const copy = await actions.nth(2).boundingBox();
  if (pull == null || copy == null) throw new Error("Missing secondary private GitHub review actions");
  expect(pull.x + pull.width).toBeLessThanOrEqual(copy.x);

  await page.getByRole("button", { name: "Focus review panel" }).click();
  const focusedSide = await page.locator(".side").boundingBox();
  if (focusedSide == null) throw new Error("Missing focused mobile Review panel");
  expect(focusedSide.x + focusedSide.width).toBeLessThanOrEqual(382);
});

test("keeps tablet Review controls reachable through panel scrolling", async ({ page }) => {
  // Short enough that the form overflows the panel, so reaching Publish needs the panel to scroll.
  await page.setViewportSize({ width: 768, height: 520 });
  await openReviewForm(page);
  await page.getByPlaceholder("Overall review body").fill("tablet review");
  const reviewPanel = page.locator(".review-tab-panel");
  await page.getByRole("button", { name: "Publish to GitHub" }).scrollIntoViewIfNeeded();
  await expect(page.getByRole("button", { name: "Publish to GitHub" })).toBeInViewport();
  expect(await reviewPanel.evaluate((element) => getComputedStyle(element).overflowY)).toBe("auto");
  expect(await reviewPanel.evaluate((element) => element.scrollHeight)).toBeGreaterThan(await reviewPanel.evaluate((element) => element.clientHeight));
});

test("caps focused Comments content on ultrawide screens", async ({ page }) => {
  await page.setViewportSize({ width: 4800, height: 1800 });
  await openSideTab(page, "Comments");
  await page.getByRole("button", { name: "Focus review panel" }).click();
  const comments = await page.locator(".comments-tab-panel > .panel").boundingBox();
  if (comments == null) throw new Error("Missing focused Comments panel");
  expect(comments.width).toBeLessThanOrEqual(1100);
  expect(comments.x).toBeGreaterThan(1500);
});

test("unfinished local comment survives folding its file", async ({ page }) => {
  const row = (await openFileWithAddedRows(page, 1)).first();
  const file = page.locator(".file").filter({ has: page.locator(".file-path", { hasText: (await row.getAttribute("data-path"))! }) });
  await row.press("Enter");
  const editor = file.getByRole("textbox", { name: "Review comment" });
  await editor.fill("Unfinished local note");
  await file.locator(".file-summary-left").click();
  await file.locator(".file-summary-left").click();
  // Clicking outside the thread (the file header) folds the unfinished comment into its marker.
  await expect(editor).toHaveCount(0);
  await file.getByRole("button", { name: /^Comment ·/ }).click();
  await expect(editor).toHaveValue("Unfinished local note");
});

/** Reopen the PR as a fresh page load does, and wait for its diff. */
async function reloadReview(page: Page) {
  await page.reload();
  await expect(page.locator(".review-layout")).toBeVisible({ timeout: 60_000 });
}

/** Choose an unsent comment from the review bar's list. */
async function revealUnsent(page: Page, name: RegExp) {
  await page.getByRole("button", { name: /^Unsent \d+$/ }).click();
  await page.getByRole("menuitem", { name }).click();
}

test("unsent line and range comments come back after Home, a reload and in a new tab", async ({ page, context }) => {
  const rows = await openFileWithAddedRows(page, 3);
  const path = await rows.first().getAttribute("data-path");
  const lines = await Promise.all([0, 1, 2].map((index) => rows.nth(index).getAttribute("data-line")));
  const editor = page.getByRole("textbox", { name: "Review comment" });
  await rows.first().click();
  await editor.fill("Unsent line comment");
  await rows.nth(1).click({ position: { x: 5, y: 5 } });
  await rows.nth(2).click({ modifiers: ["Shift"], position: { x: 5, y: 5 } });
  await editor.fill("Unsent range comment");

  async function expectBoth(target: Page) {
    const box = target.getByRole("textbox", { name: "Review comment" });
    await expect(target.getByRole("button", { name: "Unsent 2" })).toBeInViewport();
    await revealUnsent(target, new RegExp(`${path}:${lines[0]} ?Unsent line comment`));
    await expect(box).toHaveValue("Unsent line comment");
    await expect(box).toBeInViewport();
    await revealUnsent(target, new RegExp(`${path}:${lines[1]}-${lines[2]} ?Unsent range comment`));
    await expect(box).toHaveValue("Unsent range comment");
    await expect(box).toBeInViewport();
  }
  await page.getByRole("link", { name: "Home" }).click();
  await expect(page.locator(".review-layout")).toHaveCount(0);
  await page.goBack();
  await expectBoth(page);
  await page.goto(`/#/review?pr=${encodeURIComponent(prUrl)}`);
  await reloadReview(page);
  await expectBoth(page);
  const url = page.url();
  await page.goto("about:blank");
  const reopened = await context.newPage();
  await reopened.goto(url);
  await expect(reopened.locator(".review-layout")).toBeVisible({ timeout: 60_000 });
  await expectBoth(reopened);
});

test("a reload while writing a comment returns to its open box", async ({ page }) => {
  const rows = await openFileWithAddedRows(page, 1);
  await rows.last().click();
  const editor = page.getByRole("textbox", { name: "Review comment" });
  await editor.pressSequentially("Half a sent");
  await reloadReview(page);
  await expect(editor).toHaveValue("Half a sent");
  await expect(editor).toBeInViewport();
  for (const width of [776, 390]) {
    await page.setViewportSize({ width, height: 800 });
    await expect(page.getByRole("button", { name: "Unsent 1" })).toBeInViewport({ ratio: 1 });
  }
});

test("an unsent comment that was added or discarded does not come back", async ({ page }) => {
  const rows = await openFileWithAddedRows(page, 2);
  const editor = page.getByRole("textbox", { name: "Review comment" });
  await rows.first().click();
  await editor.fill("Added comment");
  await page.getByRole("button", { name: "Add draft comment" }).click();
  await rows.nth(1).click();
  await editor.fill("Discarded comment");
  await expect(page.getByRole("button", { name: "Unsent 1" })).toBeVisible();
  await page.locator(".local-thread").getByRole("button", { name: "Discard comment" }).click();
  await expect(page.getByRole("button", { name: /^Unsent/ })).toHaveCount(0);
  await page.waitForTimeout(500); // The added draft reaches the server by autosave.
  await reloadReview(page);
  await expect(page.locator(".files .draft-card")).toContainText("Added comment");
  await expect(page.getByRole("button", { name: /^Unsent/ })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /^Comment ·/ })).toHaveCount(0);
});

test("copied feedback and a submitted review leave an unsent comment out and in place", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]).catch(() => undefined); // WebKit knows neither name.
  await mockNativeTerminal(page);
  const rows = await openFileWithAddedRows(page, 1);
  await rows.first().click();
  await page.getByRole("textbox", { name: "Review comment" }).fill("Not ready to share");
  await openReviewForm(page);
  await page.getByPlaceholder("Overall review body").fill("Looks fine");
  const submits: string[] = [];
  await page.route("**/api/review/submit", async (route) => {
    submits.push(route.request().postData() ?? "");
    await route.fulfill({ json: { result: { ok: true }, pr: null } });
  });
  await page.route("**/api/review/archive", (route) => route.fulfill({ json: { memory: null } }));
  const prompt = page.waitForRequest((request) => request.url().endsWith("/api/pi/prompt") && request.postDataJSON().mode === "review-feedback");
  await page.locator(".review-summary").getByRole("button", { name: /^Copy feedback/ }).click();
  expect((await prompt).postData()).not.toContain("Not ready to share");
  await expect(page.getByPlaceholder("Overall review body")).toHaveValue("");
  await page.getByPlaceholder("Overall review body").fill("Looks fine");
  await page.getByRole("button", { name: "Publish to GitHub" }).click();
  await expect(page.locator(".side")).toContainText("Review published to GitHub.");
  expect(submits).toHaveLength(1);
  expect(submits[0]).toContain("Looks fine");
  expect(submits[0]).not.toContain("Not ready to share");
  await expect(page.getByRole("button", { name: "Unsent 1" })).toBeVisible();
});

test("an unsent comment follows its line through new commits and is kept when the line is gone", async ({ page }) => {
  // One small file whose patch the test controls, as new commits would change it.
  let patchLines = ["one", "two", "three"];
  let headSha = openedPr!.headSha;
  await page.route("**/api/pr/{open,activity,refresh}", async (route) => {
    const data = await (await route.fetch({ url: route.request().url().replace("/refresh", "/activity") })).json();
    const file = { ...data.files[0], filename: "moved.py", status: "added", generated: false, additions: patchLines.length, deletions: 0, patch: [`@@ -0,0 +1,${patchLines.length} @@`, ...patchLines.map((line) => `+${line}`)].join("\n") };
    await route.fulfill({ json: { ...data, pr: { ...data.pr, headSha }, files: [file], fileReviews: [] } });
  });
  await reloadReview(page);
  const row = (line: number) => page.locator(`.diff-row[data-path="moved.py"][data-line="${line}"]`);
  const editor = page.getByRole("textbox", { name: "Review comment" });
  await row(2).click();
  await editor.fill("About two");

  patchLines = ["new", "one", "two", "three"];
  headSha = "a".repeat(40);
  await page.getByRole("button", { name: "Refresh pull request" }).click();
  await expect(row(4)).toBeVisible();
  await expect(page.getByRole("button", { name: "Comment · moved.py:3" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Comment · moved.py:2" })).toHaveCount(0);
  await row(3).click();
  await expect(editor).toHaveValue("About two");

  patchLines = ["new", "one", "three"];
  headSha = "b".repeat(40);
  await page.goto(`/#/review?pr=${encodeURIComponent(prUrl)}`);
  await reloadReview(page);
  const unplaced = page.getByRole("region", { name: "Unsent comments without a line" });
  await expect(unplaced).toContainText("About two");
  await expect(unplaced).toContainText("moved.py:2");
  await revealUnsent(page, /moved.py:2/);
  await expect(unplaced).toBeInViewport();
  await unplaced.getByRole("button", { name: "Discard" }).click();
  await expect(unplaced).toHaveCount(0);
  await reloadReview(page);
  await expect(page.getByRole("button", { name: /^Unsent/ })).toHaveCount(0);
});

test("two tabs on one PR keep each other's unsent comments and agree when one is added", async ({ page, context }) => {
  const other = await context.newPage();
  await other.goto(`/#/review?pr=${encodeURIComponent(prUrl)}`);
  await expect(other.locator(".review-layout")).toBeVisible({ timeout: 60_000 });
  const rows = await openFileWithAddedRows(page, 2);
  const otherRows = await openFileWithAddedRows(other, 2);
  const editor = page.getByRole("textbox", { name: "Review comment" });
  const otherEditor = other.getByRole("textbox", { name: "Review comment" });
  await rows.first().click();
  await editor.fill("From the first tab");
  await otherRows.nth(1).click();
  await otherEditor.fill("From the second tab");
  await expect(page.getByRole("button", { name: "Unsent 2" })).toBeVisible();
  await expect(other.getByRole("button", { name: "Unsent 2" })).toBeVisible();

  await otherRows.first().click();
  await expect(otherEditor).toHaveValue("From the first tab");
  await otherEditor.fill("Finished in the second tab");
  await expect(editor).toHaveValue("Finished in the second tab");
  // News of an earlier change can arrive after newer typing here, and must not undo it.
  await page.evaluate(() => {
    const key = Object.keys(localStorage).find((name) => localStorage.getItem(name)?.includes("Finished in the second tab"));
    window.dispatchEvent(new StorageEvent("storage", { key, newValue: null }));
  });
  await expect(editor).toHaveValue("Finished in the second tab");
  await other.getByRole("button", { name: "Add draft comment" }).click();
  await expect(page.getByRole("button", { name: "Unsent 1" })).toBeVisible();
  await expect(editor).toHaveValue("");
  await page.goto(`/#/review?pr=${encodeURIComponent(prUrl)}`);
  await reloadReview(page);
  await revealUnsent(page, /From the second tab/);
  await expect(editor).toHaveValue("From the second tab");
  await expect(page.getByRole("button", { name: "Unsent 1" })).toBeVisible();
});

test("an unsent reply and comment edit come back after a reload", async ({ page }) => {
  await loadSameLineThreads(page);
  const threads = page.locator(".inline-thread.existing");
  const reply = threads.first().getByRole("textbox", { name: "Reply to thread" });
  const edit = threads.nth(1).getByRole("textbox", { name: "Edit comment" });
  await threads.first().getByRole("button", { name: "Reply…" }).click();
  await reply.fill("Unsent reply");
  await threads.nth(1).getByRole("button", { name: "Edit", exact: true }).click();
  // An opened but unchanged edit holds nothing of the user's.
  await expect(page.getByRole("button", { name: "Unsent 1" })).toBeVisible();
  await edit.fill("Unsent edit");
  await reloadReview(page);
  await expect(reply).toHaveValue("Unsent reply");
  await expect(edit).toHaveValue("Unsent edit");
  await revealUnsent(page, /^Edit ·/);
  await expect(edit).toBeInViewport();
  await threads.nth(1).getByRole("button", { name: "Cancel" }).click();
  await threads.first().getByRole("button", { name: "Cancel" }).click();
  await reloadReview(page);
  await expect(threads).toHaveCount(3);
  await expect(reply.or(edit)).toHaveCount(0);
  await expect(page.getByRole("button", { name: /^Unsent/ })).toHaveCount(0);
});

test("a summary, a new draft and an edited draft the server never got survive a reload and Home", async ({ page }) => {
  const rows = await openFileWithAddedRows(page, 2);
  const [path, line] = [await rows.first().getAttribute("data-path"), Number(await rows.first().getAttribute("data-line"))];
  await page.request.post("/api/draft-review/save", { data: { prKey: openedPr!.key, headSha: openedPr!.headSha, event: "COMMENT", body: "", comments: [{ id: "saved", path, line, side: "RIGHT", body: "Saved draft" }] } });
  await reloadReview(page);
  const cards = page.locator(".files .draft-card");
  const summary = page.getByPlaceholder("Overall review body");
  await expect(cards).toHaveText([/Saved draft/]);
  // As when the page goes away before its autosave, or while the server is down.
  await page.route("**/api/draft-review/save", (route) => route.abort());
  await cards.getByRole("button", { name: "Edit draft" }).click();
  await page.getByRole("textbox", { name: "Edit draft comment" }).fill("Edited draft");
  await rows.nth(1).click();
  await page.getByRole("textbox", { name: "Review comment" }).fill("New draft");
  await page.getByRole("button", { name: "Add draft comment" }).click();
  await openReviewForm(page);
  await summary.fill("Typed just before the reload");
  await reloadReview(page);
  await expect(cards).toHaveText([/Edited draft/, /New draft/]);
  await openReviewForm(page);
  await expect(summary).toHaveValue("Typed just before the reload");
  await summary.fill("Typed just before Home");
  await page.getByRole("link", { name: "Home" }).click();
  await page.unroute("**/api/draft-review/save");
  await page.goBack();
  await expect(page.locator(".review-layout")).toBeVisible();
  const stored = async () => (await (await page.request.post("/api/draft-review/get", { data: { prKey: openedPr!.key } })).json()).draftReview as { body: string; comments: { body: string }[] };
  await expect.poll(async () => (await stored()).body).toBe("Typed just before Home");
  expect((await stored()).comments.map(({ body }) => body)).toEqual(["Edited draft", "New draft"]);
  // Once saved, the browser's copy must not override what happens elsewhere.
  await expect.poll(() => page.evaluate(() => Object.keys(localStorage).filter((name) => name.startsWith("pi-review-unsent:")))).toEqual([]);
});

test("following a line link within the PR keeps the marker of an unsent comment", async ({ page }) => {
  const rows = await openFileWithAddedRows(page, 2);
  const [path, line, linked] = [await rows.first().getAttribute("data-path"), await rows.first().getAttribute("data-line"), await rows.nth(1).getAttribute("data-line")];
  await rows.first().click();
  await page.getByRole("textbox", { name: "Review comment" }).fill("Before the link");
  await page.evaluate((hash) => { window.location.hash = hash; }, `#/review?pr=${encodeURIComponent(prUrl)}&file=${encodeURIComponent(path!)}&lines=R${linked}`);
  await page.getByRole("button", { name: `Comment · ${path}:${line}` }).click();
  await expect(page.getByRole("textbox", { name: "Review comment" })).toHaveValue("Before the link");
});

test("commenting works when the browser refuses to store unsent text, and says so", async ({ page }) => {
  await page.addInitScript(() => {
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (name: string, value: string) {
      if (name.startsWith("pi-review-unsent:")) throw new DOMException("Quota exceeded", "QuotaExceededError");
      setItem.call(this, name, value);
    };
  });
  await reloadReview(page);
  const rows = await openFileWithAddedRows(page, 1);
  await rows.first().click();
  const editor = page.getByRole("textbox", { name: "Review comment" });
  await editor.fill("Only in this page");
  await page.getByRole("link", { name: "Home" }).click();
  await page.goBack();
  await page.getByRole("button", { name: "Unsent 1" }).click();
  await expect(page.getByRole("alert")).toContainText("could not store");
  await page.getByRole("menuitem", { name: /Only in this page/ }).click();
  await expect(editor).toHaveValue("Only in this page");
  await page.getByRole("button", { name: "Add draft comment" }).click();
  await expect(page.locator(".files .draft-card")).toContainText("Only in this page");
});

test("added and removed rows distinguish the same line number by name", async ({ page }) => {
  await openFirstFile(page);
  const rows = page.locator(".file").first().locator(".diff-row");
  const added = rows.and(page.locator(".added")).first();
  const line = await added.getAttribute("data-line");
  const removed = rows.and(page.locator(`.removed[data-line="${line}"]`));
  await expect(removed).toHaveAccessibleName(/removed/i);
  await expect(added).toHaveAccessibleName(/added/i);
});

test("opens a line comment from the keyboard", async ({ page }) => {
  const row = (await openFileWithAddedRows(page, 1)).first();
  await row.focus();
  await expect(row).toBeFocused();
  await page.keyboard.press("Enter");
  const thread = page.locator(".inline-thread.local-thread");
  await expect(thread).toBeVisible();
  await expect(thread.getByRole("textbox", { name: "Review comment" })).toBeFocused();
  await expect(thread.locator(".pi-native-terminal.compact")).toHaveCount(0);
});

test("creates, edits, and removes draft comments", async ({ page }) => {
  const row = (await openFileWithAddedRows(page, 1)).first();
  const path = await row.getAttribute("data-path");
  const line = Number.parseInt(await row.getAttribute("data-line") ?? "", 10);
  if (path == null || !Number.isInteger(line)) throw new Error("Missing draft target");
  await loadDraftReview(page, [{ id: "editable-draft", path, line, side: "RIGHT", body: "first draft" }]);
  await openSideTab(page, "Review");

  await expect(page.locator(".review-summary .draft-card").first()).toContainText("first draft");
  await page.getByLabel("Edit draft").first().click();
  await page.locator(".draft-card textarea").first().fill("edited draft");
  await expect(page.locator(".review-summary .draft-card").first()).toContainText("edited draft");

  await page.locator(".inline-thread.draft .draft-card").getByLabel("Done editing").click();
  // Editing from the side panel opens one editor there, not a second one in the diff.
  await page.locator(".review-summary .draft-card").first().getByLabel("Edit draft").click();
  await expect(page.getByRole("textbox", { name: "Edit draft comment" })).toHaveCount(1);
  await expect(page.locator(".review-summary").getByRole("textbox", { name: "Edit draft comment" })).toBeFocused();

  await page.locator(".review-summary .draft-card").first().getByLabel("Remove draft").click();
  await expect(page.locator(".review-summary .draft-card")).toHaveCount(0);
});

test("updates the URL to a shareable line link and restores it on load", async ({ page }) => {
  const row = (await openFileWithAddedRows(page, 1)).first();
  const path = await row.getAttribute("data-path");
  const line = Number.parseInt(await row.getAttribute("data-line") ?? "", 10);
  if (path == null || !Number.isInteger(line)) throw new Error("Missing diff target");
  await row.click();
  await expect.poll(() => page.evaluate(() => window.location.hash)).toContain(`file=${encodeURIComponent(path)}`);
  await expect.poll(() => page.evaluate(() => window.location.hash)).toContain(`lines=R${line}`);

  // A fresh load of the shared link re-selects the same line and scrolls it into view.
  await page.reload();
  await expect(page.locator(".review-layout")).toBeVisible({ timeout: 60_000 });
  const selected = page.locator(`.diff-row[data-path="${path}"][data-line="${line}"][data-side="RIGHT"]`);
  await expect(selected).toHaveClass(/selected/, { timeout: 15_000 });
  await expect(selected).toBeInViewport();
});

test("pulls private GitHub comments and copies an agent handoff", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const row = (await openFileWithAddedRows(page, 1)).first();
  const path = await row.getAttribute("data-path");
  const line = Number(await row.getAttribute("data-line"));
  if (path == null || !Number.isFinite(line)) throw new Error("Missing diff target");
  const githubReview = { id: "pending-review", body: "", updatedAt: "now", comments: [{ id: "private-comment", path, line, startLine: null, subjectType: "LINE", body: "send this private note to the coding agent", url: "https://github.com/comment" }] };
  await page.route("**/api/github-draft-review/pull", async (route) => {
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ review: githubReview }) });
  });

  await openSideTab(page, "Review");
  await page.locator(".github-draft-review > summary").click();
  await page.getByRole("button", { name: "Pull GitHub private drafts" }).click();

  await expect(page.locator(".github-draft-card")).toContainText(`${path}:${line}`);
  await expect(page.locator(".github-draft-card")).toContainText("send this private note to the coding agent");
  await page.getByRole("button", { name: "Copy agent handoff" }).click();
  await expect(page.getByRole("button", { name: "Copied agent handoff" })).toBeVisible();
  const text = await page.evaluate(() => navigator.clipboard.readText());
  expect(text).toContain("private GitHub review drafts");
  expect(text).toContain("I am the reviewer who authored these private drafts");
  expect(text).toContain("Task: Implement each valid requested change");
  expect(text).toContain("do not mark them as needing replies");
  expect(text).toContain(`${path}:${line}`);
  expect(text).toContain("send this private note to the coding agent");
});

test("moves local drafts into a private GitHub review", async ({ page }) => {
  const row = (await openFileWithAddedRows(page, 1)).first();
  const path = await row.getAttribute("data-path");
  const line = Number(await row.getAttribute("data-line"));
  if (path == null || !Number.isFinite(line)) throw new Error("Missing diff target");
  await loadDraftReview(page, [{ id: "private-draft", path, line, side: "RIGHT", body: "keep this private" }]);
  const githubReview = { id: "pending-review", body: "", updatedAt: "now", comments: [{ id: "private-comment", path, line, startLine: null, subjectType: "LINE", body: "keep this private", url: "https://github.com/comment" }] };
  let requestBody: unknown;
  await page.route("**/api/github-draft-review/comments", async (route) => {
    requestBody = route.request().postDataJSON();
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ review: githubReview }) });
  });

  await openSideTab(page, "Review");
  await page.locator(".github-draft-review > summary").click();
  await page.getByRole("button", { name: "Move 1 local draft to GitHub privately" }).click();

  expect(requestBody).toEqual({ prUrl, comments: [{ path, line, side: "RIGHT", body: "keep this private" }] });
  await expect(page.locator(".review-draft-list .draft-card")).toHaveCount(0);
  await expect(page.locator(".github-draft-card")).toContainText("keep this private");
  await expect(page.getByRole("button", { name: "No local drafts to move" })).toBeDisabled();
});

test("shows private GitHub draft pull failures in the Review panel", async ({ page }) => {
  await page.route("**/api/github-draft-review/pull", async (route) => {
    await route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "GitHub unavailable" }) });
  });

  await openSideTab(page, "Review");
  await page.locator(".github-draft-review > summary").click();
  await page.getByRole("button", { name: "Pull GitHub private drafts" }).click();

  await expect(page.locator(".github-draft-review").getByRole("alert")).toContainText("GitHub draft failed: GitHub unavailable");
});

test("copies individual inline drafts, including edits, and reports clipboard failures", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const row = (await openFileWithAddedRows(page, 1)).first();
  const path = await row.getAttribute("data-path");
  const line = Number(await row.getAttribute("data-line"));
  if (path == null || !Number.isInteger(line)) throw new Error("Missing draft target");
  const body = "Keep **this Markdown**.\n\nOnly this comment.";
  await loadDraftReview(page, [{ id: "single-copy", path, line, side: "RIGHT", body }]);
  const draft = page.locator(".inline-thread.draft .draft-card");
  await draft.getByRole("button", { name: "Copy draft comment", exact: true }).click();
  await expect(draft.getByRole("button", { name: "Copied draft comment", exact: true })).toBeVisible();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(body);
  await draft.getByRole("button", { name: "Edit draft", exact: true }).click();
  await draft.getByRole("textbox", { name: "Edit draft comment" }).fill("Updated `comment`.");
  await draft.getByRole("button", { name: "Copy draft comment", exact: true }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe("Updated `comment`.");
  await page.evaluate(() => { Object.defineProperty(navigator.clipboard, "writeText", { configurable: true, value: async () => { throw new Error("Clipboard denied"); } }); document.execCommand = () => false; });
  await draft.getByRole("button", { name: "Copy draft comment", exact: true }).click();
  await expect(draft.getByRole("alert")).toContainText("Clipboard access failed");
  await expect(draft.getByRole("textbox", { name: "Edit draft comment" })).toHaveValue("Updated `comment`.");
});

test("copies all draft comments with diff context", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const row = (await openFileWithAddedRows(page, 1)).first();
  const path = await row.getAttribute("data-path");
  const line = Number.parseInt(await row.getAttribute("data-line") ?? "", 10);
  if (path == null || !Number.isInteger(line)) throw new Error("Missing draft target");
  await loadDraftReview(page, [{ id: "handoff-draft", path, line, side: "RIGHT", body: "send this to another agent" }]);
  await openSideTab(page, "Review");
  await page.getByRole("button", { name: "More review actions" }).click();
  await page.getByRole("menuitem", { name: "Copy draft context" }).click();

  await page.getByRole("button", { name: "More review actions" }).click();
  await expect(page.getByRole("menuitem", { name: "Copied draft context" })).toBeVisible();
  const text = await page.evaluate(() => navigator.clipboard.readText());
  expect(text).toContain("# PR review draft context");
  expect(text).toContain("send this to another agent");
  expect(text).toContain("Diff hunk context:\n```diff\n@@");
});

test("shows local draft save failures and retries them", async ({ page }) => {
  let saves = 0;
  await page.route("**/api/draft-review/save", async (route) => {
    saves += 1;
    if (saves === 1) {
      await route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "disk full" }) });
      return;
    }
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ draftReview: { prKey: openedPr!.key, headSha: openedPr!.headSha, event: "COMMENT", body: "keep this", comments: [], updatedAt: "now" } }) });
  });

  await openReviewForm(page);
  await page.getByPlaceholder("Overall review body").fill("keep this");
  await expect(page.locator(".draft-save-status.is-error")).toContainText("Not saved: disk full");
  await page.getByRole("button", { name: "Retry" }).click();
  await expect(page.locator(".draft-save-status.is-saved")).toContainText("Saved locally");
});

test("failed draft saves do not pile up in the browser's storage", async ({ page }) => {
  let failures = 0;
  await page.route("**/api/draft-review/save", async (route) => {
    failures += 1;
    await (failures % 2 === 0 ? route.abort() : route.fulfill({ status: 500, json: { error: "disk full" } }));
  });
  const stored = () => page.evaluate(() => Object.keys(localStorage).filter((name) => name.startsWith("pi-review-unsent:drafts:")).map((name) => localStorage.getItem(name)!.length));
  await openReviewForm(page);
  const summary = page.getByPlaceholder("Overall review body");
  const text = "A summary the server refuses. ".repeat(20);
  await summary.fill(text);
  await expect.poll(() => failures).toBe(1);
  await expect(page.locator(".draft-save-status.is-error")).toBeVisible();
  const [first] = await stored();
  for (let attempt = 2; attempt <= 6; attempt += 1) {
    await summary.press("End");
    await summary.press("x");
    await expect.poll(() => failures).toBe(attempt);
    await expect(page.locator(".draft-save-status.is-error")).toBeVisible();
  }
  expect((await stored())[0]).toBeLessThan(first + 100);
  await page.unroute("**/api/draft-review/save");
  await page.getByRole("button", { name: "Retry" }).click();
  await expect(page.locator(".draft-save-status.is-saved")).toBeVisible();
  const { draftReview } = await (await page.request.post("/api/draft-review/get", { data: { prKey: openedPr!.key } })).json();
  expect(draftReview.body).toBe(`${text}xxxxx`);
  expect(await stored()).toEqual([]);
});

test("supports multiline draft ranges", async ({ page }) => {
  const rows = await openFileWithAddedRows(page, 4);
  await rows.nth(0).scrollIntoViewIfNeeded();
  const firstLine = await rows.nth(0).getAttribute("data-line");
  const lastLine = await rows.nth(3).getAttribute("data-line");
  const start = await rows.nth(0).boundingBox();
  const end = await rows.nth(3).boundingBox();
  if (firstLine == null || lastLine == null || start == null || end == null) throw new Error("Missing drag row targets");
  await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2);
  await page.mouse.down();
  await page.mouse.move(end.x + end.width / 2, end.y + end.height / 2, { steps: 8 });
  await page.mouse.up();
  const path = await rows.nth(3).getAttribute("data-path");
  if (path == null) throw new Error("Missing range path");
  await loadDraftReview(page, [{ id: "range-draft", path, line: Number.parseInt(lastLine, 10), startLine: Number.parseInt(firstLine, 10), side: "RIGHT", body: "range draft" }]);

  await openSideTab(page, "Review");
  await expect(page.locator(".review-summary .draft-card", { hasText: "range draft" })).toContainText(`${firstLine}-${lastLine}`);
  await expect(page.getByRole("button", { name: /Publish to GitHub/ })).toBeEnabled();
});

test("keeps submit visible while many draft comments scroll", async ({ page }) => {
  const row = (await openFileWithAddedRows(page, 1)).first();
  const path = await row.getAttribute("data-path");
  const line = await row.getAttribute("data-line");
  if (openedPr == null || path == null || line == null) throw new Error("Missing draft review target");
  await page.request.post("/api/draft-review/save", { data: {
    prKey: openedPr.key,
    headSha: openedPr.headSha,
    event: "COMMENT",
    body: "",
    comments: Array.from({ length: 12 }, (_, index) => ({ id: `scroll-draft-${index}`, path, line: Number.parseInt(line, 10), side: "RIGHT", body: `Draft comment ${index + 1} with enough text to occupy space in the review panel.` })),
  } });

  await page.reload();
  await expect(page.locator(".review-layout")).toBeVisible({ timeout: 60_000 });
  await openSideTab(page, "Review");

  await expect(page.getByRole("button", { name: "Publish to GitHub (12)" })).toBeInViewport();
  await expect(page.locator(".review-draft-list")).toHaveJSProperty("scrollTop", 0);
  expect(await page.locator(".review-draft-list").evaluate((list) => list.scrollHeight > list.clientHeight)).toBe(true);
});

test("keeps draft cards compact in the focused Review panel", async ({ page }) => {
  const row = (await openFileWithAddedRows(page, 1)).first();
  const path = await row.getAttribute("data-path");
  const line = await row.getAttribute("data-line");
  if (openedPr == null || path == null || line == null) throw new Error("Missing draft review target");
  await page.request.post("/api/draft-review/save", { data: {
    prKey: openedPr.key,
    headSha: openedPr.headSha,
    event: "COMMENT",
    body: "",
    comments: Array.from({ length: 4 }, (_, index) => ({ id: `compact-draft-${index}`, path, line: Number.parseInt(line, 10), side: "RIGHT", body: `Compact draft comment ${index + 1}.` })),
  } });

  await page.setViewportSize({ width: 1600, height: 1200 });
  await page.reload();
  await expect(page.locator(".review-layout")).toBeVisible({ timeout: 60_000 });
  await openSideTab(page, "Review");
  await page.getByRole("button", { name: "Focus review panel" }).click();

  const summaryBox = await page.locator(".review-summary").boundingBox();
  const cardHeights = await page.locator(".review-draft-list .draft-card").evaluateAll((cards) => cards.map((card) => card.getBoundingClientRect().height));
  if (summaryBox == null) throw new Error("Missing focused Review panel");
  expect(summaryBox.width).toBeLessThanOrEqual(1100);
  expect(Math.max(...cardHeights)).toBeLessThan(100);
  await expect(page.getByRole("button", { name: "Publish to GitHub (4)" })).toBeInViewport();
});

test("keeps review submission reachable on a short mobile viewport", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 480 });
  await openReviewForm(page);
  await page.getByPlaceholder("Overall review body").fill("mobile review");

  await expect(page.getByRole("button", { name: "Publish to GitHub" })).toBeInViewport();
  const sideBox = await page.locator(".side").boundingBox();
  expect(sideBox?.y).toBeLessThanOrEqual(8);
  expect((sideBox?.y ?? 0) + (sideBox?.height ?? 0)).toBeLessThanOrEqual(480);
});

test("publishes an approval without requiring comments", async ({ page }) => {
  let submitPayload: Record<string, unknown> | null = null;
  await page.route("**/api/review/submit", async (route) => {
    submitPayload = route.request().postDataJSON() as Record<string, unknown>;
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ result: { ok: true } }) });
  });

  await openReviewForm(page);
  await page.locator(".review-event").selectOption("APPROVE");
  const approve = page.getByRole("button", { name: "Approve on GitHub" });
  await expect(approve).toBeEnabled();
  await approve.click();

  await expect(page.locator(".side")).toContainText("Review published to GitHub.");
  expect(submitPayload?.event).toBe("APPROVE");
  expect(submitPayload?.body).toBe("");
  expect(submitPayload?.comments).toEqual([]);
});

test("archives local drafts without publishing them", async ({ page }) => {
  const row = (await openFileWithAddedRows(page, 1)).first();
  const path = await row.getAttribute("data-path");
  const line = Number.parseInt(await row.getAttribute("data-line") ?? "", 10);
  if (path == null || !Number.isInteger(line)) throw new Error("Missing archive target");
  await loadDraftReview(page, [{ id: "archive-draft", path, line, side: "RIGHT", body: "Keep this review local." }]);
  let archivePayload: Record<string, unknown> | null = null;
  await page.route("**/api/review/archive", async (route) => {
    archivePayload = route.request().postDataJSON() as Record<string, unknown>;
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ memory: { id: "archive", prKey: openedPr!.key, headSha: openedPr!.headSha, event: "COMMENT", body: "", comments: [], disposition: "archived", createdAt: "now" } }) });
  });

  await openSideTab(page, "Review");
  await page.getByRole("button", { name: "More review actions" }).click();
  const actionMenu = page.locator(".action-menu-popover");
  await expect(actionMenu).toBeVisible();
  expect(await actionMenu.evaluate((menu) => getComputedStyle(menu).backgroundColor)).not.toBe("rgba(0, 0, 0, 0)");
  await page.getByRole("menuitem", { name: "Archive locally" }).click();

  await expect(page.locator(".side")).toContainText("Review archived locally.");
  await expect(page.locator(".review-summary .draft-card")).toHaveCount(0);
  expect(archivePayload?.event).toBe("COMMENT");
  expect((archivePayload?.comments as unknown[] | undefined)?.length).toBe(1);
});

test("going Home while a review is being published does not bring it back", async ({ page }) => {
  let publish!: () => void;
  const answered = new Promise<void>((resolve) => { publish = resolve; });
  await page.route("**/api/review/submit", async (route) => { await answered; await route.fulfill({ json: { result: { ok: true } } }); });
  await openReviewForm(page);
  await page.getByPlaceholder("Overall review body").fill("Published once");
  await page.getByRole("button", { name: "Publish to GitHub" }).click();
  await page.getByRole("link", { name: "Home" }).click();
  await expect(page.locator(".review-layout")).toHaveCount(0);
  const response = page.waitForResponse("**/api/review/submit");
  publish();
  await (await response).finished();
  await page.goBack();
  await expect(page.locator(".review-layout")).toBeVisible();
  await openReviewForm(page);
  await expect(page.getByPlaceholder("Overall review body")).toHaveValue("");
  await page.waitForTimeout(1_000);
  await expect(page.getByPlaceholder("Overall review body")).toHaveValue("");
});

test("discards the active local review from the action menu", async ({ page }) => {
  await openReviewForm(page);
  await page.getByPlaceholder("Overall review body").fill("Throw this away");
  let discardRequests = 0;
  await page.route("**/api/draft-review/discard", async (route) => {
    discardRequests += 1;
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ ok: true }) });
  });
  page.once("dialog", (dialog) => void dialog.accept());

  await page.getByRole("button", { name: "More review actions" }).click();
  await page.getByRole("menuitem", { name: "Discard drafts" }).click();

  await expect(page.getByPlaceholder("Overall review body")).toHaveValue("");
  expect(discardRequests).toBe(1);
});

test("clears the review form after submitting", async ({ page }) => {
  let submitRequests = 0;
  await page.route("**/api/review/submit", async (route) => {
    submitRequests += 1;
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ result: { ok: true } }) });
  });

  await openReviewForm(page);
  await page.getByPlaceholder("Overall review body").fill("looks good");
  await page.getByRole("button", { name: /Publish to GitHub/ }).click();

  await expect(page.locator(".side")).toContainText("Review published to GitHub.");
  await expect(page.getByPlaceholder("Overall review body")).toHaveValue("");
  // Switching tabs keeps the Review tab mounted, so its confirmation survives.
  await openSideTab(page, "Comments");
  await openSideTab(page, "Review");
  await expect(page.locator(".side")).toContainText("Review published to GitHub.");
  expect(submitRequests).toBe(1);
});

test("shows failed review inline draft diagnostics", async ({ page }) => {
  let submitPayload: { comments?: Array<{ draft_id?: string; path?: string; line?: number; body?: string }> } | null = null;
  await page.route("**/api/review/submit", async (route) => {
    submitPayload = route.request().postDataJSON();
    await route.fulfill({
      status: 500,
      contentType: "application/json",
      body: JSON.stringify({ error: "gh: Unprocessable Entity (HTTP 422)\n\nInline comments in the failed review payload:\n1. draft=abc csrc/flash_attn/src/flash_fwd_kernel.h:1276 RIGHT — stale line draft\n\nIf GitHub returned HTTP 422, delete or recreate the listed draft whose path/line is stale, then retry." }),
    });
  });

  const row = (await openFileWithAddedRows(page, 1)).first();
  const path = await row.getAttribute("data-path");
  const line = Number.parseInt(await row.getAttribute("data-line") ?? "", 10);
  if (path == null || !Number.isInteger(line)) throw new Error("Missing draft target");
  await loadDraftReview(page, [{ id: "abc", path, line, side: "RIGHT", body: "stale line draft" }]);
  await openSideTab(page, "Review");
  await page.getByRole("button", { name: /Publish to GitHub/ }).click();

  // The failure shows next to the publish action, not off-screen at the top of the page.
  const actionError = page.locator(".review-summary .review-action-error");
  await expect(actionError).toContainText("Inline comments in the failed review payload");
  await expect(actionError).toContainText("stale line draft");
  await expect(actionError).toContainText("delete or recreate the listed draft");
  await expect(actionError).toBeInViewport();
  await page.getByPlaceholder("Overall review body").fill("retry");
  await expect(actionError).toHaveCount(0);
  expect(submitPayload?.comments?.[0].draft_id).toBeTruthy();
});

test("dragging diff rows opens a multiline thread", async ({ page }) => {
  const rows = await openFileWithAddedRows(page, 4);
  await rows.nth(0).scrollIntoViewIfNeeded();
  const firstLine = await rows.nth(0).getAttribute("data-line");
  const lastLine = await rows.nth(3).getAttribute("data-line");
  const start = await rows.nth(0).boundingBox();
  const end = await rows.nth(3).boundingBox();
  if (firstLine == null || lastLine == null || start == null || end == null) throw new Error("Missing drag row targets");
  await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2);
  await page.mouse.down();
  await page.mouse.move(end.x + end.width / 2, end.y + end.height / 2, { steps: 8 });
  await page.mouse.up();

  await expect(page.locator(".inline-thread.review-thread").first()).toContainText(`${firstLine}-${lastLine}`);
});

test("renders existing GitHub comments as markdown", async ({ page }) => {
  await openSideTab(page, "Comments");
  await expect(page.locator(".side .github-thread .markdown").first()).toContainText("Before #2448");
  await expect(page.locator(".side .github-thread pre code").first()).toContainText("set_params_splitkv");
});

test("edits an existing GitHub comment", async ({ page }) => {
  let editPayload: { kind: "issue" | "review" | "review-summary"; commentId: number; body: string } | null = null;
  await page.route("**/api/comment/edit", async (route) => {
    editPayload = route.request().postDataJSON();
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ result: { ok: true } }) });
  });
  // Like GitHub, the refreshed PR carries the saved body.
  await page.route("**/api/pr/activity", async (route) => {
    const data = await (await route.fetch()).json();
    const edit = editPayload;
    if (edit == null) return route.fulfill({ json: data });
    const list = edit.kind === "review" ? "comments" : edit.kind === "issue" ? "issueComments" : "reviewSummaries";
    await route.fulfill({ json: { ...data, [list]: data[list].map((comment: { id: number }) => comment.id === edit.commentId ? { ...comment, body: edit.body } : comment) } });
  });

  await openSideTab(page, "Comments");
  const firstThread = page.locator(".side .github-thread").first();
  await firstThread.getByRole("button", { name: "Edit" }).first().click();
  const editor = firstThread.locator(".github-comment-edit");
  await expect(editor.getByRole("button", { name: "Cancel" })).toBeVisible();
  await expect(firstThread.locator(".github-comment-header").getByRole("button", { name: "Cancel" })).toHaveCount(0);
  await editor.getByLabel("Edit comment").fill("edited from pi-review");
  await editor.getByRole("button", { name: "Save" }).click();

  await expect.poll(() => editPayload).toMatchObject({ body: "edited from pi-review" });
  await expect(firstThread.locator(".markdown").first()).toContainText("edited from pi-review");
});

test("keeps failed GitHub comment edits and replies retryable", async ({ page }) => {
  await page.route("**/api/comment/edit", async (route) => {
    await route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "edit rejected" }) });
  });
  await page.route("**/api/comment/reply", async (route) => {
    await route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "reply rejected" }) });
  });

  await openSideTab(page, "Comments");
  const firstThread = page.locator(".side .github-thread").first();
  await firstThread.getByRole("button", { name: "Edit" }).first().click();
  await firstThread.getByLabel("Edit comment").fill("preserve this edit");
  await firstThread.getByRole("button", { name: "Save" }).click();
  await expect(firstThread.getByRole("alert")).toContainText("Edit failed: edit rejected");
  await expect(firstThread.getByLabel("Edit comment")).toHaveValue("preserve this edit");
  await expect(firstThread.getByRole("button", { name: "Retry" })).toBeVisible();

  const replyThread = page.locator(".side .github-thread", { has: page.locator(".thread-reply") }).first();
  await replyThread.getByRole("button", { name: "Reply…" }).click();
  await replyThread.getByLabel("Reply to thread").fill("preserve this reply");
  await replyThread.getByRole("button", { name: "Reply" }).click();
  await expect(replyThread.locator(".thread-reply").getByRole("alert")).toContainText("Reply failed: reply rejected");
  await expect(replyThread.getByLabel("Reply to thread")).toHaveValue("preserve this reply");
  await expect(replyThread.locator(".thread-reply").getByRole("button", { name: "Retry" })).toBeVisible();
});

/** Serve three same-line GitHub threads on open and refresh; returns their bodies by id, which tests may change. */
async function loadSameLineThreads(page: Page): Promise<Map<number, string>> {
  const row = (await openFileWithAddedRows(page, 1)).first();
  const path = await row.getAttribute("data-path");
  const line = Number(await row.getAttribute("data-line"));
  const bodies = new Map([1, 2, 3].map(id => [id, `Discussion ${id}`]));
  await page.route("**/api/pr/{open,activity}", async route => {
    const data = await (await route.fetch()).json();
    const comments = [1, 2, 3].map(id => ({ id, path, line: id === 3 ? null : line, original_line: line, side: "RIGHT", body: bodies.get(id), html_url: `${prUrl}#discussion_r${id}` }));
    await route.fulfill({ json: { ...data, comments } });
  });
  await page.reload();
  await expect(page.locator(".inline-thread.existing")).toHaveCount(3);
  return bodies;
}

test("unfinished GitHub reply survives folding the thread and its file", async ({ page }) => {
  await loadSameLineThreads(page);
  const thread = page.locator(".inline-thread.existing").first();
  await thread.getByRole("button", { name: "Reply…" }).click();
  const editor = thread.getByRole("textbox", { name: "Reply to thread" });
  await editor.fill("Unfinished GitHub reply");
  await thread.getByLabel("Collapse thread").click();
  await thread.getByLabel("Expand thread").click();
  await expect(editor).toHaveValue("Unfinished GitHub reply");
  const path = await page.locator(".file").filter({ has: thread }).locator(".file-path").innerText();
  const header = page.locator(".file-summary-left").filter({ hasText: path });
  await header.click();
  await header.click();
  await expect(editor).toHaveValue("Unfinished GitHub reply");
});

test("a GitHub reply in flight cannot be resubmitted after its thread folds and reopens", async ({ page }) => {
  await loadSameLineThreads(page);
  const replies: unknown[] = [];
  const gate = Promise.withResolvers<void>();
  await page.route("**/api/comment/reply", async (route) => {
    replies.push(route.request().postDataJSON());
    await gate.promise;
    await route.fulfill({ json: { result: { ok: true } } });
  });
  const thread = page.locator(".inline-thread.existing").first();
  await thread.getByRole("button", { name: "Reply…" }).click();
  await thread.getByRole("textbox", { name: "Reply to thread" }).fill("Post this once");
  await thread.getByRole("button", { name: "Reply", exact: true }).click();
  await expect.poll(() => replies.length).toBe(1);
  try {
    await thread.getByLabel("Collapse thread").click();
    await thread.getByLabel("Expand thread").click();
    await expect(thread.getByRole("button", { name: "Replying…" })).toBeDisabled();
  } finally { gate.resolve(); }
  await expect(thread.getByRole("button", { name: "Reply…" })).toBeVisible();
  expect(replies).toHaveLength(1);
});

test("an emptied GitHub reply composer does not reopen after folding the thread", async ({ page }) => {
  await loadSameLineThreads(page);
  const thread = page.locator(".inline-thread.existing").first();
  await thread.getByRole("button", { name: "Reply…" }).click();
  const editor = thread.getByRole("textbox", { name: "Reply to thread" });
  await editor.fill("x");
  await editor.fill("");
  await thread.getByLabel("Collapse thread").click();
  await thread.getByLabel("Expand thread").click();
  await expect(editor).toHaveCount(0);
  await expect(thread.getByRole("button", { name: "Reply…" })).toBeVisible();
});

test("a kept-mounted Comments card follows an inline edit and prefills the refreshed body", async ({ page }) => {
  const bodies = await loadSameLineThreads(page);
  await page.route("**/api/comment/edit", async (route) => {
    const { commentId, body } = route.request().postDataJSON() as { commentId: number; body: string };
    bodies.set(commentId, body);
    await route.fulfill({ json: { result: { ok: true } } });
  });
  await openSideTab(page, "Comments");
  const sideCard = page.locator(".side .github-thread").filter({ has: page.locator(`a[href="${prUrl}#discussion_r1"]`) });
  await expect(sideCard.locator(".markdown")).toHaveText("Discussion 1");
  const inline = page.locator(".inline-thread.existing").first();
  await inline.getByRole("button", { name: "Edit", exact: true }).click();
  await inline.getByRole("textbox", { name: "Edit comment" }).fill("Edited inline");
  await inline.getByRole("button", { name: "Save" }).click();
  await expect(sideCard.locator(".markdown")).toHaveText("Edited inline");
  await sideCard.getByRole("button", { name: "Edit", exact: true }).click();
  await expect(sideCard.getByRole("textbox", { name: "Edit comment" })).toHaveValue("Edited inline");
});

/** Serve comment edits like GitHub: the next PR snapshot carries the saved body. */
async function acceptCommentEdits(page: Page, bodies: Map<number, string>) {
  await page.route("**/api/comment/edit", async (route) => {
    const { commentId, body } = route.request().postDataJSON() as { commentId: number; body: string };
    bodies.set(commentId, body);
    await route.fulfill({ json: { result: { ok: true } } });
  });
}

test("a saved inline edit reaches the Comments card before the PR refresh returns", async ({ page }) => {
  const bodies = await loadSameLineThreads(page);
  await acceptCommentEdits(page, bodies);
  const refresh = Promise.withResolvers<void>();
  await page.route("**/api/pr/activity", async (route) => { await refresh.promise; await route.fallback(); });
  await openSideTab(page, "Comments");
  const sideCard = page.locator(".side .github-thread").filter({ has: page.locator(`a[href="${prUrl}#discussion_r1"]`) });
  const inline = page.locator(".inline-thread.existing").first();
  try {
    await inline.getByRole("button", { name: "Edit", exact: true }).click();
    await inline.getByRole("textbox", { name: "Edit comment" }).fill("Edited inline");
    await inline.getByRole("button", { name: "Save" }).click();
    await expect(inline.locator(".markdown")).toHaveText("Edited inline");
    await expect(sideCard.locator(".markdown")).toHaveText("Edited inline");
    await sideCard.getByRole("button", { name: "Edit", exact: true }).click();
    await expect(sideCard.getByRole("textbox", { name: "Edit comment" })).toHaveValue("Edited inline");
  } finally {
    const refreshed = page.waitForResponse("**/api/pr/activity");
    refresh.resolve();
    await refreshed;
  }
});

test("editing a comment back to its old body in Comments updates the inline card too", async ({ page }) => {
  const bodies = await loadSameLineThreads(page);
  await acceptCommentEdits(page, bodies);
  await openSideTab(page, "Comments");
  const sideCard = page.locator(".side .github-thread").filter({ has: page.locator(`a[href="${prUrl}#discussion_r1"]`) });
  const inline = page.locator(".inline-thread.existing").first();
  await inline.getByRole("button", { name: "Edit", exact: true }).click();
  await inline.getByRole("textbox", { name: "Edit comment" }).fill("Changed");
  await inline.getByRole("button", { name: "Save" }).click();
  await expect(sideCard.locator(".markdown")).toHaveText("Changed");
  await sideCard.getByRole("button", { name: "Edit", exact: true }).click();
  await sideCard.getByRole("textbox", { name: "Edit comment" }).fill("Discussion 1");
  await sideCard.getByRole("button", { name: "Save" }).click();
  await expect(sideCard.locator(".markdown")).toHaveText("Discussion 1");
  await expect(inline.locator(".markdown")).toHaveText("Discussion 1");
  await inline.getByRole("button", { name: "Edit", exact: true }).click();
  await expect(inline.getByRole("textbox", { name: "Edit comment" })).toHaveValue("Discussion 1");
});

test("a reply that fails after its thread folds and reopens shows the error and keeps the draft", async ({ page }) => {
  await loadSameLineThreads(page);
  const gate = Promise.withResolvers<void>();
  await page.route("**/api/comment/reply", async (route) => {
    await gate.promise;
    await route.fulfill({ status: 500, json: { error: "reply rejected" } });
  });
  const thread = page.locator(".inline-thread.existing").first();
  await thread.getByRole("button", { name: "Reply…" }).click();
  const editor = thread.getByRole("textbox", { name: "Reply to thread" });
  await editor.fill("Keep me");
  await thread.getByRole("button", { name: "Reply", exact: true }).click();
  try {
    await thread.getByLabel("Collapse thread").click();
    await thread.getByLabel("Expand thread").click();
  } finally { gate.resolve(); }
  await expect(thread.locator(".thread-reply").getByRole("alert")).toContainText("Reply failed: reply rejected");
  await expect(editor).toHaveValue("Keep me");
  await expect(thread.getByRole("button", { name: "Retry" })).toBeEnabled();
});

test("text cannot be typed into a reopened reply while its post is pending, so none is lost", async ({ page }) => {
  await loadSameLineThreads(page);
  const replies: Array<{ body: string }> = [];
  const gate = Promise.withResolvers<void>();
  await page.route("**/api/comment/reply", async (route) => {
    replies.push(route.request().postDataJSON());
    await gate.promise;
    await route.fulfill({ json: { result: { ok: true } } });
  });
  const thread = page.locator(".inline-thread.existing").first();
  await thread.getByRole("button", { name: "Reply…" }).click();
  const editor = thread.getByRole("textbox", { name: "Reply to thread" });
  await editor.fill("Posted text");
  await thread.getByRole("button", { name: "Reply", exact: true }).click();
  try {
    await thread.getByLabel("Collapse thread").click();
    await thread.getByLabel("Expand thread").click();
    await editor.click();
    await page.keyboard.type(" and more");
    await expect(editor).toHaveValue("Posted text");
  } finally { gate.resolve(); }
  await expect(thread.getByRole("button", { name: "Reply…" })).toBeVisible();
  expect(replies.map((reply) => reply.body)).toEqual(["Posted text"]);
});

test("View diff from a focused Pi panel on a phone restores the diff and focuses the finding", async ({ page }) => {
  await mockNativeTerminal(page);
  const row = (await openFileWithAddedRows(page, 1)).first();
  const path = await row.getAttribute("data-path");
  const line = await row.getAttribute("data-line");
  const title = "Phone jump target";
  await mockAnalysis(page, "focus-review", `## Focus areas\n### ${path}:${line} — ${title}\nWhy this line matters.`);
  await page.setViewportSize({ width: 390, height: 844 });
  await openSideTab(page, "Pi");
  await page.getByRole("button", { name: /^(Focus scan|Refresh focus scan)$/ }).click();
  await page.getByRole("button", { name: "Focus review panel" }).click();
  await page.getByRole("list", { name: "Focus findings" }).getByRole("button", { name: `View diff: ${title}` }).click();
  const layout = page.locator(".review-layout");
  await expect(layout).not.toHaveClass(/side-focused/);
  await expect(page.locator(".side")).toHaveCount(0);
  const inline = page.locator(".focus-area-inline").filter({ hasText: title });
  await expect(inline).toBeFocused();
  await expect(inline).toBeInViewport();
});

test("jumping from Comments on a phone dismisses the panel overlay and focuses the thread", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await loadSameLineThreads(page);
  await openSideTab(page, "Comments");
  await page.locator(".side .github-thread").filter({ hasText: "Discussion 2" }).locator(".thread-title-link").click();
  await expect(page.locator(".side")).toHaveCount(0);
  const card = page.locator(".inline-thread.existing").filter({ hasText: "Discussion 2" });
  await expect(card).toBeFocused();
  await expect(card).toBeInViewport();
});

test("unfinished GitHub edit survives folding and Cancel restores the posted comment", async ({ page }) => {
  await loadSameLineThreads(page);
  const thread = page.locator(".inline-thread.existing").first();
  await thread.getByRole("button", { name: "Edit", exact: true }).click();
  const editor = thread.getByRole("textbox", { name: "Edit comment" });
  await editor.fill("Unfinished edit");
  await thread.getByLabel("Collapse thread").click();
  await thread.getByLabel("Expand thread").click();
  await expect(editor).toHaveValue("Unfinished edit");
  await thread.getByRole("button", { name: "Cancel" }).click();
  await expect(thread.locator(".markdown")).toHaveText("Discussion 1");
});

test("comments panel jumps to the selected same-line thread", async ({ page }) => {
  await loadSameLineThreads(page);
  const cards = page.locator(".inline-thread.existing");
  const ids = await cards.evaluateAll(nodes => nodes.map(node => node.id));
  expect(new Set(ids).size).toBe(ids.length);
  const outdated = page.getByText("Outdated or unavailable review comments", { exact: true }).locator("+ .existing");
  await expect(outdated).toContainText("Discussion 3");
  await expect(outdated.getByRole("link", { name: "Open thread on GitHub" })).toHaveAttribute("href", `${prUrl}#discussion_r3`);
  await openSideTab(page, "Comments");
  await page.evaluate(() => {
    const scroll = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function (options) {
      if (this.matches(".inline-thread.existing")) document.body.dataset.scrolledThread = this.id;
      scroll.call(this, options);
    };
  });
  for (const body of ["Discussion 2", "Discussion 3"]) {
    await page.locator(".side .github-thread").filter({ hasText: body }).locator(".thread-title-link").click();
    await expect(page.locator("body")).toHaveAttribute("data-scrolled-thread", (await cards.filter({ hasText: body }).getAttribute("id"))!);
  }
});

test("expanding an off-patch discussion into the diff doesn't duplicate its card", async ({ page }) => {
  await openFirstFile(page);
  const file = page.locator(".file").first();
  const path = await file.locator(".file-path").innerText();
  const firstLine = Number(await file.locator('.diff-row[data-side="RIGHT"]').first().getAttribute("data-line"));
  await page.route("**/api/pr/open", async route => {
    const data = await (await route.fetch()).json();
    const comments = [firstLine, firstLine - 1].map((line, id) => ({ id: id + 1, line, path, side: "RIGHT", body: `Discussion on line ${line}`, html_url: prUrl }));
    await route.fulfill({ json: { ...data, comments } });
  });
  await page.reload();
  await expect(file.getByText("Review comments outside the current diff", { exact: true })).toBeVisible();
  await expect(file.locator(".inline-thread.existing")).toHaveCount(2);
  await file.getByRole("button", { name: "Expand lines above" }).first().click();
  await expect(file.getByText("Review comments outside the current diff", { exact: true })).toHaveCount(0);
  await expect(file.locator(".inline-thread.existing")).toHaveCount(2);
});

test("resolves and reopens GitHub threads with visible failure recovery", async ({ page }) => {
  const row = (await openFileWithAddedRows(page, 1)).first();
  const path = await row.getAttribute("data-path");
  const line = Number(await row.getAttribute("data-line"));
  let resolved = false;
  let reject = true;
  let resets = 0;
  const requests: boolean[] = [];
  await page.route("**/api/comment/resolve", async (route) => {
    const input = route.request().postDataJSON();
    expect(input.prUrl).toBe(prUrl);
    expect(input.threadId).toBe("mock-resolvable-thread");
    requests.push(input.resolved);
    if (reject) return route.fulfill({ status: 403, json: { error: "Permission denied" } });
    resolved = input.resolved;
    await route.fulfill({ json: { result: { id: input.threadId, isResolved: resolved } } });
  });
  await page.route("**/api/pr/{activity,refresh}", async (route) => {
    if (route.request().url().endsWith("/api/pr/refresh")) resets++;
    const response = await route.fetch();
    const data = await response.json();
    await route.fulfill({ json: { ...data, comments: [{ id: 987654321, path, line, side: "RIGHT", body: "Thread resolution fixture", html_url: prUrl, thread_id: "mock-resolvable-thread", thread_resolved: resolved, user: { login: "reviewer" } }], issueComments: [], reviewSummaries: [] } });
  });
  await page.getByRole("button", { name: "Refresh pull request", exact: true }).click();
  await openSideTab(page, "Comments");
  const thread = page.locator(".side .github-thread").filter({ hasText: "Unresolved" });
  await thread.getByRole("button", { name: "Resolve", exact: true }).click();
  await expect(thread.getByRole("alert")).toContainText("Permission denied");
  await expect(thread).not.toHaveClass(/minimized/);
  reject = false;
  await thread.getByRole("button", { name: "Resolve", exact: true }).click();
  const settled = page.locator(".side .github-thread");
  await expect(settled).toHaveClass(/minimized/);
  await expect(settled.getByRole("alert")).toHaveCount(0);
  await settled.getByRole("button", { name: "Reopen", exact: true }).click();
  await expect(settled).not.toHaveClass(/minimized/);
  await expect(settled.locator(".thread-status")).toHaveText("Unresolved");
  const inline = page.locator(".inline-thread.existing.github-thread");
  await expect(inline.getByRole("button", { name: "Resolve", exact: true })).toBeVisible();
  expect(requests).toEqual([true, true, false]);
  expect(resets).toBe(1); // Only the explicit Refresh button resets the checkout.
});

test("collapses and focuses existing comment threads", async ({ page }) => {
  await openSideTab(page, "Comments");
  const thread = page.locator(".side .github-thread").first();
  await expect(thread.locator(".markdown").first()).toBeVisible();
  await thread.getByLabel("Collapse thread").click();
  await expect(thread.locator(".markdown")).toHaveCount(0);
  await expect(thread.getByLabel("Expand thread")).toBeVisible();
  await thread.getByLabel("Expand thread").click();
  await expect(thread.locator(".markdown").first()).toBeVisible();
});

test("collapses all review threads from the view menu", async ({ page }) => {
  await page.getByRole("button", { name: /^View/ }).click();
  await page.getByRole("menuitem", { name: "Collapse review threads" }).click();
  await page.getByRole("button", { name: /^View/ }).click();
  await expect(page.getByRole("menuitem", { name: "Expand review threads" })).toBeVisible();
  await page.keyboard.press("Escape");

  await openSideTab(page, "Comments");
  const thread = page.locator(".side .github-thread").first();
  await expect(thread).toHaveClass(/minimized/);

  await page.getByRole("button", { name: /^View/ }).click();
  await page.getByRole("menuitem", { name: "Expand review threads" }).click();
  await expect(thread).not.toHaveClass(/minimized/);
});

test("collapses all files from the view menu without marking them viewed", async ({ page }) => {
  await expect(page.locator("section.file .patch").first()).toBeVisible();
  await page.getByRole("button", { name: /^View/ }).click();
  await page.getByRole("menuitem", { name: "Collapse all files" }).click();
  await expect(page.locator("section.file .patch")).toHaveCount(0);
  await expect(page.locator("section.file .viewed-toggle input:checked")).toHaveCount(0);

  await page.getByRole("button", { name: /^View/ }).click();
  await page.getByRole("menuitem", { name: "Expand all files" }).click();
  await expect(page.locator("section.file .patch").first()).toBeVisible();
});

test("switches and persists Primer-backed GitHub themes", async ({ page }) => {
  await openTools(page);
  const theme = page.getByLabel("Theme");
  const provider = page.locator('[data-component="ThemeProvider"]');

  await theme.selectOption("github-light");
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.theme)).toBe("github-light");
  await expect(provider).toHaveAttribute("data-color-mode", "light");

  await theme.selectOption("github-dimmed");
  await expect(provider).toHaveAttribute("data-color-mode", "dark");
  await expect(provider).toHaveAttribute("data-dark-theme", "dark_dimmed");

  await theme.selectOption("github-dark");
  await expect(provider).toHaveAttribute("data-dark-theme", "dark");
  await page.reload();
  await openTools(page);
  await expect(page.getByLabel("Theme")).toHaveValue("github-dark");
});

test("supports keyboard navigation across review tabs", async ({ page }) => {
  await openSideTab(page, "Review");
  const reviewTab = page.getByRole("tab", { name: /^Review/ });
  await reviewTab.focus();
  await page.keyboard.press("ArrowRight");

  await expect(page.getByRole("tab", { name: /^Pi/ })).toHaveAttribute("aria-selected", "true");
  await expect(page.locator(".pi-terminal-session")).toBeVisible();
});

test("opens and dismisses the Tools menu from the keyboard", async ({ page }) => {
  const trigger = page.getByRole("button", { name: /Tools/ });
  await trigger.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("menuitem", { name: "GPU workspace" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menuitem", { name: "GPU workspace" })).toHaveCount(0);
  await expect(trigger).toBeFocused();
});

test("keeps the native Pi terminal usable on a short mobile viewport", async ({ page }) => {
  await mockNativeTerminal(page);
  await page.setViewportSize({ width: 375, height: 480 });
  await openSideTab(page, "Pi");
  await page.getByRole("button", { name: "Focus terminal" }).click();

  await expect(page.getByRole("textbox", { name: "Terminal input" })).toBeInViewport();
  await expect(page.locator(".xterm-rows")).toContainText("Native Pi ready");
});

test("opens the native Pi terminal by default and focuses it on demand", async ({ page }) => {
  const terminalMessages = await mockNativeTerminal(page);
  await openSideTab(page, "Pi");

  await expect(page.locator(".review-layout")).not.toHaveClass(/side-focused/);
  await page.locator(".pi-terminal-session").getByRole("button", { name: "Focus terminal" }).click();
  await expect(page.locator(".review-layout")).toHaveClass(/side-focused/);
  await expect(page.getByRole("region", { name: "Pi terminal session" })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Terminal input" })).toBeFocused();
  await expect(page.locator(".xterm-rows")).toContainText("Native Pi ready");
  await page.keyboard.type("x");
  await expect.poll(async () => (await terminalMessages()).some((message) => message.includes('"type":"input"') && message.includes('"data":"x"'))).toBe(true);
  await expect.poll(async () => (await terminalMessages()).some((message) => message.includes('"type":"resize"'))).toBe(true);
});

test("keeps the Pi terminal connected and its panel state across side-panel tab switches", async ({ page }) => {
  await mockNativeTerminal(page);
  await openSideTab(page, "Pi");
  await expect(page.locator(".xterm-rows")).toContainText("Native Pi ready");
  await openSideTab(page, "Review");
  await expect(page.getByRole("region", { name: "Pi terminal session" })).toBeHidden();
  await openSideTab(page, "Comments");
  await openSideTab(page, "Pi");
  await expect(page.getByRole("region", { name: "Pi terminal session" })).toBeVisible();
  await expect(page.locator(".pi-tab-panel .xterm-rows")).toContainText("Native Pi ready");
  expect(await page.evaluate(() => (window as unknown as { __terminalConnections: number }).__terminalConnections)).toBe(1);
  // Every side tab heading reads at the same size.
  const headingSizes = await page.locator(".side-tab-panel > .panel > :is(.review-summary-head, .section-head) h2").evaluateAll((headings) => headings.map((heading) => getComputedStyle(heading).fontSize));
  expect(headingSizes).toHaveLength(3);
  expect(new Set(headingSizes).size).toBe(1);
});

test("leaves Escape to the focused Pi terminal and restores the panel when its review context returns", async ({ page }) => {
  await mockNativeTerminal(page);
  await openSideTab(page, "Pi");
  const layout = page.locator(".review-layout");
  const session = page.locator(".pi-terminal-session");
  await session.getByRole("button", { name: "Focus terminal" }).click();
  await expect(layout).toHaveClass(/side-focused/);
  await expect(page.getByRole("textbox", { name: "Terminal input" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(layout).toHaveClass(/side-focused/);
  await session.getByRole("button", { name: "Show review context" }).click();
  await expect(layout).not.toHaveClass(/side-focused/);

  // A panel the reviewer focused stays focused when the terminal hands the context back.
  await page.getByRole("button", { name: "Focus review panel" }).click();
  await session.getByRole("button", { name: "Focus terminal" }).click();
  await session.getByRole("button", { name: "Show review context" }).click();
  await expect(layout).toHaveClass(/side-focused/);

  // Escape in an editor stays with the editor; elsewhere it restores the panel.
  await openSideTab(page, "Review");
  await page.getByPlaceholder("Overall review body").click();
  await page.keyboard.press("Escape");
  await expect(layout).toHaveClass(/side-focused/);
  await page.locator(".review-summary-head h2").click();
  await page.keyboard.press("Escape");
  await expect(layout).not.toHaveClass(/side-focused/);
});

test("Focus terminal focuses a connected terminal, and restoring the panel from another tab ends terminal focus", async ({ page }) => {
  await mockNativeTerminal(page);
  await openSideTab(page, "Pi");
  const layout = page.locator(".review-layout");
  const session = page.locator(".pi-terminal-session");
  const input = page.getByRole("textbox", { name: "Terminal input" });
  await expect(page.locator(".xterm-rows")).toContainText("Native Pi ready");
  await session.locator("strong").click();
  await expect(input).not.toBeFocused();
  await session.getByRole("button", { name: "Focus terminal" }).click();
  await expect(input).toBeFocused();

  await openSideTab(page, "Comments");
  await page.keyboard.press("Escape");
  await expect(layout).not.toHaveClass(/side-focused/);
  await openSideTab(page, "Pi");
  await expect(session.getByRole("button", { name: "Focus terminal" })).toBeVisible();
  await expect(page.locator(".ai-review")).not.toHaveClass(/terminal-focused/);
});

test("Focus terminal waits for a connecting terminal to be ready before taking keystrokes", async ({ page }) => {
  const terminalMessages = await mockNativeTerminal(page, { autoReady: false });
  await openSideTab(page, "Pi");
  const input = page.getByRole("textbox", { name: "Terminal input" });
  await expect(input).toHaveCount(1);
  await page.locator(".pi-terminal-session").getByRole("button", { name: "Focus terminal" }).click();
  await expect(input).not.toBeFocused();
  await connectNativeTerminal(page);
  await expect(input).toBeFocused();
  await page.keyboard.type("x");
  await expect.poll(async () => (await terminalMessages()).some((message) => message.includes('"type":"input"') && message.includes('"data":"x"'))).toBe(true);
});

test("terminal output counts as watched review time only while the terminal is on screen", async ({ page }) => {
  await page.clock.install();
  await loadSameLineThreads(page);
  await mockNativeTerminal(page);
  const heartbeats: number[] = [];
  await page.route("**/api/activity/heartbeat", async (route) => {
    heartbeats.push((route.request().postDataJSON() as { ms: number }).ms);
    await route.fulfill({ json: { ok: true } });
  });
  const thread = page.locator(".inline-thread.existing").first();
  await thread.getByRole("button", { name: "Ask Pi about this thread" }).click();
  const terminal = thread.locator(".pi-native-terminal-surface");
  await expect(thread.locator(".xterm-rows")).toContainText("Native Pi ready");
  /** Let the reviewer go idle (5 minutes without activity), then stream a burst of Pi output and watch the next minute. */
  async function heartbeatsAfterIdleBurst(): Promise<number[]> {
    await page.clock.runFor(6 * 60_000);
    heartbeats.length = 0;
    await emitNativeTerminalMessage(page, { type: "output", data: "x".repeat(2048) });
    await page.clock.runFor(60_000);
    return [...heartbeats];
  }
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await expect(terminal).not.toBeInViewport();
  expect(await heartbeatsAfterIdleBurst()).toEqual([]);
  await terminal.scrollIntoViewIfNeeded();
  await expect(terminal).toBeInViewport();
  expect((await heartbeatsAfterIdleBurst()).length).toBeGreaterThan(0);
});

test("Escape that closes a menu or leaves the Comments filter keeps the focused panel", async ({ page }) => {
  const layout = page.locator(".review-layout");
  await openSideTab(page, "Comments");
  await page.getByRole("button", { name: "Focus review panel" }).click();
  await expect(layout).toHaveClass(/side-focused/);
  await page.locator(".side .comment-filter input").click();
  await page.keyboard.press("Escape");
  await expect(layout).toHaveClass(/side-focused/);

  await openSideTab(page, "Review");
  await page.getByPlaceholder("Overall review body").fill("Menu escape check");
  await page.getByRole("button", { name: "More review actions" }).click();
  await expect(page.getByRole("menu")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(layout).toHaveClass(/side-focused/);
});

test("side-panel tabs visited on one PR do not start on the next PR", async ({ page }) => {
  const secondUrl = "https://github.com/Dao-AILab/flash-attention/pull/999999";
  await page.route("**/api/pr/open", async (route) => {
    if ((route.request().postDataJSON() as { input: string }).input !== secondUrl) return route.fallback();
    const data = await (await route.fetch({ postData: JSON.stringify({ input: prUrl }) })).json();
    await route.fulfill({ json: { ...data, pr: { ...data.pr, key: data.pr.key.replace(/#\d+$/, "#999999"), url: secondUrl, number: 999999, title: "Second PR" } } });
  });
  // The second PR exists only in this mock; keep its header from asking GitHub about it.
  await page.route("**/api/pr/stack", (route) => route.fulfill({ json: { stack: null } }));
  await mockNativeTerminal(page);
  await openSideTab(page, "Pi");
  await expect(page.locator(".xterm-rows")).toContainText("Native Pi ready");
  await openSideTab(page, "Review");
  await page.evaluate((url) => { window.location.hash = `#/review?pr=${encodeURIComponent(url)}`; }, secondUrl);
  await expect(page).toHaveTitle(/Second PR/);
  await expect(page.getByRole("tab", { name: /^Review/ })).toHaveAttribute("aria-selected", "true");
  await page.waitForTimeout(300);
  expect(await page.evaluate(() => (window as unknown as { __terminalConnections: number }).__terminalConnections)).toBe(1);
});

test("draws the native terminal with WebGL by default and falls back to DOM when the GPU context is lost", async ({ page }) => {
  await mockNativeTerminal(page);
  await openSideTab(page, "Pi");
  const surface = page.locator(".pi-native-terminal-surface");
  await expect(surface).toHaveAttribute("data-renderer", /webgl|dom/);
  test.skip(await surface.getAttribute("data-renderer") !== "webgl", "this Chromium has no WebGL");
  await expect(surface.locator("canvas")).not.toHaveCount(0);

  await page.evaluate(() => {
    for (const canvas of document.querySelectorAll<HTMLCanvasElement>(".pi-native-terminal-surface canvas")) {
      (canvas.getContext("webgl2") as WebGL2RenderingContext | null)?.getExtension("WEBGL_lose_context")?.loseContext();
    }
  });
  await expect(surface).toHaveAttribute("data-renderer", "dom");
  await emitNativeTerminalMessage(page, { type: "output", data: "after context loss\r\n" });
  await expect(page.locator(".xterm-rows")).toContainText("after context loss");
});

test("draws an inline image Pi sends with the iTerm2 protocol", async ({ page }) => {
  await mockNativeTerminal(page);
  await openSideTab(page, "Pi");
  await expect(page.locator(".xterm-rows")).toContainText("Native Pi ready");
  const redPng = "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGP4z8CAFWEXHbQSACj/P8Fu7N9hAAAAAElFTkSuQmCC";
  await emitNativeTerminalMessage(page, { type: "output", data: `\u001b]1337;File=inline=1;size=75;width=4;height=auto:${redPng}\u0007\r\n` });
  await expect.poll(() => page.evaluate(() => {
    const layer = document.querySelector<HTMLCanvasElement>(".pi-native-terminal-surface canvas.xterm-image-layer");
    if (layer == null || layer.width === 0) return 0;
    const { data } = layer.getContext("2d")!.getImageData(0, 0, layer.width, layer.height);
    let red = 0;
    for (let i = 0; i < data.length; i += 4) if (data[i] > 200 && data[i + 1] < 50 && data[i + 2] < 50 && data[i + 3] > 200) red += 1;
    return red;
  })).toBeGreaterThan(0);
});

test("renders terminal Powerline symbols with the bundled font after a delayed load", async ({ page }) => {
  await mockNativeTerminal(page);
  let releaseFont!: () => void;
  const fontGate = new Promise<void>((resolve) => { releaseFont = resolve; });
  await page.route("**/SymbolsNerdFontMono-Regular*.woff2", async (route) => {
    await fontGate;
    await route.continue();
  });
  try {
    await openSideTab(page, "Pi");
    await expect(page.locator(".xterm-rows")).toContainText("Native Pi ready");
    await emitNativeTerminalMessage(page, { type: "output", data: " MAX MODE   main\r\n" });
    const row = page.locator(".xterm-rows > div").filter({ hasText: "MAX MODE" });
    await expect(row).toBeVisible();
    await row.evaluate((element) => { element.id = "terminal-symbol-probe"; });

    // Ask Chromium which font actually painted the glyphs, not just the CSS stack.
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("DOM.enable");
    await cdp.send("CSS.enable");
    const { root } = await cdp.send("DOM.getDocument");
    const { nodeId } = await cdp.send("DOM.querySelector", { nodeId: root.nodeId, selector: "#terminal-symbol-probe" });
    const paintedFonts = async () => (await cdp.send("CSS.getPlatformFontsForNode", { nodeId })).fonts;
    expect((await paintedFonts()).some((font) => font.isCustomFont)).toBe(false);
    releaseFont();
    await expect.poll(async () => (await paintedFonts()).some((font) => font.isCustomFont && font.familyName === "Symbols Nerd Font Mono" && font.glyphCount >= 3)).toBe(true);
    await expect(page.getByRole("textbox", { name: "Terminal input" })).toBeVisible();
  } finally {
    releaseFont();
  }
});

test("opens a line comment by default and starts Pi on demand", async ({ page }) => {
  await mockNativeTerminal(page);
  const row = (await openFileWithAddedRows(page, 1)).first();
  const initialCount = Number((await row.locator(".pill").allTextContents())[0] ?? 0);
  await row.click();
  const thread = page.locator(".local-thread");
  await expect(thread).toHaveClass(/comment-open/);
  await expect(thread.locator(".pi-native-terminal.compact")).toHaveCount(0);
  await expect(thread.getByRole("textbox", { name: "Review comment" })).toBeFocused();
  await thread.getByRole("textbox", { name: "Review comment" }).fill("Human-authored review draft.");
  await thread.getByRole("button", { name: "Add draft comment" }).click();
  await expect(page.locator(".inline-thread.draft", { hasText: "Human-authored review draft." })).toBeVisible();

  await expect(thread).toHaveCount(0);
  await expect(row.locator(".pill")).toHaveText(String(initialCount + 1));
  await row.press("Enter");
  await thread.getByRole("button", { name: "Open Pi terminal" }).click();
  await expect(thread).toHaveClass(/terminal-open/);
  await expect(thread.locator(".pi-native-terminal.compact")).toBeVisible();
  await expect(thread.getByRole("textbox", { name: "Terminal input" })).toBeFocused();
  await expect(thread.locator(".xterm-rows")).toContainText("Native Pi ready");

  await page.locator(".pr-header-strip").click();
  await expect(thread.locator(".pi-native-terminal.compact")).toBeVisible(); // Outside clicks keep a running terminal open.
  await thread.getByRole("button", { name: "Collapse thread" }).click();
  const marker = page.getByRole("button", { name: /Pi terminal ·/ });
  await expect(thread).toHaveCount(0);
  await expect(marker).toBeVisible();
  await marker.click();
  await expect(thread.locator(".pi-native-terminal.compact")).toBeVisible();

  await expect(thread.getByRole("button", { name: "Use chat" })).toHaveCount(0);
  await expect(thread.getByPlaceholder("Write a draft comment or ask Pi about this line")).toHaveCount(0);

  await thread.getByRole("button", { name: "Add comment", exact: true }).click();
  await thread.getByLabel("Review comment", { exact: true }).fill("Draft alongside Pi");
  await thread.getByRole("button", { name: "Add draft comment" }).click();
  await expect(thread.locator(".pi-native-terminal.compact")).toBeVisible();
  await expect(thread.getByLabel("Review comment", { exact: true })).toHaveCount(0);
  await expect(page.locator(".inline-thread.draft", { hasText: "Draft alongside Pi" })).toBeVisible();

  const path = await row.getAttribute("data-path");
  const line = Number.parseInt(await row.getAttribute("data-line") ?? "", 10);
  if (path == null || !Number.isInteger(line) || openedPr == null) throw new Error("Missing terminal draft target");
  const body = "Terminal-created review draft.";
  const drafted = await page.request.post("/api/pi/draft-comment", { data: { prKey: openedPr.key, headSha: openedPr.headSha, path, line, side: "RIGHT", body } });
  expect(drafted.ok()).toBe(true);
  await openSideTab(page, "Review");
  await expect(page.locator(".review-summary .draft-card", { hasText: body })).toBeVisible();
});

test("resizes and expands a line terminal without reconnecting its session", async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 1000 });
  const messages = await mockNativeTerminal(page);
  await (await openFileWithAddedRows(page, 1)).first().click();
  const thread = page.locator(".local-thread");
  await thread.getByRole("button", { name: "Open Pi terminal" }).click();
  await expect(thread.locator(".xterm-rows")).toContainText("Native Pi ready");
  await thread.scrollIntoViewIfNeeded();
  await page.evaluate(() => Object.assign(window, {
    __originalLineTerminal: document.querySelector(".local-thread .pi-native-terminal"),
    __originalLineSocket: (window as unknown as { __terminalSocket: unknown }).__terminalSocket,
  }));
  async function resize(dx: number, dy: number) {
    const box = await thread.boundingBox();
    if (box == null) throw new Error("Missing line terminal");
    await page.mouse.move(box.x + box.width - 3, box.y + box.height - 3);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width - 3 + dx, box.y + box.height - 3 + dy, { steps: 5 });
    await page.mouse.up();
    await expect.poll(async () => Math.round((await thread.boundingBox())!.width)).toBe(Math.round(box.width + dx));
    await expect.poll(async () => Math.round((await thread.boundingBox())!.height)).toBe(Math.round(box.height + dy));
  }
  await resize(-200, -120);
  await resize(100, 80);
  const resized = await thread.boundingBox();
  const resizeCount = (await messages()).filter((message) => JSON.parse(message).type === "resize").length;
  await thread.getByRole("button", { name: "Expand line review" }).click();
  await expect(thread).toHaveClass(/line-review-expanded/);
  await expect.poll(async () => Math.round((await thread.boundingBox())!.width)).toBe(1568);
  await expect.poll(async () => Math.round((await thread.boundingBox())!.height)).toBe(968);
  await expect.poll(async () => (await messages()).filter((message) => JSON.parse(message).type === "resize").length).toBeGreaterThan(resizeCount);
  await expect(thread.getByRole("button", { name: "Expand line review", pressed: true })).toBeVisible();
  await thread.getByRole("textbox", { name: "Terminal input" }).focus();
  await page.keyboard.press("Escape");
  await expect(thread).toHaveClass(/line-review-expanded/); // Pi retains its own Escape handling.
  await thread.getByRole("button", { name: "Expand line review", pressed: true }).focus();
  await page.keyboard.press("Escape");
  await expect(thread).not.toHaveClass(/line-review-expanded/);
  await expect.poll(async () => Math.round((await thread.boundingBox())!.width)).toBe(Math.round(resized!.width));
  await expect.poll(async () => Math.round((await thread.boundingBox())!.height)).toBe(Math.round(resized!.height));
  expect(await page.evaluate(() => {
    const saved = window as unknown as { __originalLineTerminal: unknown; __originalLineSocket: unknown; __terminalSocket: unknown };
    return document.querySelector(".local-thread .pi-native-terminal") === saved.__originalLineTerminal && saved.__terminalSocket === saved.__originalLineSocket;
  })).toBe(true);
  await expect(thread.locator(".xterm-rows")).toContainText("Native Pi ready");
});

test("deletes a minimized line terminal", async ({ page }) => {
  await mockNativeTerminal(page);
  const rows = await openFileWithAddedRows(page, 1);
  await rows.first().click();
  const thread = page.locator(".local-thread");
  await expect(thread).toBeVisible();
  await thread.getByRole("button", { name: "Open Pi terminal" }).click();

  const deletePayloads: Record<string, unknown>[] = [];
  await page.route("**/api/pi/terminal/delete", async (route) => {
    deletePayloads.push(route.request().postDataJSON() as Record<string, unknown>);
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ ok: true }) });
  });
  await thread.getByRole("button", { name: "Collapse thread" }).click();
  const marker = page.locator(".terminal-marker");
  await expect(marker).toBeVisible();
  await marker.getByRole("button", { name: "Delete terminal" }).click();

  await expect(marker).toHaveCount(0);
  expect(deletePayloads).toHaveLength(1);
  expect(deletePayloads[0]?.prKey).toBe(openedPr?.key);
  expect(deletePayloads[0]?.session).toMatch(/^inline-/);
});

test("opening and deleting a line's Pi terminal keeps its unfinished comment", async ({ page }) => {
  await mockNativeTerminal(page);
  await page.route("**/api/pi/terminal/delete", (route) => route.fulfill({ json: { ok: true } }));
  const rows = await openFileWithAddedRows(page, 1);
  await rows.first().click();
  const thread = page.locator(".local-thread");
  const editor = thread.getByRole("textbox", { name: "Review comment" });
  await editor.fill("Half-written thought");
  await thread.getByRole("button", { name: "Open Pi terminal" }).click();
  await expect(thread.locator(".pi-native-terminal")).toBeVisible();
  await expect(editor).toHaveValue("Half-written thought");
  // Deleting the terminal while the comment is hidden brings it back instead of discarding it.
  await thread.getByRole("button", { name: "Hide comment" }).click();
  await thread.getByRole("button", { name: "Delete terminal" }).click();
  await expect(thread.locator(".pi-native-terminal")).toHaveCount(0);
  await expect(editor).toHaveValue("Half-written thought");
});

test("Pi on a range's last line opens beside the range's unfinished comment", async ({ page }) => {
  await mockNativeTerminal(page);
  const rows = await openFileWithAddedRows(page, 2);
  await rows.first().click();
  await rows.nth(1).click({ modifiers: ["Shift"], position: { x: 5, y: 5 } });
  const editor = page.getByRole("textbox", { name: "Review comment" });
  await editor.fill("Half-written range comment");
  await rows.nth(1).hover();
  await rows.nth(1).getByRole("button", { name: /^Ask Pi about / }).click();
  await expect(page.locator(".local-thread.terminal-open .pi-native-terminal")).toBeVisible();
  await page.getByRole("button", { name: /^Comment · .*:\d+-\d+$/ }).click();
  await expect(editor).toHaveValue("Half-written range comment");
  await expect(page.locator(".local-thread.terminal-open .pi-native-terminal")).toBeVisible();
});

test("describes shared dialogs for assistive technology", async ({ page }) => {
  await openTools(page);
  await page.getByRole("menuitem", { name: "Session settings" }).click();
  const dialog = page.getByRole("dialog");
  const descriptionId = await dialog.getAttribute("aria-describedby");
  if (descriptionId == null) throw new Error("Missing dialog description");
  await expect(page.locator(`#${descriptionId}`)).toContainText("Pi settings dialog");
});

test("closing session settings does not pop open diagnostics", async ({ page }) => {
  await page.route("**/api/pi/diagnostics", (route) => route.fulfill({ json: { diagnostics: { model: "anthropic/claude", thinkingLevel: "medium", availableModels: [{ provider: "anthropic", id: "claude" }], availableThinkingLevels: ["low", "medium"] } } }));
  await openTools(page);
  await page.getByRole("menuitem", { name: "Session settings" }).click();
  const reasoning = page.getByRole("dialog").locator(".pi-modal-summary .pi-pill");
  await expect(reasoning).toHaveText("medium");
  // The value keeps its pill styling instead of inheriting the uppercase summary label style.
  expect(await reasoning.evaluate((element) => getComputedStyle(element).textTransform)).toBe("capitalize");

  await page.keyboard.press("Escape");
  await expect(page.locator(".pi-modal-summary")).toHaveCount(0);
  await page.waitForTimeout(300);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Pi diagnostics" })).toHaveCount(0);
});

test("shows readable Pi diagnostics", async ({ page }) => {
  await page.route("**/api/pi/diagnostics", async (route) => {
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ diagnostics: { prKey: "github.com/o/r#1", cwd: "/tmp/pr", sessionFile: "/tmp/session.jsonl", sessionId: "abc", model: "anthropic/claude", thinkingLevel: "medium", activeTools: ["read", "bash"], availableModels: [{ provider: "anthropic", id: "claude" }], tools: [{ name: "read" }], lastPrompt: { chars: 42, startedAt: "now", preview: "Review this PR" }, sessions: [{ purpose: "inline-chat", ready: true, queued: false, promptState: { status: "running", elapsedMs: 12000, chars: 42, answerChars: 0 }, lastPrompt: { preview: "Inline question" } }] } }),
    });
  });

  await openTools(page);
  await page.getByRole("menuitem", { name: "Session diagnostics" }).click();
  await expect(page.getByRole("heading", { name: "Pi diagnostics" })).toBeVisible();
  const dialog = page.getByRole("dialog");
  await expect(dialog.locator("strong", { hasText: "anthropic/claude" })).toBeVisible();
  await expect(dialog.locator("dd", { hasText: "/tmp/pr" })).toBeVisible();
  await expect(dialog.locator(".prompt-preview", { hasText: "Review this PR" })).toBeVisible();
  await expect(dialog).toContainText("Pi runs");
  await expect(dialog).toContainText("inline-chat · ready");
  await expect(dialog).toContainText("running · 12s");
});

test("selects diff code text without opening a thread", async ({ page }) => {
  await openFirstFile(page);
  const code = page.locator(".file").first().locator(".diff-row.added code").first();
  await expect(code).toBeVisible();
  const box = await code.boundingBox();
  if (box == null) throw new Error("Diff code has no bounding box");
  const y = box.y + box.height / 2;
  await page.mouse.move(box.x + 4, y);
  await page.mouse.down();
  await page.mouse.move(Math.min(box.x + box.width - 4, box.x + 160), y, { steps: 8 });
  await page.mouse.up();
  await expect.poll(() => page.evaluate(() => window.getSelection()?.toString() ?? "")).not.toEqual("");
  await expect(page.locator(".local-thread")).toHaveCount(0);
});

test("reads one focus finding at a time without resolving or excluding folded findings", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await mockNativeTerminal(page);
  const rows = await openFileWithAddedRows(page, 2);
  const path = await rows.first().getAttribute("data-path");
  const first = await rows.first().getAttribute("data-line");
  const second = await rows.nth(1).getAttribute("data-line");
  await mockAnalysis(page, "focus-review", `## Focus areas
### ${path}:${first} — First finding
First explanation.
### ${path}:${second} — Second finding
Second explanation.`);
  await openSideTab(page, "Pi");
  await page.getByRole("button", { name: /^(Focus scan|Refresh focus scan)$/ }).click();
  const list = page.getByRole("list", { name: "Focus findings" });
  await expect(list.getByText("First explanation.")).toBeVisible();
  await expect(list.getByText("Second explanation.")).toBeHidden();
  const toggle = list.getByRole("button", { name: "Second finding", exact: true });
  await toggle.focus();
  await page.keyboard.press("Enter");
  await expect(list.getByText("First explanation.")).toBeHidden();
  await expect(list.getByText("Second explanation.")).toBeVisible();
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(page.locator(".focus-findings-count")).toHaveText("2 open · 0 resolved");
  await page.getByRole("button", { name: "Copy feedback prompt" }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toMatch(/First explanation\.[\s\S]*Second explanation\./);
});

test("adds a private reviewer comment from a focus finding without resolving it", async ({ page }) => {
  await mockNativeTerminal(page);
  const row = (await openFileWithAddedRows(page, 1)).first();
  const path = await row.getAttribute("data-path");
  const line = Number(await row.getAttribute("data-line"));
  await mockAnalysis(page, "focus-review", `## Focus areas
### ${path}:${line} — Check the caller
Investigate the supported caller.`);
  await openSideTab(page, "Pi");
  await page.getByRole("button", { name: /^(Focus scan|Refresh focus scan)$/ }).click();
  const button = { name: "Add comment: Check the caller" };
  await page.locator(".focus-area-inline").getByRole("button", button).click();
  const editor = page.getByRole("dialog", { name: "Comment on finding" });
  await expect(editor.getByRole("textbox")).toHaveValue("");
  await editor.getByRole("button", { name: "Cancel" }).click();
  await page.getByRole("list", { name: "Focus findings" }).getByRole("button", button).click();
  await expect(editor).toContainText(`${path}:${line}`);
  const body = "Which caller reaches this branch?";
  await editor.getByRole("textbox").fill(body);
  const saved = page.waitForResponse(response => response.url().endsWith("/api/draft-review/save") && response.request().postDataJSON().comments?.some((c: {body: string}) => c.body === body));
  await editor.getByRole("button", { name: "Add draft comment" }).click();
  const response = await saved;
  expect(response.ok()).toBeTruthy();
  expect(response.request().postDataJSON().comments).toContainEqual(expect.objectContaining({ path, line, side: "RIGHT", body }));
  await expect(page.locator(".focus-findings-count")).toHaveText("1 open · 0 resolved");
  await page.reload();
  await openSideTab(page, "Review");
  await expect(page.locator(".review-summary .draft-card", { hasText: body })).toBeVisible();
});

test("explains focus findings in both views, shows the repro and copies collapsed evidence", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await mockNativeTerminal(page);
  await openFirstFile(page);
  const file = page.locator(".file").first();
  const row = file.locator(".diff-row.added").first();
  const path = await row.getAttribute("data-path");
  const line = await row.getAttribute("data-line");
  if (path == null || line == null) throw new Error("Missing diff row target");
  const title = "Closing one tab discards another tab’s draft";
  const example = "With two tabs open, closing the first should keep the second draft. Instead, both drafts disappear.";
  const basis = "Reading the close handler shows it clears all drafts, not just the current tab.";
  const check = "Save a draft in each tab, close one, and check the remaining draft.";
  const trace = "clearDrafts removes entries for both tabs";
  const visual = "```review-visual\nExpected: Close first tab → Keep second draft\nActual: Close first tab → Clear both drafts\n```";
  const reproCall = "close_tab(tabs[0])  # expected: tabs[1].draft == 'b'";
  const repro = `\`\`\`python\ntabs = [open_tab(draft="a"), open_tab(draft="b")]\n${reproCall}\n\`\`\`\nPredicted from source; not run.`;
  const body = `${example}\n\n${basis}\n\n${check}\n\n${visual}\n\n### Repro\n${repro}\n\n### Evidence\n\n\`\`\`text\n${trace}\n\`\`\``;
  await mockAnalysis(page, "focus-review", `## Focus areas\n### ${path}:${line} — ${title}\n${body}`);
  await openSideTab(page, "Pi");
  await page.getByRole("button", { name: /^(Focus scan|Refresh focus scan)$/ }).click();
  const findings = page.getByRole("list", { name: "Focus findings" });
  await expect(page.locator(".focus-findings")).toContainText("1 open · 0 resolved");
  await file.locator(".file-summary-left").click();
  await expect(file.locator(".diff-row")).toHaveCount(0);
  await findings.getByRole("button", { name: `View diff: ${title}` }).click();
  const inline = page.locator(".focus-area-inline").filter({ hasText: title });
  await expect(inline).toBeInViewport();
  await expect(findings.locator(".focus-finding-link.active")).toHaveCount(1);
  for (const view of [findings, inline]) {
    for (const paragraph of [example, basis, check]) await expect(view.getByText(paragraph, { exact: true })).toBeVisible();
    const comparison = view.getByRole("figure", { name: "Path comparison" });
    await expect(comparison.getByRole("list", { name: "Expected" }).getByRole("listitem")).toHaveText(["Close first tab", "Keep second draft"]);
    await expect(comparison.getByRole("list", { name: "Actual" }).getByRole("listitem")).toHaveText(["Close first tab", "Clear both drafts"]);
    const reproSection = view.getByRole("region", { name: "Repro" });
    await expect(reproSection.locator("code", { hasText: reproCall })).toBeVisible();
    await expect(reproSection.getByText("Predicted from source; not run.")).toBeVisible();
    await reproSection.getByRole("button", { name: "Copy code" }).click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toContain(reproCall);
    const disclosure = view.locator("summary").filter({ hasText: "Evidence" });
    const evidence = view.locator("code", { hasText: trace });
    await expect(evidence).toBeHidden();
    await disclosure.focus();
    await page.keyboard.press("Enter");
    await expect(evidence).toBeVisible();
    await page.keyboard.press("Enter");
    await expect(evidence).toBeHidden();
  }
  await inline.getByRole("button", { name: `Add comment: ${title}` }).click();
  await page.getByRole("button", { name: "Insert repro" }).click();
  await expect.poll(() => page.getByRole("textbox", { name: "Review comment" }).inputValue()).toContain(reproCall);
  await page.getByRole("button", { name: "Cancel" }).click();
  await page.getByRole("button", { name: "Copy feedback prompt" }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toContain(body);
  await inline.getByRole("button", { name: `Resolve focus area: ${title}` }).click();
  await expect(page.locator(".focus-findings")).toContainText("0 open · 1 resolved");
  await expect(findings.locator(".focus-finding-link.resolved")).toHaveCount(1);
});

test("resolves local focus findings only after persistence and reopens them after reload", async ({ page }) => {
  await mockNativeTerminal(page);
  const row = (await openFileWithAddedRows(page, 1)).first();
  const path = await row.getAttribute("data-path");
  const line = await row.getAttribute("data-line");
  await mockAnalysis(page, "focus-review", `## Focus areas\n- ${path}:${line} — Resolution fixture\nCheck this contract.`);
  await openSideTab(page, "Pi");
  await page.getByRole("button", { name: /^(Focus scan|Refresh focus scan)$/ }).click();
  const focus = page.locator(".focus-area-inline");
  const resolve = focus.getByRole("button", { name: "Resolve focus area: Resolution fixture" });
  await expect(resolve).toBeVisible();
  await expect(row).toHaveClass(/focus-highlight/);
  const oldRow = page.locator(`.diff-row[data-path="${path}"][data-side="LEFT"][data-line="${line}"]`);
  await expect(oldRow).toBeVisible();
  await expect(oldRow).not.toHaveClass(/focus-highlight/);
  // Opening the row's comment rerenders its classes; the finding's highlight must survive that.
  await row.click();
  await expect(row).toHaveClass(/selected/);
  await expect(row).toHaveClass(/focus-highlight/);
  await page.keyboard.press("Escape");
  await expect(row).not.toHaveClass(/selected/);
  await page.route("**/api/focus-scan/progress", (route) => route.fulfill({ status: 500, json: { error: "Save rejected" } }));
  await resolve.click();
  await expect(page.getByRole("alert").filter({ hasText: "Save rejected" })).toBeVisible();
  await expect(resolve).toBeEnabled();
  await expect(focus).not.toHaveClass(/minimized/);
  await page.unroute("**/api/focus-scan/progress");
  await resolve.click();
  await expect(focus).toHaveClass(/minimized/);
  await expect(focus.getByRole("button", { name: "Reopen focus area: Resolution fixture" })).toBeVisible();
  await page.reload();
  await mockNativeTerminal(page);
  await expect(focus).toHaveClass(/minimized/);
  await focus.getByRole("button", { name: "Reopen focus area: Resolution fixture" }).click();
  await expect(focus).not.toHaveClass(/minimized/);
  await expect(focus.getByRole("button", { name: "Resolve focus area: Resolution fixture" })).toBeVisible();
});

/** The costlier page behind the explanation's options menu. */
async function openVisualPage(page: Page) {
  await page.getByRole("button", { name: "Guide options" }).click();
  await page.getByRole("menuitem", { name: "Visual page" }).click();
}

async function mockWalkthrough(page: Page) {
  const file = "src/widget.ts";
  const guideText = `### Inspect the change\n- ${file}:1 — New implementation\n- ${file}:2 — Check output\n- ${file}:9 — Outside patch\n- ${file}:2 — Inspect coverage for different sequence lengths`;
  await page.route("**/api/pr/open", async (route) => {
    const data = await (await route.fetch()).json();
    const guideReview = { id: "walkthrough-fixture", prKey: data.pr.key, headSha: data.pr.headSha, answer: guideText, stepStates: {} };
    const files = [{ filename: file, status: "modified", additions: 1, deletions: 1, changes: 2, patch: "@@ -1,2 +1,2 @@\n-old\n+new\n context" }];
    await route.fulfill({ json: { ...data, guideReview, files, focusScan: null } });
  });
  await page.route("**/api/analysis/start", (route) => {
    const { kind, prKey, headSha } = route.request().postDataJSON();
    if (kind !== "explain" && kind !== "code-walk") return route.fallback();
    const answer = kind === "explain" ? `Read ${file}:1.` : "<!doctype html><html><body>Visual explanation</body></html>";
    const record = { id: kind, prKey, headSha, answer };
    return route.fulfill({ json: { run: { status: "complete", kind, prKey, headSha, result: { kind, record } } } });
  });
  // Like the server, merge each step change into the saved progress.
  let stepStates = {};
  await page.route("**/api/guide-review/progress", (route) => {
    const payload = route.request().postDataJSON();
    stepStates = { ...stepStates, ...payload.stepStates };
    return route.fulfill({ json: { guide: { ...payload, stepStates, headSha: openedPr!.headSha, answer: guideText } } });
  });
}

test.describe("walkthrough", { tag: "@walkthrough" }, () => {
  test.describe.configure({ mode: "default" });
  test.beforeEach(async ({ page }) => { await page.getByRole("button", { name: "Guide", exact: true }).click(); });
  const start = (page: Page) => page.getByRole("button", { name: /^Walkthrough ·/ }).click();

  test("highlights only the HEAD side and reports a missing location", async ({ page }) => {
    await start(page);
    const cue = page.locator(".guide-step-highlight");
    await expect(cue).toHaveCount(1);
    await expect(cue).toHaveAttribute("data-side", "RIGHT");
    await cue.press("Enter");
    await expect(cue).toHaveCount(1);
    await page.getByRole("button", { name: /Outside patch/ }).click();
    await expect(page.getByRole("status").filter({ hasText: /not in the displayed diff/ })).toBeVisible();
    await expect(cue).toHaveCount(0);
  });

  test("completes only after every stop is reviewed, wrapping past the last", async ({ page }) => {
    await start(page);
    const stop = page.locator(".guide-active-stop");
    await stop.getByRole("checkbox").click();
    const last = page.locator(".guide-outline-stop").last();
    await last.click();
    const forward = page.locator(".guide-step-navigation button").last();
    await expect(forward).not.toContainText(/complete/i);
    await forward.click();
    await expect(stop).toContainText("Check output");
    await expect(page.locator(".guide-outline-head")).toContainText("2/4 reviewed");
    await stop.getByRole("checkbox").click();
    await forward.click();
    await expect(page.locator(".guide-outline-head")).toContainText("4/4 reviewed");
    await expect(page.getByRole("button", { name: /Walkthrough complete/ })).toBeDisabled();
  });

  test("keeps the current stop and allows retry after a failed save", async ({ page }) => {
    await start(page);
    const chapter = page.getByRole("button", { name: /Inspect the change/ });
    const gate = Promise.withResolvers<void>();
    await page.route("**/api/guide-review/progress", async route => {
      await gate.promise;
      await route.fulfill({ status: 503, json: { error: "Disk unavailable" } });
    }, { times: 1 });
    const stop = page.locator(".guide-active-stop");
    await stop.getByRole("checkbox").click();
    try {
      await expect(stop.getByRole("checkbox")).toBeDisabled();
      await expect(chapter).toBeDisabled();
    } finally { gate.resolve(); }
    await expect(page.getByText(/Saving guide progress failed: Disk unavailable/)).toBeVisible();
    await expect(stop).toContainText("New implementation");
    await expect(stop.getByRole("checkbox")).not.toBeChecked();
    await expect(page.locator(".guide-outline-head")).toContainText("0/4 reviewed");
    await stop.getByRole("checkbox").click();
    await expect(stop).toContainText("Check output");
    await expect(page.locator(".guide-outline-head")).toContainText("1/4 reviewed");
  });

  test("stop shortcuts keep working after clicking a stop in the route", async ({ page }) => {
    await start(page);
    const stop = page.locator(".guide-active-stop");
    await page.locator(".guide-outline-stop").nth(1).click();
    await expect(stop).toContainText("Check output");
    await page.keyboard.press("k");
    await expect(stop).toContainText("New implementation");
    await page.locator(".guide-outline-stop").nth(1).click();
    await page.keyboard.press("r");
    await expect(page.locator(".guide-outline-head")).toContainText("1/4 reviewed");
  });

  test("the walkthrough stays out of the explanation until asked for, and o returns to it", async ({ page }) => {
    const explanation = page.getByRole("link", { name: "src/widget.ts:1" });
    const route = page.getByRole("navigation", { name: "Review route" });
    await expect(explanation).toBeVisible();
    await expect(route).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Walkthrough · 4 stops" })).toBeVisible();
    await page.keyboard.press("j");
    await expect(page.locator(".guide-active-stop")).toContainText("New implementation");
    await page.keyboard.press("r");
    await expect(route.getByText("1/4 reviewed")).toBeVisible();
    await page.keyboard.press("o");
    await expect(explanation).toBeVisible();
    await expect(route).toHaveCount(0);
    // Resumes at the first stop not yet reviewed.
    await page.getByRole("button", { name: "Walkthrough · 1/4 reviewed" }).click();
    await expect(page.locator(".guide-active-stop")).toContainText("Check output");
  });

  test("offers progress and direct stop navigation on narrow screens", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await start(page);
    const route = page.getByRole("navigation", { name: "Review route" });
    await expect(route.getByText("0/4 reviewed")).toBeVisible();
    await route.scrollIntoViewIfNeeded();
    await expect(route.getByRole("button", { name: "Refresh walkthrough" })).toBeInViewport({ ratio: 1 });
    await route.getByRole("combobox").selectOption({ label: "Check output" });
    await expect(page.locator(".guide-active-stop")).toContainText("Check output");
    await expect(route.getByText("0/4 reviewed")).toBeVisible();
  });

  test("keeps the Guide's actions on screen at 390px", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    for (const name of [/^Walkthrough ·/, "Guide options"]) {
      await expect(page.getByRole("button", { name })).toBeInViewport({ ratio: 1 });
    }
    await openVisualPage(page);
    for (const name of ["← Explanation", "Open in new tab", "Refresh visual page"]) {
      await expect(page.getByRole("button", { name })).toBeInViewport({ ratio: 1 });
    }
  });

  test("an explanation source link opens the editor once per activation", async ({ page }) => {
    let opens = 0;
    await page.route("**/api/file/open", (route) => { opens++; return route.fulfill({ status: 503, json: { error: "Editor unavailable" } }); });
    const link = page.getByRole("link", { name: "src/widget.ts:1" });
    await link.click();
    await expect.poll(() => opens).toBe(1);
    await expect(page.getByRole("alert").filter({ hasText: "Editor unavailable" })).toBeVisible();
    await link.press("Enter");
    await expect.poll(() => opens).toBe(2);
  });

  test("keeps artifacts and progress visible when refresh fails", async ({ page }) => {
    const explanation = page.getByRole("link", { name: "src/widget.ts:1" });
    const visual = page.frameLocator("iframe.overview-page-frame").getByText("Visual explanation");
    await expect(explanation).toBeVisible();
    await page.route("**/api/analysis/start", route => route.request().postDataJSON().force ? route.fulfill({ status: 503, json: { error: "Refresh timed out" } }) : route.fallback());
    await page.getByRole("button", { name: "Guide options" }).click();
    await page.getByRole("menuitem", { name: "Refresh explanation" }).click();
    await expect(page.getByText(/Explanation failed: Refresh timed out/)).toBeVisible();
    await expect.soft(explanation).toBeVisible({ timeout: 1000 });
    await openVisualPage(page);
    await expect(visual).toBeVisible();
    await page.getByRole("button", { name: "Refresh visual page" }).click();
    await expect(page.getByText(/Visual page failed: Refresh timed out/)).toBeVisible();
    await expect.soft(visual).toBeVisible({ timeout: 1000 });
    await page.getByRole("button", { name: "← Explanation" }).click();
    await start(page);
    await page.locator(".guide-active-stop").getByRole("checkbox").click();
    await page.getByRole("button", { name: "Refresh walkthrough" }).click();
    await expect(page.getByText(/Walkthrough failed: Refresh timed out/)).toBeVisible();
    await expect.soft(page.locator(".guide-outline-head")).toContainText("1/4 reviewed", { timeout: 1000 });
    await expect(page.locator(".guide-active-stop")).toContainText("Check output", { timeout: 1000 });
  });

  test("a long stop title does not clip the route count", async ({ page }) => {
    await start(page);
    const route = page.getByRole("navigation", { name: "Review route" });
    const count = route.getByText("0/4 reviewed");
    const box = (await route.boundingBox())!;
    const label = (await count.boundingBox())!;
    expect(label.x + label.width).toBeLessThanOrEqual(box.x + box.width);
    await expect(route.locator(".guide-outline-stop").first()).toHaveAttribute("aria-current", "step");
    await expect(route.getByRole("button", { name: /Inspect the change/ })).toHaveAttribute("aria-expanded", "true");
  });
});

test("the walkthrough is built only on request, and a failed build leaves the explanation readable", async ({ page }) => {
  // Neither run is saved, so later tests still start without an explanation or walkthrough.
  const kinds: AnalysisKind[] = [];
  await page.route("**/api/analysis/start", async (route) => {
    const input = route.request().postDataJSON() as { prKey: string; headSha: string; kind: AnalysisKind };
    kinds.push(input.kind);
    const base = { id: `unsaved-${input.kind}`, prKey: input.prKey, headSha: input.headSha, kind: input.kind, startedAt: new Date().toISOString() };
    if (input.kind === "guide-review") return route.fulfill({ json: { run: { ...base, status: "invalid", error: "The walkthrough contains missing or invalid review stops." } } });
    if (input.kind !== "explain") return route.fallback();
    const record = { id: "unsaved-explain", prKey: input.prKey, headSha: input.headSha, answer: "Only the explanation.", createdAt: base.startedAt, updatedAt: base.startedAt };
    await route.fulfill({ json: { run: { ...base, status: "complete", result: { kind: "explain", record } } } });
  });
  await page.getByRole("button", { name: "Guide", exact: true }).click();
  const guide = page.getByRole("main", { name: "Guided review" });
  await expect(guide.getByText("Only the explanation.")).toBeVisible();
  expect(kinds).toEqual(["explain"]);
  await guide.getByRole("button", { name: "Build walkthrough" }).click();
  await expect(guide.getByRole("alert").filter({ hasText: "missing or invalid review stops" })).toBeVisible();
  await expect(guide.getByText("Only the explanation.")).toBeVisible();
  await expect(guide.getByRole("button", { name: "Build walkthrough" })).toBeEnabled();
});

test("the Guide opens on the explanation, whose diagrams are plain figures that enlarge to pan and zoom", async ({ page }) => {
  let explainRequests = 0;
  await mockAnalysis(page, "explain", () => {
    explainRequests += 1;
    return "Widens the CPU micro-GEMM tiles so Q @ Kᵀ takes the faster kernel.\n\n```mermaid\nflowchart TD\n  a[unpacked path] --> b{q_len < 16?}\n  b -- yes --> c[1x16]\n  b -- no --> d[8 x block_n]\n```\n\n### Wider tiles pass the cost check\n\n```diff\n- BLOCK_M = 1  -> 24 * 1 > D is false\n+ BLOCK_M = 8  -> 24 * 8 > D is true\n```";
  });
  await page.getByRole("button", { name: "Guide", exact: true }).click();
  const guide = page.getByRole("main", { name: "Guided review" });
  await expect(guide.getByRole("heading", { name: "Wider tiles pass the cost check" })).toBeVisible();
  await expect(guide.locator(".overview-text .md-diff-add")).toHaveText("+ BLOCK_M = 8  -> 24 * 8 > D is true");
  await expect(guide.locator(".overview-text .md-diff-del")).toHaveCount(1);
  await expect(guide.locator("iframe.overview-page-frame")).toHaveCount(0);

  const figure = guide.locator(".mermaid-figure");
  await expect(figure.locator("svg").first()).toBeVisible();
  await expect(page.locator(".mermaid-zoom-controls")).toHaveCount(0);
  await figure.getByRole("button", { name: "Enlarge diagram" }).click();
  const dialog = page.getByRole("dialog", { name: "Diagram" });
  const zoom = dialog.locator(".mermaid-zoom-controls > span");
  const canvas = (await dialog.locator(".mermaid-viewport").boundingBox())!;
  const drawing = (await dialog.locator(".mermaid-rendered svg").boundingBox())!;
  expect(drawing.y).toBeGreaterThanOrEqual(canvas.y);
  expect(drawing.y + drawing.height).toBeLessThanOrEqual(canvas.y + canvas.height);
  const ids = await page.locator(".mermaid-rendered svg").evaluateAll((svgs) => svgs.map((svg) => svg.id));
  expect(new Set(ids).size).toBe(2);
  const fitted = await zoom.textContent();
  await page.mouse.move(canvas.x + canvas.width / 2, canvas.y + canvas.height / 2);
  await page.mouse.down();
  await page.mouse.move(canvas.x + canvas.width / 2 + 60, canvas.y + canvas.height / 2);
  await page.mouse.up();
  await expect.poll(async () => (await dialog.locator(".mermaid-rendered svg").boundingBox())!.x - drawing.x).toBeCloseTo(60, 0);
  await page.keyboard.down("Control");
  await page.mouse.wheel(0, -200);
  await page.keyboard.up("Control");
  await expect(zoom).not.toHaveText(fitted!);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(guide.getByRole("heading", { name: "Wider tiles pass the cost check" })).toBeVisible();
  expect(explainRequests).toBe(1);
});

test("panning a diagram enlarged from a comment preview keeps the comment open", async ({ page }) => {
  const rows = await openFileWithAddedRows(page, 1);
  await rows.first().click();
  const thread = page.locator(".local-thread");
  await thread.getByRole("textbox", { name: "Review comment" }).fill("```mermaid\nflowchart LR\n  a --> b\n```");
  await thread.getByRole("tab", { name: "Preview" }).click();
  await thread.getByRole("button", { name: "Enlarge diagram" }).click();
  const dialog = page.getByRole("dialog", { name: "Diagram" });
  await dialog.locator(".mermaid-viewport").click();
  await dialog.getByRole("button", { name: "Fit" }).click();
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(thread).toBeVisible();
});

test("a rebuilt walkthrough opens at its own first stop, not at the old one's position", { tag: "@walkthrough" }, async ({ page }) => {
  await page.route("**/api/analysis/start", (route) => {
    const { kind, prKey, headSha } = route.request().postDataJSON();
    if (kind !== "guide-review") return route.fallback();
    const answer = "### Rebuilt chapter\n- src/widget.ts:2 — Rebuilt first stop\n- src/widget.ts:1 — Rebuilt second stop";
    return route.fulfill({ json: { run: { status: "complete", kind, prKey, headSha, result: { kind, record: { id: "rebuilt", prKey, headSha, answer, stepStates: {} } } } } });
  });
  await page.getByRole("button", { name: "Guide", exact: true }).click();
  await page.getByRole("button", { name: /^Walkthrough ·/ }).click();
  await page.locator(".guide-outline-stop").nth(1).click();
  await expect(page.locator(".guide-active-stop")).toContainText("Check output");
  await page.getByRole("button", { name: "Refresh walkthrough" }).click();
  await expect(page.locator(".guide-active-stop")).toContainText("Rebuilt first stop");
});

test("runs a separate focus areas review and opens native focus terminals", async ({ page }) => {
  await mockNativeTerminal(page);
  await openFirstFile(page);
  const row = page.locator(".file").first().locator(".diff-row.added").first();
  const path = await row.getAttribute("data-path");
  const line = await row.getAttribute("data-line");
  if (path == null || line == null) throw new Error("Missing diff row target");
  await page.locator(".file").first().locator(".file-summary-left").click();
  await expect(page.locator(".file").first().locator(".diff-row")).toHaveCount(0);

  await mockAnalysis(page, "focus-review", `## Focus areas\n1. convention mismatch\n- ${path}:${line}-${Number.parseInt(line, 10) + 1} — check whether this matches local tiling conventions.`);

  await openSideTab(page, "Pi");
  await page.getByRole("button", { name: "Focus scan" }).click();

  const focusArea = page.locator(".focus-area-inline");
  await expect(focusArea).toContainText("tiling conventions");
  await focusArea.getByRole("button", { name: "Collapse" }).click();
  const collapsedFocusArea = page.locator(".focus-area-collapsed");
  await expect(collapsedFocusArea).toBeVisible();
  await collapsedFocusArea.getByRole("button", { name: /^Expand focus area:/ }).focus();
  await page.keyboard.press("Enter");
  await expect(focusArea.locator(".pi-native-terminal.compact")).toHaveCount(0);
  await focusArea.getByRole("button", { name: "Ask Pi about this focus area" }).click();
  await expect(focusArea.locator(".pi-native-terminal.compact")).toBeVisible();
  await expect(focusArea.getByRole("textbox", { name: "Terminal input" })).toBeFocused();
  await expect(focusArea.getByRole("button", { name: "Use chat" })).toHaveCount(0);
  await expect(focusArea.getByPlaceholder("Write a draft comment or ask Pi about this focus area")).toHaveCount(0);
  // Maximize lifts the same terminal over the page (no reconnect) and restores it in place.
  await focusArea.locator(".pi-native-terminal-surface").evaluate((element) => { (window as unknown as { __focusTerminal: Element }).__focusTerminal = element; });
  const slotHeight = await focusArea.locator(".inline-pi-slot").evaluate((element) => element.getBoundingClientRect().height);
  await focusArea.getByRole("button", { name: "Maximize Pi terminal" }).click();
  const maximized = page.locator(".inline-pi.pi-maximized");
  await expect(maximized).toBeVisible();
  const viewport = page.viewportSize()!;
  const box = (await maximized.boundingBox())!;
  expect(box.width).toBeGreaterThan(viewport.width * 0.9);
  expect(box.height).toBeGreaterThan(viewport.height * 0.9);
  expect(await focusArea.locator(".inline-pi-slot").evaluate((element) => element.getBoundingClientRect().height)).toBeCloseTo(slotHeight, 0);
  await expect(maximized).toContainText(`Pi · `);
  // Escape stays with Pi while the terminal has focus; outside it, Escape restores.
  await maximized.getByRole("textbox", { name: "Terminal input" }).focus();
  await page.keyboard.press("Escape");
  await expect(maximized).toBeVisible();
  await maximized.getByRole("button", { name: "Maximize Pi terminal" }).focus();
  await page.keyboard.press("Escape");
  await expect(maximized).toHaveCount(0);
  expect(await focusArea.locator(".pi-native-terminal-surface").evaluate((element) => element === (window as unknown as { __focusTerminal: Element }).__focusTerminal)).toBe(true);

  await expect(page.locator(".ai-review .focus-area-links")).toHaveCount(0);
  await expect(row).toHaveClass(/focus-highlight-active/);

  let guideRequests = 0;
  let overviewRequests = 0;
  await mockAnalysis(page, "code-walk", () => {
    overviewRequests += 1;
    // The script posts a chip message unprompted; only a click may open the editor.
    return `<!doctype html><html><head><style>:root[data-theme="dark"] h2 { color: rgb(1, 2, 3); }</style></head><body><h2>1. Walk map</h2><a href="#" data-ref="${path}:${line}">${path}:${line}</a><script>parent.postMessage({ type: "pi-review-ref", ref: "Makefile:1" }, "*")</script></body></html>`;
  });
  await mockAnalysis(page, "explain", "What it does.");
  await mockAnalysis(page, "guide-review", () => {
    guideRequests += 1;
    return `## Review guide\n### 1. Core path\nFollow the implementation from selection through validation.\n- ${path}:${line}-${Number.parseInt(line, 10) + 1} — Core implementation\n  Start with the changed tiling condition and follow how it selects the implementation path.\n- ${path}:${line} — Validation path\n  Finish by checking that tests cover the intended behavior.`;
  });
  await page.route(/\/api\/file\/open$/, (route) => route.fulfill({ json: { target: "opened" } }));
  const editorOpens: unknown[] = [];
  page.on("request", (request) => { if (request.url().endsWith("/api/file/open")) editorOpens.push(request.postDataJSON()); });
  await page.getByRole("button", { name: "Guide", exact: true }).click();
  const guide = page.getByRole("main", { name: "Guided review" });
  await guide.getByRole("button", { name: "Build walkthrough" }).click();
  await expect(guide.getByRole("button", { name: "Walkthrough · 2 stops" })).toBeVisible();
  // The visual page is themed like the app.
  await openVisualPage(page);
  const overviewPage = guide.frameLocator("iframe.overview-page-frame");
  await expect(guide.locator("iframe.overview-page-frame")).toHaveAttribute("sandbox", "allow-scripts");
  await expect(overviewPage.getByRole("heading", { name: "1. Walk map" })).toHaveCSS("color", "rgb(1, 2, 3)");
  // The page's own load-time post, inside the menu click's activation window, opens nothing.
  await page.waitForTimeout(300);
  expect(editorOpens).toEqual([]);
  const [opened] = await Promise.all([page.waitForRequest(/\/api\/file\/open$/), overviewPage.getByRole("link", { name: `${path}:${line}` }).click()]);
  expect(opened.postDataJSON()).toMatchObject({ path, line: Number.parseInt(line, 10) });
  expect(editorOpens).toHaveLength(1);
  await page.keyboard.press("j");
  await expect(guide.getByRole("heading", { name: "Core path" })).toBeVisible();
  await expect(guide.getByRole("heading", { name: "Core implementation" })).toBeVisible();
  await expect(guide).toContainText(`${path}:${line}`);
  await expect(guide.locator(".guide-live-diff .file")).toBeVisible();
  const highlightedRow = guide.locator(".guide-live-diff .diff-row.guide-step-highlight.added").first();
  await expect(highlightedRow).toBeVisible();
  // The guide cue must paint on the cells: added/deleted cell backgrounds hide a row-only rail.
  await expect(highlightedRow.locator(".code-cell")).not.toHaveCSS("background-image", "none");
  await expect(highlightedRow.locator(".num").first()).not.toHaveCSS("box-shadow", "none");
  await expect(highlightedRow.locator(".num").first()).toHaveCSS("font-weight", "600");
  await expect(guide.locator(".diff-row.context:not(.guide-step-highlight) .code-cell").first()).toHaveCSS("background-image", "none");
  await guide.locator(".guide-live-diff").getByRole("button", { name: "Ask Pi about this focus area" }).click();
  await expect(guide.locator(".guide-live-diff .pi-native-terminal.compact")).toBeVisible();
  const liveDiffSize = await guide.locator(".guide-live-diff").evaluate((diff) => ({ clientHeight: diff.clientHeight, scrollHeight: diff.scrollHeight }));
  expect(liveDiffSize.clientHeight).toBeLessThanOrEqual(800);
  expect(liveDiffSize.scrollHeight).toBeGreaterThan(liveDiffSize.clientHeight);
  await expect(guide.locator(".guide-live-diff").getByRole("button", { name: "Expand lines above" }).first()).toBeVisible();
  await expect(guide.locator(".guide-code")).toHaveCount(0);
  await page.setViewportSize({ width: 820, height: 900 });
  expect(await guide.locator(".guide-workspace").evaluate((workspace) => getComputedStyle(workspace).gridTemplateColumns.split(" ").length)).toBe(1);
  await expect(guide.locator(".guide-live-diff .pi-native-terminal.compact")).toBeVisible();
  const progressSave = page.waitForResponse((response) => response.url().endsWith("/api/guide-review/progress"));
  await guide.getByRole("checkbox", { name: "Mark stop reviewed" }).click();
  expect((await progressSave).ok()).toBe(true);
  await expect(guide).toContainText("1/2");
  await expect(guide.locator(".guide-active-stop")).toContainText("Validation path");
  const completeSave = page.waitForResponse((response) => response.url().endsWith("/api/guide-review/progress"));
  await guide.getByRole("button", { name: "Mark reviewed", exact: true }).click();
  expect((await completeSave).ok()).toBe(true);
  await expect(guide.getByRole("button", { name: "Walkthrough complete" })).toBeDisabled();
  await expect(guide).toContainText("2/2");

  await page.keyboard.press("k");
  await expect(guide.locator(".guide-active-stop")).toContainText("Core implementation");
  await page.keyboard.press("j");
  await expect(guide.locator(".guide-active-stop")).toContainText("Validation path");

  await guide.getByRole("combobox", { name: "Review route stop" }).selectOption("explanation");
  await openVisualPage(page);
  await expect(overviewPage.getByRole("heading", { name: "1. Walk map" })).toBeVisible();

  await page.reload();
  await expect(page.locator(".review-layout")).toBeVisible({ timeout: 60_000 });
  await page.getByRole("button", { name: "Guide", exact: true }).click();
  await page.getByRole("button", { name: "Walkthrough · 2/2 reviewed" }).click();
  await expect(page.getByRole("main", { name: "Guided review" })).toContainText("2/2 stops");
  await expect(page.getByRole("main", { name: "Guided review" }).locator(".guide-live-diff .file")).toBeVisible();
  await page.getByRole("combobox", { name: "Review route stop" }).selectOption("explanation");
  await openVisualPage(page);
  await expect(page.getByRole("main", { name: "Guided review" }).frameLocator("iframe.overview-page-frame").getByRole("heading", { name: "1. Walk map" })).toBeVisible();
  expect(overviewRequests).toBe(1);
  // Focus terminals open on demand, so keep the page taller than the viewport for the sticky check.
  await page.setViewportSize({ width: 820, height: 480 });
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  const modeBarTop = await page.locator(".review-bar").evaluate((bar) => bar.getBoundingClientRect().top);
  expect(modeBarTop).toBeGreaterThanOrEqual(-1);
  expect(modeBarTop).toBeLessThanOrEqual(1);
  expect(guideRequests).toBe(1);
});

test("marking a file viewed collapses it without jumping to the active focus area", async ({ page }) => {
  const focusRow = (await openFileWithAddedRows(page, 1)).first();
  const focusPath = await focusRow.getAttribute("data-path");
  const focusLine = await focusRow.getAttribute("data-line");
  if (focusPath == null || focusLine == null) throw new Error("Missing focus row target");
  const focusFile = focusRow.locator("xpath=ancestor::section[contains(concat(' ', normalize-space(@class), ' '), ' file ')][1]");
  await focusFile.locator(".file-summary-left").click();
  await expect(focusFile.locator(".diff-row")).toHaveCount(0);

  await mockAnalysis(page, "focus-review", `## Focus areas\n1. active finding\n- ${focusPath}:${focusLine}-${Number.parseInt(focusLine, 10) + 1} — check this line.`);
  await page.route("**/api/file/viewed", async (route) => {
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ ok: true }) });
  });

  await openSideTab(page, "Pi");
  await page.getByRole("button", { name: /Focus scan|Refresh focus scan/ }).click();
  await expect(page.locator(".focus-area-inline")).toContainText("check this line");
  await expect(focusRow).toHaveClass(/focus-highlight-active/);

  const files = page.locator(".file");
  let otherFileIndex = -1;
  for (let index = 0; index < await files.count(); index += 1) {
    if (await files.nth(index).locator(".file-path").textContent() !== focusPath) {
      otherFileIndex = index;
      break;
    }
  }
  expect(otherFileIndex).toBeGreaterThanOrEqual(0);
  const otherFile = files.nth(otherFileIndex);
  if (await otherFile.locator(".diff-row").count() === 0) await otherFile.locator(".file-summary-left").click();
  await expect(otherFile.locator(".diff-row").first()).toBeVisible();
  await otherFile.locator(".viewed-toggle input").scrollIntoViewIfNeeded();
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await page.evaluate(() => {
    const state = window as typeof window & { scrollIntoViewCalls: number; scrollIntoViewTargets: string[] };
    state.scrollIntoViewCalls = 0;
    state.scrollIntoViewTargets = [];
    Element.prototype.scrollIntoView = function scrollSpy(this: Element) {
      state.scrollIntoViewCalls += 1;
      state.scrollIntoViewTargets.push(`${this.tagName.toLowerCase()}.${this.className.toString().split(" ").slice(0, 4).join(".")}#${new Error().stack?.split("\n").slice(1, 3).join(" | ") ?? ""}`);
    };
  });

  await otherFile.locator(".viewed-toggle input").click();
  await expect(otherFile.locator(".diff-row")).toHaveCount(0);
  expect(await page.evaluate(() => (window as typeof window & { scrollIntoViewTargets: string[] }).scrollIntoViewTargets)).toEqual([]);
});

test("keeps a viewed unchanged file collapsed when the review reopens", async ({ page }) => {
  const row = (await openFileWithAddedRows(page, 1)).first();
  const file = row.locator("xpath=ancestor::section[contains(concat(' ', normalize-space(@class), ' '), ' file ')][1]");
  const filePath = await file.locator(".file-path").textContent();
  if (filePath == null) throw new Error("Missing file path");

  const viewedSaved = page.waitForResponse((response) => response.url().endsWith("/api/file/viewed"));
  await file.locator(".viewed-toggle input").click();
  await viewedSaved;
  await expect(file.locator(".diff-row")).toHaveCount(0);

  await page.reload();
  await expect(page.locator(".review-layout")).toBeVisible({ timeout: 60_000 });
  const reopened = page.locator(".file").filter({ has: page.locator(".file-path", { hasText: filePath }) }).first();
  await expect(reopened.locator(".viewed-toggle input")).toBeChecked();
  await expect(reopened.locator(".diff-row")).toHaveCount(0);

  // Clear the viewed flag so later tests see the default expanded state.
  const viewedCleared = page.waitForResponse((response) => response.url().endsWith("/api/file/viewed"));
  await reopened.locator(".viewed-toggle input").click();
  await viewedCleared;
});

test("keeps focus resolution controls inline, not duplicated in the Pi panel", async ({ page }) => {
  await mockNativeTerminal(page);
  const rows = await openFileWithAddedRows(page, 2);
  const firstPath = await rows.nth(0).getAttribute("data-path");
  const firstLine = await rows.nth(0).getAttribute("data-line");
  const secondPath = await rows.nth(1).getAttribute("data-path");
  const secondLine = await rows.nth(1).getAttribute("data-line");
  if (firstPath == null || firstLine == null || secondPath == null || secondLine == null) throw new Error("Missing diff row targets");

  await mockAnalysis(page, "focus-review", `## Focus areas\n1. first finding\n- ${firstPath}:${firstLine} — check first.\n2. second finding\n- ${secondPath}:${secondLine} — check second.`);

  await openSideTab(page, "Pi");
  await page.getByRole("button", { name: "Focus scan" }).click();
  await expect(page.locator(".focus-area-inline")).toHaveCount(2);
  await expect(page.locator(".ai-review .focus-area-links")).toHaveCount(0);
  await expect(page.locator(".ai-review .focus-area-resolve")).toHaveCount(0);
  const firstProgress = page.waitForResponse((response) => response.url().endsWith("/api/focus-scan/progress"));
  await page.locator(".focus-area-inline").getByRole("button", { name: "Resolve focus area: check first." }).click();
  expect((await firstProgress).ok()).toBe(true);
  const secondProgress = page.waitForResponse((response) => response.url().endsWith("/api/focus-scan/progress"));
  await page.locator(".focus-area-inline").getByRole("button", { name: "Resolve focus area: check second." }).click();
  expect((await secondProgress).ok()).toBe(true);

  await expect(page.locator(".focus-area-inline.minimized")).toHaveCount(2);
  await expect(page.locator(".focus-area-inline").getByRole("button", { name: /^Reopen focus area:/ })).toHaveCount(2);
  await expect(page.locator(".ai-review").getByRole("button", { name: "Collapse all", exact: true })).toHaveCount(0);
});

test("keeps a clean focus scan compact when the Pi panel is focused", async ({ page }) => {
  await mockAnalysis(page, "focus-review", "No focus areas found.");

  await page.setViewportSize({ width: 1600, height: 1200 });
  await openSideTab(page, "Pi");
  await page.getByRole("button", { name: "Focus review panel" }).click();
  await page.getByRole("button", { name: "Focus scan" }).click();

  const panel = page.locator(".ai-review");
  await expect(panel).toContainText("Focus scan clean");
  await expect(page.locator(".focus-area-inline")).toHaveCount(0);
  const actionBox = await panel.locator(".pi-actions").boundingBox();
  const terminalBox = await panel.locator(".pi-terminal-session").boundingBox();
  const actionButtons = panel.locator(".pi-action > button");
  await expect(actionButtons).toHaveCount(2);
  const buttonBoxes = await actionButtons.evaluateAll((buttons) => buttons.map((button) => button.getBoundingClientRect().height));
  if (actionBox == null || terminalBox == null) throw new Error("Missing compact Pi layout");
  expect(actionBox.height).toBeLessThan(80);
  expect(Math.max(...buttonBoxes)).toBeLessThan(40);
  expect(terminalBox.height).toBeGreaterThan(500);
});

test("accepts a clean focus conclusion and preserves investigation limitations", async ({ page }) => {
  await mockNativeTerminal(page);
  await mockAnalysis(page, "focus-review", "Checked nearby tests. Could not independently rerun CUDA/NCCL on macOS.No focus areas found.");
  await openSideTab(page, "Pi");
  const panel = page.locator(".ai-review");
  await panel.getByRole("button", { name: /Focus scan|Refresh focus scan/ }).click();
  await expect(panel).toContainText("Focus scan clean");
  await expect(panel.getByRole("alert")).toHaveCount(0);
  await panel.getByText("Scan notes", { exact: true }).click();
  await expect(panel.locator(".focus-review-note .markdown")).toContainText("Could not independently rerun CUDA/NCCL on macOS.");
});

test("shows an inconclusive investigation as a limitation, not a clean or invalid scan", async ({ page }) => {
  const answer = "Investigation inconclusive: verifying the dispatch path requires a CUDA build unavailable here.";
  await mockNativeTerminal(page);
  await mockAnalysis(page, "focus-review", answer);
  await openSideTab(page, "Pi");
  const panel = page.locator(".ai-review");
  await panel.getByRole("button", { name: /Focus scan|Refresh focus scan/ }).click();
  await expect(panel.getByRole("status").filter({ hasText: answer })).toBeVisible();
  await expect(panel).not.toContainText("Focus scan clean");
  await expect(panel).not.toContainText("could not be validated");
});

for (const status of ["failed", "invalid"] as const) {
  test(`does not show ${status} focus scans as clean and exposes the diagnostic`, async ({ page }) => {
    await mockAnalysis(page, "focus-review", "No focus areas found.");
    await openSideTab(page, "Pi");
    const panel = page.locator(".ai-review");
    await panel.getByRole("button", { name: /Focus scan|Refresh focus scan/ }).click();
    await expect(panel).toContainText("Focus scan clean");

    const diagnostic = status === "failed" ? "Focus analysis provider failed." : "Focus response did not contain valid locations or an explicit empty result.";
    const rawAnswer = "No focus areas found. All good.";
    await page.route("**/api/analysis/start", async (route) => {
      const input = route.request().postDataJSON();
      if (input.kind !== "focus-review") return route.fallback();
      const run: AnalysisRun = { id: `focus-${status}`, prKey: input.prKey, headSha: input.headSha, kind: "focus-review", status, startedAt: new Date().toISOString(), error: diagnostic, rawAnswer };
      await route.fulfill({ json: { run } });
    });
    await panel.getByRole("button", { name: /Focus scan|Refresh focus scan/ }).click();
    const alert = panel.getByRole("alert");
    await expect(alert).toContainText("Review analysis failed.");
    await expect(alert).toContainText(diagnostic);
    await expect(panel.getByText("Focus scan clean", { exact: false })).toHaveCount(0);
    await expect(panel.getByRole("status").filter({ hasText: "Previously selected scan: clean." })).toBeVisible();
    await alert.getByText("Raw response", { exact: true }).click();
    await expect(alert.locator("pre")).toHaveText(rawAnswer);
  });
}

test("runs the right-sidebar Pi review beside the native terminal", async ({ page }) => {
  await mockNativeTerminal(page);
  await page.setViewportSize({ width: 2000, height: 1000 });
  let openedFile: unknown = null;
  await page.route(/\/api\/file\/open$/, async (route) => {
    openedFile = route.request().postDataJSON();
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ target: "opened" }) });
  });
  const visual = "```review-visual\nAligned: Load full tile → Write all lanes\nRemainder: Load partial tile → Mask tail lanes\n```";
  let reviewAnswer = `- **Correctness:** inspect \`csrc/flash_attn/src/flash_fwd_kernel.h:1276\`.\n\n${visual}`;
  await mockAnalysis(page, "main-review", () => reviewAnswer);

  await openSideTab(page, "Pi");
  await page.getByRole("button", { name: /Full review|Refresh findings/ }).click();

  const panel = page.locator(".ai-review");
  await expect(panel).toContainText("Correctness:");
  const comparison = panel.locator(".general-review").getByRole("figure", { name: "Path comparison" });
  await expect(comparison.getByRole("list", { name: "Aligned" }).getByRole("listitem")).toHaveText(["Load full tile", "Write all lanes"]);
  await expect(comparison.getByRole("list", { name: "Remainder" }).getByRole("listitem")).toHaveText(["Load partial tile", "Mask tail lanes"]);
  const reviewBox = await panel.locator(".ai-review-response").boundingBox();
  const terminalBox = await panel.locator(".pi-terminal-session").boundingBox();
  if (reviewBox == null || terminalBox == null) throw new Error("Missing Pi review layout");
  expect(reviewBox.y + reviewBox.height).toBeLessThanOrEqual(terminalBox.y + 1);
  await Promise.all([
    page.waitForRequest(/\/api\/file\/open$/),
    panel.getByRole("link", { name: "csrc/flash_attn/src/flash_fwd_kernel.h:1276" }).click(),
  ]);
  expect(openedFile).toMatchObject({ path: "csrc/flash_attn/src/flash_fwd_kernel.h", line: 1276 });
  await panel.getByRole("button", { name: "Expand General review to full screen" }).click();
  const fullscreenReview = page.getByRole("dialog", { name: "General review" });
  await expect(fullscreenReview).toContainText("Correctness:");
  const dialogBox = await fullscreenReview.boundingBox();
  expect(dialogBox?.width ?? 0).toBeGreaterThan(1800);
  await page.keyboard.press("Escape");
  await expect(fullscreenReview).toHaveCount(0);
  await expect(panel.locator(".general-review")).toHaveAttribute("open", "");
  reviewAnswer = "- **Tests:** rerun the CUDA smoke test.\n\n```review-visual\nLegacy path with <strong>literal text</strong>\n```";
  await panel.getByRole("button", { name: "Refresh findings" }).click();
  await expect(panel.getByText("CUDA smoke test")).toBeVisible();
  await expect(panel.getByText("Legacy path with <strong>literal text</strong>", { exact: true })).toBeVisible();
  await expect(panel.getByRole("button", { name: "Use chat" })).toHaveCount(0);
  await expect(panel.getByPlaceholder("Message Pi…")).toHaveCount(0);

  await panel.getByRole("button", { name: "Focus terminal" }).click();
  await expect(panel).toHaveClass(/terminal-focused/);
  await expect(panel.locator(".pi-actions")).toBeHidden();
  await expect(panel.locator(".ai-review-response")).toBeHidden();
  const focusedSide = await page.locator(".side").boundingBox();
  const focusedTerminal = await panel.locator(".pi-terminal-session").boundingBox();
  if (focusedSide == null || focusedTerminal == null) throw new Error("Missing focused Pi terminal layout");
  expect(focusedTerminal.width).toBeGreaterThan(focusedSide.width * 0.95);
  await expect(panel.getByRole("textbox", { name: "Terminal input" })).toBeInViewport();

  await panel.getByRole("button", { name: "Show review context" }).click();
  await expect(panel).not.toHaveClass(/terminal-focused/);
});

/** Reopen the PR with a long finding and a long general review, and show its Pi tab. */
async function openStackedPiTab(page: Page, { url = page.url(), findings = true, paragraphs = 40 } = {}) {
  await page.route("**/api/pr/open", async (route) => {
    const data = await (await route.fetch()).json();
    const record = { id: "stacked", headSha: data.pr.headSha, prKey: data.pr.key, createdAt: "now", updatedAt: "now", ...(findings ? { provenance: { reviewPairId: "stacked" } } : {}) };
    const lines = (text: string) => Array.from({ length: paragraphs }, (_, index) => `${text} ${index + 1}.`).join("\n\n");
    const aiReview = { ...record, answer: lines("Verdict paragraph") };
    const focusScan = findings ? { ...record, areaStates: {}, answer: `## Focus areas\n### ${data.files[0].filename}:1 — Long finding\n${lines("Finding paragraph")}` } : null;
    await route.fulfill({ json: { ...data, aiReview, aiReviews: [aiReview], focusScan, focusScans: focusScan == null ? [] : [focusScan] } });
  });
  // The PR is in the URL fragment, and going to the same URL would not load the page again.
  await page.goto("about:blank");
  await page.goto(url);
  await expect(page.locator(".review-layout")).toBeVisible();
  await mockNativeTerminal(page);
  await openSideTab(page, "Pi");
}

async function paneHeights(page: Page): Promise<Record<string, number>> {
  return Object.fromEntries(await page.locator(".pane-stack > .pane").evaluateAll((panes) => panes.map((pane) => [(pane as HTMLElement).dataset.pane!, Math.round(pane.getBoundingClientRect().height)])));
}

/** Heights settle within a pixel: they are rounded, and the panes share fractions of one. */
async function expectPaneHeights(page: Page, expected: Record<string, number>) {
  await expect.poll(async () => {
    const heights = await paneHeights(page);
    return Object.keys(heights).join() === Object.keys(expected).join() && Object.entries(expected).every(([id, height]) => Math.abs(heights[id] - height) <= 1) ? "as expected" : heights;
  }, { message: JSON.stringify(expected) }).toBe("as expected");
}

async function dragDivider(page: Page, name: string, dy: number) {
  const box = await page.getByRole("separator", { name }).boundingBox();
  if (box == null) throw new Error(`Missing divider ${name}`);
  const [x, y] = [box.x + box.width / 3, box.y + box.height / 2];
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y + dy, { steps: 8 });
  await page.mouse.up();
}

const FINDINGS_DIVIDER = "Resize findings and general review";
const REVIEW_DIVIDER = "Resize general review and Pi terminal";

test("drags the dividers between the Pi tab's sections, keeps the split across reloads, and resets it", async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 1100 });
  await openStackedPiTab(page);
  await expect(page.locator(".xterm-rows")).toContainText("Native Pi ready");
  const initial = await paneHeights(page);
  expect(Object.keys(initial)).toEqual(["findings", "review", "terminal"]);

  await dragDivider(page, REVIEW_DIVIDER, -100);
  const larger = { ...initial, review: initial.review - 100, terminal: initial.terminal + 100 };
  await expectPaneHeights(page, larger);
  await dragDivider(page, FINDINGS_DIVIDER, 60);
  const chosen = { ...larger, findings: larger.findings + 60, review: larger.review - 60 };
  await expectPaneHeights(page, chosen);
  expect(await page.evaluate(() => window.getSelection()?.toString())).toBe("");

  // The terminal's grid follows its pane, and Pi is told that size.
  const cell = await page.locator(".xterm-rows > div").first().evaluate((row) => row.getBoundingClientRect().height);
  const surface = await page.locator(".pi-tab-panel .pi-native-terminal-surface").evaluate((element) => element.getBoundingClientRect().height);
  const rows = Math.floor(surface / cell);
  await expect(page.locator(".xterm-rows > div")).toHaveCount(rows);
  const messages = await page.evaluate(() => (window as unknown as { __terminalMessages: string[] }).__terminalMessages.map((message) => JSON.parse(message)));
  expect(messages.filter((message) => message.type === "resize").at(-1).rows).toBe(rows);

  // Each section scrolls inside its own pane, and the general review keeps its header.
  for (const scroller of [".pi-review-findings", ".general-review"]) {
    await page.locator(`.pane-stack ${scroller}`).evaluate((element) => { element.scrollTop = element.scrollHeight; });
    expect(await page.locator(`.pane-stack ${scroller}`).evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  }
  await expect(page.getByText("Verdict paragraph 40.")).toBeInViewport();
  await expect(page.locator(".pane-stack").getByText("Finding paragraph 40.")).toBeInViewport();
  await expect(page.getByRole("button", { name: "Expand General review to full screen" })).toBeInViewport();
  expect(await page.locator(".ai-review").evaluate((panel) => panel.scrollHeight - panel.clientHeight)).toBeLessThanOrEqual(0);

  await page.unroute("**/api/pr/open");
  await openStackedPiTab(page);
  await expectPaneHeights(page, chosen);

  // Neither neighbor shrinks past its minimum, and the third section does not move.
  await dragDivider(page, REVIEW_DIVIDER, -900);
  await expectPaneHeights(page, { ...chosen, review: 96, terminal: chosen.terminal + chosen.review - 96 });
  await dragDivider(page, REVIEW_DIVIDER, 900);
  await expectPaneHeights(page, { ...chosen, review: chosen.review + chosen.terminal - 160, terminal: 160 });

  await page.getByRole("separator", { name: REVIEW_DIVIDER }).dblclick();
  await expectPaneHeights(page, initial);
  expect(await page.evaluate(() => localStorage.getItem("pi-review-pi-tab-panes"))).toBeNull();
});

test("resizes the Pi tab's sections from the keyboard", async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 1100 });
  await openStackedPiTab(page);
  const initial = await paneHeights(page);
  const divider = page.getByRole("separator", { name: FINDINGS_DIVIDER });
  await divider.focus();
  const position = () => divider.getAttribute("aria-valuenow").then(Number);
  const before = await position();
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("Shift+ArrowUp");
  await expectPaneHeights(page, { ...initial, findings: initial.findings - 80, review: initial.review + 80 });
  await expect.poll(position).toBeLessThan(before);
  await page.keyboard.press("Home");
  await expectPaneHeights(page, { ...initial, findings: 80, review: initial.findings + initial.review - 80 });
});

test("resizes the two Pi tab sections that are left when another is folded, absent, or in Herdr", async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 1100 });
  await openStackedPiTab(page);
  const dividers = page.locator(".pane-divider");
  await page.locator(".general-review > summary .message-role").click();
  await expect(dividers).toHaveCount(1);
  const folded = await paneHeights(page);
  expect(folded.review).toBeLessThan(60);
  await dragDivider(page, "Resize findings and Pi terminal", -120);
  await expectPaneHeights(page, { ...folded, findings: folded.findings - 120, terminal: folded.terminal + 120 });
  await page.locator(".general-review > summary .message-role").click();
  await expect(dividers).toHaveCount(2);
  const reopened = await paneHeights(page);
  expect(reopened.review).toBeGreaterThan(200);

  await page.unroute("**/api/pr/open");
  await openStackedPiTab(page, { findings: false });
  await expect(dividers).toHaveCount(1);
  const absent = await paneHeights(page);
  expect(Object.keys(absent)).toEqual(["review", "terminal"]);
  await dragDivider(page, REVIEW_DIVIDER, 50);
  await expectPaneHeights(page, { review: absent.review + 50, terminal: absent.terminal - 50 });

  await page.evaluate(() => localStorage.removeItem("pi-review-pi-tab-panes"));
  // In Herdr the terminal is only a bar. Below 1100px the panel stacks above the diff.
  await page.unroute("**/api/pr/open");
  await page.setViewportSize({ width: 1000, height: 900 });
  const embedded = new URL(page.url());
  embedded.searchParams.set("embed", "herdr");
  await openStackedPiTab(page, { url: embedded.href });
  await expect(dividers).toHaveCount(1);
  const herdr = await paneHeights(page);
  expect(herdr.terminal).toBeLessThan(60);
  await dragDivider(page, FINDINGS_DIVIDER, 40);
  await expectPaneHeights(page, { ...herdr, findings: herdr.findings + 40, review: herdr.review - 40 });
  await page.locator(".focus-findings > summary").click();
  await expect(dividers).toHaveCount(0);
  const single = await paneHeights(page);
  expect(single.findings).toBeLessThan(60);
  await expectPaneHeights(page, { ...single, review: herdr.findings + herdr.review - single.findings });
});

test("the first resize of the Pi tab's sections starts from the default sizes, also with little or unused height", async ({ page }) => {
  const embedded = new URL(page.url());
  embedded.searchParams.set("embed", "herdr");
  for (const { height, paragraphs, url } of [
    { height: 720, paragraphs: 40, url: page.url() }, // Little more than every minimum.
    { height: 1000, paragraphs: 1, url: embedded.href }, // Text shorter than the panel, and no terminal to take the rest.
  ]) {
    await page.setViewportSize({ width: 1600, height });
    await openStackedPiTab(page, { paragraphs, url });
    const initial = await paneHeights(page);
    expect(await page.locator(".ai-review").evaluate((panel) => panel.scrollHeight - panel.clientHeight)).toBeLessThanOrEqual(0);
    await dragDivider(page, FINDINGS_DIVIDER, 10);
    await expectPaneHeights(page, { ...initial, findings: initial.findings + 10, review: initial.review - 10 });
    await page.getByRole("separator", { name: FINDINGS_DIVIDER }).dblclick();
    await expectPaneHeights(page, initial);
    await page.unroute("**/api/pr/open");
  }
});

test("folding the findings of the Pi tab leaves their height to the other sections", async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 1100 });
  await openStackedPiTab(page);
  await dragDivider(page, FINDINGS_DIVIDER, 60);
  const chosen = await paneHeights(page);
  await page.locator(".focus-findings > summary").click();
  await expect(page.locator(".pane-divider")).toHaveCount(1);
  expect((await paneHeights(page)).findings).toBeLessThan(60);
  await page.locator(".focus-findings > summary").click();
  await expectPaneHeights(page, chosen);
});

test("an interrupted divider drag in the Pi tab is undone and does not go on without the button", async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 1100 });
  await openStackedPiTab(page);
  const initial = await paneHeights(page);
  const stored = () => page.evaluate(() => localStorage.getItem("pi-review-pi-tab-panes"));
  const box = (await page.getByRole("separator", { name: REVIEW_DIVIDER }).boundingBox())!;
  const [x, y] = [box.x + 40, box.y + box.height / 2];

  // The divider disappears during the drag. The terminal takes focus once, when it is ready.
  await expect(page.getByRole("textbox", { name: "Terminal input" })).toBeFocused();
  await page.locator(".general-review > summary").focus();
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y - 60, { steps: 4 });
  await page.keyboard.press("Enter");
  await expect(page.locator(".pane-divider")).toHaveCount(1);
  await page.mouse.up();
  await page.keyboard.press("Enter");
  await expectPaneHeights(page, initial);
  const upper = (await page.getByRole("separator", { name: FINDINGS_DIVIDER }).boundingBox())!;
  await page.mouse.move(x, upper.y + 2);
  await page.mouse.move(x, upper.y + 8, { steps: 4 });
  await expectPaneHeights(page, initial);
  expect(await stored()).toBeNull();

  // The browser takes the touch away.
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
  await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: y - 80 }] });
  await expect.poll(async () => (await paneHeights(page)).terminal).toBeGreaterThan(initial.terminal + 40);
  await cdp.send("Input.dispatchTouchEvent", { type: "touchCancel", touchPoints: [] });
  await expectPaneHeights(page, initial);
  expect(await stored()).toBeNull();
});

test("dragging a Pi tab divider never leaves the WebGL terminal blank for a frame", async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 1100 });
  await openStackedPiTab(page);
  const surface = page.locator(".pi-tab-panel .pi-native-terminal-surface");
  await expect(surface).toHaveAttribute("data-renderer", /webgl|dom/);
  test.skip(await surface.getAttribute("data-renderer") !== "webgl", "this Chromium has no WebGL");
  await expect(surface.getByRole("textbox")).toBeFocused();
  await page.evaluate(() => {
    const frames = { resized: 0, blank: 0 };
    Object.assign(window, { __terminalFrames: frames });
    let drawn = false;
    const draw = WebGL2RenderingContext.prototype.drawElementsInstanced;
    WebGL2RenderingContext.prototype.drawElementsInstanced = function (...args) { drawn = true; return draw.apply(this, args); };
    // Setting its size clears a canvas. The timer runs after the frame that did so.
    const size = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, "height")!;
    Object.defineProperty(HTMLCanvasElement.prototype, "height", { ...size, set(height: number) {
      size.set!.call(this, height);
      if (this.closest(".pi-tab-panel") == null || this.getContext("webgl2") == null) return;
      drawn = false;
      frames.resized += 1;
      window.setTimeout(() => { if (!drawn) frames.blank += 1; }, 0);
    } });
  });
  const box = (await page.getByRole("separator", { name: REVIEW_DIVIDER }).boundingBox())!;
  const [x, y] = [box.x + 40, box.y + box.height / 2];
  await page.mouse.move(x, y);
  await page.mouse.down();
  for (let step = 1; step <= 30; step += 1) {
    await page.mouse.move(x, y - step * 6);
    // A redraw xterm already has waiting, as when the terminal loses focus or prints.
    if (step % 5 === 0) await surface.getByRole("textbox").evaluate((input, focus) => focus ? input.focus() : input.blur(), step % 2 === 0);
    // xterm draws nothing between these, the start and end of a synchronized update.
    if (step === 11 || step === 18) await emitNativeTerminalMessage(page, { type: "output", data: step === 11 ? "\x1b[?2026h" : "\x1b[?2026l" });
  }
  await page.mouse.up();
  const frames = () => page.evaluate(() => (window as unknown as { __terminalFrames: { resized: number; blank: number } }).__terminalFrames);
  await expect.poll(async () => (await frames()).resized).toBeGreaterThan(5);
  expect((await frames()).blank).toBe(0);
});

test("feedback excludes mismatched and previous-head findings without hiding their history", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.route("**/api/pr/open", async (route) => {
    const data = await (await route.fetch()).json();
    const record = (id: string, reviewPairId: string, headSha: string) => ({ id, headSha, prKey: data.pr.key, createdAt: "now", updatedAt: "now", provenance: { reviewPairId } });
    const aiReview = { ...record("orphan-main", "unmatched", data.pr.headSha), answer: "Unmatched general review." };
    const focusScan = { ...record("orphan-focus", "different", data.pr.headSha), answer: "file.ts:1 — Unmatched focus", areaStates: {} };
    const oldReview = { ...record("old-main", "old", "prior-head"), answer: "General review from prior head." };
    const oldScan = { ...record("old-focus", "old", "prior-head"), answer: "file.ts:2 — Prior head focus", areaStates: {} };
    const legacy = { ...aiReview, id: "legacy-main", provenance: undefined, answer: "Legacy maintainer note." };
    await route.fulfill({ json: { ...data, aiReview, aiReviews: [aiReview, oldReview, legacy], focusScan, focusScans: [focusScan, oldScan] } });
  });
  await page.reload();
  await expect(page.locator(".review-layout")).toBeVisible();
  await mockNativeTerminal(page);
  await openSideTab(page, "Pi");
  const panel = page.locator(".ai-review");
  async function checkCopy() {
    const payload = page.waitForRequest((request) => request.url().endsWith("/api/pi/prompt") && request.postDataJSON().mode === "review-feedback");
    await panel.locator(".pi-copy-feedback").click();
    expect((await payload).postDataJSON()).toMatchObject({ globalFeedback: "", focusAreas: [], aiComments: [] });
  }
  await expect(panel).toContainText("Unmatched general review.");
  await checkCopy();
  await panel.locator("summary").filter({ hasText: "Focus scan history (" }).click();
  await panel.getByLabel("Focus scan history", { exact: true }).selectOption("old-focus");
  await expect(panel).toContainText("General review from prior head.");
  await checkCopy();
  await panel.locator("summary").filter({ hasText: "Review history (" }).click();
  await panel.getByLabel("Review history", { exact: true }).selectOption("legacy-main");
  await expect(panel).toContainText("Legacy maintainer note.");
  await expect(panel.locator(".pi-review-findings").filter({ hasText: "Prior head focus" })).toHaveCount(0);
  const legacyCopy = page.waitForRequest(request => request.url().endsWith("/api/pi/prompt") && request.postDataJSON().mode === "review-feedback");
  await panel.locator(".pi-copy-feedback").click();
  expect((await legacyCopy).postDataJSON()).toMatchObject({ globalFeedback: "Legacy maintainer note.", focusAreas: [] });
});

test("Pi panel copies the same overall instruction it archives", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const note = "Fix the cache regression; leave the helper alone.";
  await mockNativeTerminal(page);
  await openReviewForm(page);
  await page.getByPlaceholder("Overall review body").fill(note);
  await openSideTab(page, "Pi");
  const archived = page.waitForRequest(request => request.url().endsWith("/api/review/archive"));
  await page.locator(".ai-review").getByRole("button", { name: "Copy feedback prompt" }).click();
  expect((await archived).postDataJSON().body).toBe(note);
  expect(await page.evaluate(() => navigator.clipboard.readText())).toContain(note);
});

test("copies local draft comments in a feedback prompt from the Review tab and archives them locally", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const rows = await openFileWithAddedRows(page, 1);
  const path = await rows.first().getAttribute("data-path");
  const line = await rows.first().getAttribute("data-line");
  if (path == null || line == null) throw new Error("Missing diff row target");
  const lineNumber = Number.parseInt(line, 10);
  let feedbackPayload: Record<string, unknown> | null = null;

  await page.route("**/api/pi/prompt", async (route) => {
    const body = route.request().postDataJSON() as Record<string, unknown>;
    if (body.mode === "review-feedback") {
      feedbackPayload = body;
      await route.continue();
      return;
    }
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ prompt: `prompt for ${String(body.mode)}`, purpose: String(body.mode) }) });
  });
  const starts: AnalysisKind[] = [];
  let complete!: () => void;
  const firstPass = new Promise<void>((resolve) => { complete = resolve; });
  await page.route("**/api/analysis/start", async (route) => {
    const { prKey, headSha, kind } = route.request().postDataJSON();
    starts.push(kind);
    const pass = starts.length;
    if (pass === 1) await firstPass;
    if (pass === 4) {
      await route.fulfill({ json: { run: { id: "failed-refresh", prKey, headSha, kind, status: "failed", error: "Verification failed.", rawAnswer: "Private verifier diagnostic." } } });
      return;
    }
    const base = { prKey, headSha, createdAt: `2026-01-0${pass}`, updatedAt: `2026-01-0${pass}`, provenance: { reviewPairId: `pair-${pass}`, runId: `run-${pass}`, version: 1, model: "mock", thinkingLevel: "high" } };
    const answer = `Global feedback from pass ${pass}.`;
    const main = { kind: "main-review", record: { ...base, id: `main-${pass}`, answer, messages: [{ role: "pi", kind: "general-review", text: answer }, { role: "thinking", text: "intermediate analysis" }] } };
    const focusAnswer = `## Focus areas\n- ${path}:${line} — focus from pass ${pass}\nCheck this focused spot.`;
    const focus = { kind: "focus-review", record: { ...base, id: `focus-${pass}`, answer: focusAnswer, areaStates: {} }, areas: parseFocusAreas(focusAnswer) };
    const [result, companion] = kind === main.kind ? [main, focus] : [focus, main];
    await route.fulfill({ json: { run: { id: `run-${pass}`, prKey, headSha, kind, status: "complete", startedAt: base.createdAt, result, companion: pass === 3 ? undefined : companion } } });
  });
  await loadDraftReview(page, [{ id: "feedback-draft", path, line: lineNumber, side: "RIGHT", body: "Keep this local feedback out of GitHub." }]);
  await openSideTab(page, "Review");
  await expect(page.locator(".review-summary .draft-card", { hasText: "Keep this local feedback out of GitHub." })).toBeVisible();

  await openSideTab(page, "Pi");
  const panel = page.locator(".ai-review");
  await panel.getByRole("button", { name: /Full review|Refresh findings/ }).click();
  try {
    await expect(panel.getByRole("button", { name: "Scanning…" })).toBeDisabled();
    await expect(panel.getByRole("button", { name: "Reviewing…" })).toBeDisabled();
  } finally {
    complete();
  }
  await expect(panel).toContainText("Global feedback from pass 1");
  await expect(panel).toContainText("focus from pass 1");
  await panel.getByRole("button", { name: "Refresh focus scan" }).click();
  await expect(panel).toContainText("Global feedback from pass 2");
  await expect(page.locator(".focus-area-inline", { hasText: "focus from pass 2" }).first()).toBeVisible();
  expect(starts).toEqual(["main-review", "focus-review"]);
  await panel.locator("summary").filter({ hasText: "Review history (" }).click();
  await panel.getByLabel("Review history", { exact: true }).selectOption("main-1");
  await expect(panel).toContainText("focus from pass 1");
  await expect(panel).not.toContainText("Global feedback from pass 2");
  await panel.locator("summary").filter({ hasText: "Focus scan history (" }).click();
  for (const button of ["Refresh focus scan", "Refresh findings"]) {
    await panel.getByRole("button", { name: button }).click();
    const alert = panel.getByRole("alert");
    await expect(alert).toContainText("Review analysis failed.");
    if (button === "Refresh findings") {
      await expect(alert).toContainText("Verification failed.");
      await alert.getByText("Raw response", { exact: true }).click();
      await expect(alert.locator("pre")).toHaveText("Private verifier diagnostic.");
    } else {
      await expect(alert).toContainText("Analysis returned only half of a paired review.");
    }
    await expect(panel.getByLabel("Review history", { exact: true })).toHaveValue("main-1");
    await expect(panel.getByLabel("Focus scan history", { exact: true })).toHaveValue("focus-1");
    await expect(panel).toContainText("Global feedback from pass 1.");
    await expect(page.locator(".focus-area-inline", { hasText: "focus from pass 1" }).first()).toBeVisible();
  }
  await openSideTab(page, "Review");
  const reviewPanel = page.locator(".side .panel");
  const finalDraftSave = page.waitForResponse((response) => response.url().endsWith("/api/draft-review/save") && (response.request().postDataJSON() as { body?: string }).body === "Keep this overall note local too.");
  await reviewPanel.getByPlaceholder("Overall review body").fill("Keep this overall note local too.");
  await finalDraftSave;
  const archived = page.waitForRequest((request) => request.url().endsWith("/api/review/archive"));
  await reviewPanel.getByRole("button", { name: "Copy feedback prompt" }).click();

  await expect(reviewPanel.getByRole("button", { name: "Copied feedback prompt" })).toBeVisible();
  // Copying feedback ends the review: it is archived locally (not published) and the drafts clear.
  const archivePayload = (await archived).postDataJSON() as { body?: string; comments?: Array<{ body?: string }> };
  expect(archivePayload.body).toBe("Keep this overall note local too.");
  expect(archivePayload.comments?.map((comment) => comment.body)).toEqual(["Keep this local feedback out of GitHub."]);
  await expect(page.locator(".side")).toContainText("Review archived locally.");
  await expect(reviewPanel.locator(".draft-card")).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toContain("# Task: work through my review notes");
  const prompt = await page.evaluate(() => navigator.clipboard.readText());
  expect(prompt).toContain("Global feedback from pass 1.");
  expect(prompt).toContain("focus from pass 1");
  expect(prompt).not.toContain("Private verifier diagnostic.");
  expect(prompt).toContain("Mode: Act.");
  expect(prompt).toContain("Never classify my drafts as needing replies");
  const ownNotes = prompt.split("## Requester-authored private review notes")[1].split("## GitHub discussion")[0];
  expect(ownNotes).toContain("### R0.");
  expect(ownNotes).toContain("### D1.");
  expect(ownNotes).toContain("Keep this local feedback out of GitHub.");
  expect(ownNotes).not.toContain("Before #2448");
  await expect.poll(() => feedbackPayload?.mode).toBe("review-feedback");
  const userComments = feedbackPayload?.userComments as Array<{ body?: string; source?: string; id?: string }> | undefined;
  const aiComments = feedbackPayload?.aiComments as Array<{ role?: string; text?: string }> | undefined;
  const focusAreas = feedbackPayload?.focusAreas as Array<{ path?: string; startLine?: number; title?: string }> | undefined;
  expect(userComments?.find((comment) => comment.body === "Keep this overall note local too.")).toMatchObject({ source: "requester-draft", id: "R0" });
  expect(userComments?.find((comment) => comment.body === "Keep this local feedback out of GitHub.")).toMatchObject({ source: "requester-draft", id: "D1" });
  expect(userComments?.find((comment) => comment.body?.includes("Before #2448"))).toMatchObject({ source: "github" });
  expect(aiComments).toEqual([]);
  expect(focusAreas?.[0]).toMatchObject({ path, startLine: lineNumber, title: "focus from pass 1" });
  expect(feedbackPayload?.globalFeedback).toBe("Global feedback from pass 1.");

  await page.reload();
  await expect(page.locator(".review-layout")).toBeVisible({ timeout: 60_000 });
  await openSideTab(page, "Review");
  // The archive cleared the saved draft review too, so a reload does not bring the drafts back.
  await expect(page.locator(".side .draft-card")).toHaveCount(0);
  await expect(page.locator(".side")).not.toContainText("Keep this local feedback out of GitHub.");
});

test("hover actions on a diff row: + opens a comment, π opens Pi inline", async ({ page }) => {
  await mockNativeTerminal(page);
  const rows = await openFileWithAddedRows(page, 2);
  await rows.first().hover();
  await rows.first().getByRole("button", { name: /^Comment on / }).click();
  const thread = page.locator(".local-thread");
  await expect(thread).toHaveClass(/comment-open/);
  await expect(thread.getByRole("textbox", { name: "Review comment" })).toBeFocused();
  // The blame line loads late and moves the next row out from under the pointer.
  await expect(thread.getByText(/^Last changed/)).toBeVisible();

  await rows.nth(1).hover();
  await rows.nth(1).getByRole("button", { name: /^Ask Pi about / }).click();
  const piThread = page.locator(".local-thread.terminal-open");
  await expect(piThread).toBeVisible();
  await expect(piThread.locator(".pi-native-terminal.compact")).toBeVisible();
});

test("Escape leaves a line comment: empty closes it, unfinished folds into its marker", async ({ page }) => {
  const rows = await openFileWithAddedRows(page, 1);
  await rows.first().click();
  await page.keyboard.press("Escape");
  await expect(page.locator(".local-thread")).toHaveCount(0);
  await expect(page.locator(".inline-thread.collapsed")).toHaveCount(0);

  await rows.first().click();
  await page.getByRole("textbox", { name: "Review comment" }).fill("Half-written thought");
  await page.keyboard.press("Escape");
  await expect(page.locator(".local-thread")).toHaveCount(0);
  await page.getByRole("button", { name: /Comment ·/ }).click();
  await expect(page.getByRole("textbox", { name: "Review comment" })).toHaveValue("Half-written thought");
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect(page.locator(".local-thread")).toHaveCount(0);
  await expect(page.locator(".inline-thread.collapsed")).toHaveCount(0);
});


test("opening a PR warms the review and the explanation, not the walkthrough or visual page", { tag: "@auto-reviews" }, async () => {
  await expect.poll(() => autoStartedKinds.toSorted()).toEqual(["explain", "main-review"]);
});

test("the emergency stop cancels a running review and says nothing was saved", async ({ page }) => {
  const now = new Date().toISOString();
  const pass = (side: "General" | "Focus", index: number) => ({ side, index, purpose: `${side === "General" ? "main" : "focus"}-review-pass-${index}`, model: "mock", status: "running", startedAt: now });
  const progress = { stages: [{ stage: "discovery", startedAt: now }, { stage: "verify" }, { stage: "verdict" }], passes: [pass("General", 1), pass("General", 2), pass("Focus", 1)] };
  let stopped: Record<string, unknown> | undefined;
  await page.route("**/api/analysis/start", (route) => {
    const { prKey, headSha, kind } = route.request().postDataJSON();
    return route.fulfill({ json: { run: { id: "estop", prKey, headSha, kind, status: "running", startedAt: now, progress } } });
  });
  await page.route("**/api/analysis/status", (route) => route.fulfill({ json: { run: { id: "estop", prKey: openedPr!.key, headSha: openedPr!.headSha, kind: "main-review", startedAt: now, progress, ...(stopped ? { status: "cancelled", error: "Stopped by the reviewer." } : { status: "running" }) } } }));
  await page.route("**/api/analysis/stop", (route) => { stopped = route.request().postDataJSON(); return route.fulfill({ json: { stopped: 2 } }); });
  await openSideTab(page, "Pi");
  const panel = page.locator(".ai-review");
  await panel.getByRole("button", { name: /Full review|Refresh findings/ }).click();
  await expect(panel.locator(".review-pipeline-estop")).toContainText("Emergency stop · 3 agents");
  await panel.getByRole("button", { name: /Emergency stop/ }).click();
  await expect.poll(() => stopped).toEqual({ prKey: openedPr!.key, headSha: openedPr!.headSha, kind: "main-review" });
  await expect(panel.getByText("Review stopped.")).toBeVisible();
  await expect(panel.getByRole("alert").filter({ hasText: "Review analysis failed." })).toHaveCount(0);
  await expect(panel.getByRole("button", { name: /Emergency stop/ })).toHaveCount(0);
  await expect(panel.getByRole("button", { name: /Full review|Refresh findings/ })).toBeEnabled();
});

test("review passes show live steps while the review runs, and open in a Pi terminal once it is over", async ({ page }) => {
  const now = new Date().toISOString();
  const progress = { stages: [{ stage: "discovery", startedAt: now }, { stage: "verify" }, { stage: "verdict" }], passes: [
    { side: "General", index: 1, purpose: "main-review", model: "mock", status: "running", startedAt: now },
    { side: "General", index: 2, purpose: "main-review-pass-2", terminal: "pass-main-review-pass-2--01a28695-ef3e", model: "mock", status: "complete", startedAt: now, finishedAt: now },
  ] };
  let over = false;
  await page.route("**/api/analysis/start", (route) => {
    const { prKey, headSha, kind } = route.request().postDataJSON();
    return route.fulfill({ json: { run: { id: "passes", prKey, headSha, kind, status: "running", startedAt: now, progress } } });
  });
  await page.route("**/api/analysis/status", (route) => route.fulfill({ json: { run: { id: "passes", prKey: openedPr!.key, headSha: openedPr!.headSha, kind: "main-review", startedAt: now, progress, ...(over ? { status: "failed", error: "General pass 1 crashed." } : { status: "running" }) } } }));
  await page.route("**/api/pi/transcript", (route) => route.fulfill({ json: { transcript: { steps: [{ kind: "tool", tool: "read", detail: "read: src/a.py" }] } } }));
  await mockNativeTerminal(page);
  await openSideTab(page, "Pi");
  const panel = page.locator(".ai-review");
  await panel.getByRole("button", { name: /Full review|Refresh findings/ }).click();
  const modal = page.locator(".review-pass-transcript");
  // A later stage may still continue a finished pass's session, so mid-review it shows steps, not a fork.
  await panel.getByRole("button", { name: "General pass 2: mock, complete" }).click();
  await expect(modal.getByText("› read: src/a.py")).toBeVisible();
  await expect(modal).toContainText("opens in Pi once the review is over");
  await expect(modal.locator(".pi-native-terminal")).toHaveCount(0);
  await page.keyboard.press("Escape");
  over = true;
  await panel.locator(".review-pipeline-summary > summary").click();
  await panel.getByRole("button", { name: "General pass 2: mock, complete" }).click();
  await expect(modal.locator(".pi-native-terminal")).toBeVisible();
  const url = new URL((await page.evaluate(() => (window as unknown as { __terminalUrls: string[] }).__terminalUrls)).at(-1)!);
  expect([url.searchParams.get("prKey"), url.searchParams.get("session")]).toEqual([openedPr!.key, "pass-main-review-pass-2--01a28695-ef3e"]);
});

test("Jarvis on the start page opens an inbox Pi terminal on request and remembers it", async ({ page }) => {
  let deleted: unknown;
  await page.route("**/api/pi/terminal/delete", (route) => { deleted = route.request().postDataJSON(); return route.fulfill({ json: { ok: true } }); });
  await page.getByRole("link", { name: "Home" }).click();
  const jarvis = page.getByRole("region", { name: "Jarvis" });
  await expect(jarvis).toBeVisible();
  await mockNativeTerminal(page);
  // Nothing starts until asked.
  expect(await page.evaluate(() => (window as unknown as { __terminalUrls?: string[] }).__terminalUrls ?? [])).toEqual([]);
  await jarvis.getByRole("button", { name: "Ask Jarvis" }).click();
  await expect(jarvis.locator(".pi-native-terminal")).toBeVisible();
  const url = new URL((await page.evaluate(() => (window as unknown as { __terminalUrls: string[] }).__terminalUrls))[0]);
  expect([url.pathname, url.searchParams.get("prKey"), url.searchParams.get("session")]).toEqual(["/api/pi/terminal", "pi-review:inbox", "jarvis"]);
  await jarvis.getByRole("button", { name: "Maximize Jarvis" }).click();
  await expect(jarvis.locator(".jarvis-terminal .inline-pi")).toHaveClass(/pi-maximized/);
  await jarvis.getByRole("button", { name: "Maximize Jarvis" }).click();
  await jarvis.getByRole("button", { name: "New conversation" }).click();
  await expect.poll(() => deleted).toEqual({ prKey: "pi-review:inbox", session: "jarvis" });
  // The fresh conversation reconnects to the same key and session.
  await expect.poll(() => page.evaluate(() => (window as unknown as { __terminalUrls: string[] }).__terminalUrls.length)).toBe(2);
  expect(await page.evaluate(() => localStorage.getItem("pi-review-jarvis-open"))).toBe("1");
  await jarvis.getByRole("button", { name: "Hide" }).click();
  await expect(jarvis.locator(".pi-native-terminal")).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.getItem("pi-review-jarvis-open"))).toBe("0");
});

test.describe("beside a Pi that runs elsewhere", () => {
  // Landed PRs, so they never change.
  const prUrls = [3395, 3384, 3375].map((number) => `https://github.com/Dao-AILab/flash-attention/pull/${number}`);
  const explanation = "## What this changes\n\nA fixed explanation for the embed test.";

  type HerdrCommand = { command?: string; args: { argv?: string[]; pane?: string; terminal?: string }; terminal?: string };
  type OpenedPr = { key: string; headSha: string; /** Sessions of the terminals this page showed itself. */ inPage: string[] };

  /** What the stubbed Herdr (tests/e2e/herdr-stub) was sent; its terminals live as long as this file. */
  const herdrLog = (page: Page): string => resolve(tmpdir(), `pi-review-e2e-herdr-${new URL(page.url()).port}.jsonl`);
  async function herdrCommands(page: Page): Promise<HerdrCommand[]> {
    const log = await readFile(herdrLog(page), "utf8");
    return log.split("\n").filter(Boolean).map((line) => JSON.parse(line) as HerdrCommand).filter(({ command }) => command != null);
  }

  /** Forget earlier commands. Fails unless this server was started with the stand-in: a click may never reach a real Herdr. */
  const resetHerdr = (page: Page): Promise<void> => truncate(herdrLog(page));

  const openEmbedded = (page: Page, prUrl: string, params = ""): Promise<OpenedPr> => openIn(page, prUrl, `?embed=herdr${params}`);

  /** Open a PR in a page of its own. Analyses and in-page terminals never reach live Pi. */
  async function openIn(page: Page, prUrl: string, search = ""): Promise<OpenedPr> {
    await page.route("**/api/analysis/start", (route) => {
      const { prKey, headSha, kind } = route.request().postDataJSON() as { prKey: string; headSha: string; kind: string };
      if (kind !== "explain" && kind !== "code-walk") return route.fulfill({ status: 500, json: { error: "Unmocked analysis request" } });
      const answer = kind === "explain" ? explanation : "<!doctype html><html><body>A fixed visual page.</body></html>";
      const record = { id: kind, prKey, headSha, answer, createdAt: "now", updatedAt: "now" };
      return route.fulfill({ json: { run: { id: kind, prKey, headSha, kind, status: "complete", startedAt: "now", result: { kind, record } } } });
    });
    const inPage: string[] = [];
    await page.routeWebSocket((url) => url.pathname === "/api/pi/terminal", (socket) => {
      inPage.push(new URL(socket.url()).searchParams.get("session") ?? "");
      socket.send(JSON.stringify({ type: "ready", pid: 42 }));
      socket.send(JSON.stringify({ type: "output", data: "Inline Pi ready\r\n" }));
    });
    await page.addInitScript(() => {
      localStorage.setItem("pi-review-terminal-renderer", "dom");
    });
    const opened = page.waitForResponse((response) => response.url().endsWith("/api/pr/open"));
    await page.goto(`/${search}#/review?pr=${encodeURIComponent(prUrl)}`);
    const { pr } = await (await opened).json() as { pr: { key: string; headSha: string } };
    await expect(page.locator(".review-layout")).toBeVisible({ timeout: 60_000 });
    return { ...pr, inPage };
  }

  test("several pull requests open at once each launch, then focus, their own Pi", async ({ context }) => {
    test.setTimeout(120_000);
    const opened: Array<{ page: Page; pr: OpenedPr }> = [];
    for (const [index, prUrl] of prUrls.entries()) {
      const page = await context.newPage();
      opened.push({ page, pr: await openEmbedded(page, prUrl, index === 0 ? "&pane=p-page" : "") });
    }
    await resetHerdr(opened[0].page);
    const open = async ({ page }: { page: Page }) => {
      const answered = page.waitForResponse((response) => response.url().endsWith("/api/pi/terminal/herdr"));
      await page.locator(".review-bar").getByRole("button", { name: "Open Pi", exact: true }).click();
      expect((await answered).ok()).toBe(true);
    };
    for (const entry of opened) await open(entry);
    await open(opened[1]);

    const commands = await herdrCommands(opened[0].page);
    expect(commands.map(({ command }) => command)).toEqual(["pane.split", "terminal.open", "terminal.open", "pane.focus"]);
    expect(commands[0].args.pane).toBe("p-page");
    expect(commands[3].args.terminal).toBe(commands[1].terminal);
    const launches = commands.slice(0, 3).map(({ args }) => args.argv!);
    for (const [index, argv] of launches.entries()) expect(argv).toContain(`PI_REVIEW_PR_KEY=${opened[index].pr.key}`);
    expect(new Set(launches.map((argv) => argv[argv.indexOf("--session-dir") + 1])).size).toBe(3);
  });

  test("only the main terminal leaves the page: inline Pi, drafts, guide and feedback work beside it", async ({ context }) => {
    const page = await context.newPage();
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    const pr = await openEmbedded(page, prUrls[2]);

    await page.locator(".files-toolbar").getByRole("button", { name: /Pi review/ }).click();
    const panel = page.locator(".ai-review");
    await expect(panel.getByRole("button", { name: "Open Pi", exact: true })).toBeVisible();
    await expect(panel.locator(".pi-native-terminal")).toHaveCount(0);

    const row = page.locator(".diff-row.added").first();
    await row.hover();
    await row.getByRole("button", { name: /^Ask Pi about / }).click();
    await expect(page.locator(".local-thread .pi-native-terminal")).toContainText("Inline Pi ready");

    // Pi in Herdr drafts through the server while the page holds a draft of its own.
    const other = page.locator(".diff-row.added").nth(1);
    await other.hover();
    await other.getByRole("button", { name: /^Comment on / }).click();
    await page.getByRole("textbox", { name: "Review comment" }).fill("Written in the page.");
    await page.getByRole("button", { name: "Add draft comment" }).click();
    const { path, line } = await row.evaluate((element) => ({ path: (element as HTMLElement).dataset.path, line: Number((element as HTMLElement).dataset.line) }));
    const drafted = await page.request.post("/api/pi/draft-comment", { data: { prKey: pr.key, headSha: pr.headSha, path, line, side: "RIGHT", body: "Written by Pi in Herdr." } });
    expect(drafted.ok()).toBe(true);
    await page.getByRole("tab", { name: /^Review/ }).click();
    const cards = page.locator(".side .draft-card");
    await expect(cards).toHaveCount(2);
    await expect.poll(async () => (await (await page.request.post("/api/draft-review/get", { data: { prKey: pr.key } })).json()).draftReview.comments.length).toBe(2);

    await page.locator(".side").getByRole("button", { name: "Copy feedback prompt" }).click();
    await expect(cards).toHaveCount(0);
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    expect(copied).toContain("Written in the page.");
    expect(copied).toContain("Written by Pi in Herdr.");

    await page.getByRole("button", { name: /^Guide/ }).click();
    await expect(page.getByText("A fixed explanation for the embed test.")).toBeVisible();
    await openVisualPage(page);
    await expect(page.frameLocator("iframe.overview-page-frame").getByText("A fixed visual page.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Refresh visual page" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Open in new tab" })).toHaveCount(0);
    expect(pr.inPage).toEqual([expect.stringMatching(/^inline-/)]);
  });

  type Drafts = { body: string; comments: Array<{ id: string; body: string }> };
  async function savedDrafts(page: Page, { key }: OpenedPr): Promise<string[]> {
    const { draftReview } = await (await page.request.post("/api/draft-review/get", { data: { prKey: key } })).json() as { draftReview: Drafts | null };
    // Pi's drafts start with a disclosure line.
    return (draftReview?.comments ?? []).map(({ body }) => body.split("\n").at(-1)!).sort();
  }
  const draftFromPi = async (page: Page, pr: OpenedPr, body: string): Promise<void> => {
    const { path, line } = await page.locator(".diff-row.added").first().evaluate((element) => ({ path: (element as HTMLElement).dataset.path, line: Number((element as HTMLElement).dataset.line) }));
    expect((await page.request.post("/api/pi/draft-comment", { data: { prKey: pr.key, headSha: pr.headSha, path, line, side: "RIGHT", body } })).ok()).toBe(true);
  };
  async function comment(page: Page, body: string, addedRow = 2): Promise<void> {
    const row = page.locator(".diff-row.added").nth(addedRow);
    await row.hover();
    await row.getByRole("button", { name: /^Comment on / }).click();
    await page.getByRole("textbox", { name: "Review comment" }).fill(body);
    await page.getByRole("button", { name: "Add draft comment" }).click();
  }
  const cards = (page: Page) => page.locator(".side .draft-card");
  const card = (page: Page, text: string) => cards(page).filter({ hasText: text });
  /** A browser page on the second PR, without drafts and with its Review panel open. */
  async function reviewInBrowser(page: Page): Promise<OpenedPr> {
    await page.request.post("/api/draft-review/discard", { data: { prKey: "github.com/Dao-AILab/flash-attention#3384" } });
    const pr = await openIn(page, prUrls[1]);
    await page.locator(".review-bar").getByRole("button", { name: /^Review changes/ }).click();
    await expect(cards(page)).toHaveCount(0);
    return pr;
  }

  test("a browser page shows drafts Pi writes elsewhere, and its next save keeps them", async ({ context }) => {
    const page = await context.newPage();
    const pr = await reviewInBrowser(page);
    await draftFromPi(page, pr, "PI-DRAFT");
    await expect(card(page, "PI-DRAFT")).toBeVisible();
    await comment(page, "PAGE-DRAFT");
    await expect.poll(() => savedDrafts(page, pr)).toEqual(["PAGE-DRAFT", "PI-DRAFT"]);
    await expect(cards(page)).toHaveCount(2);
  });

  test("typing, editing and removing drafts hold when announcements arrive late", async ({ context }) => {
    test.setTimeout(120_000);
    const page = await context.newPage();
    await page.routeWebSocket((url) => url.pathname === "/api/draft-review/watch", (socket) => {
      const server = socket.connectToServer();
      server.onMessage((message) => { setTimeout(() => socket.send(message), 700); });
    });
    const pr = await reviewInBrowser(page);
    await page.waitForTimeout(1_000);
    await comment(page, "start");
    await card(page, "start").getByRole("button", { name: "Edit draft" }).click();
    const editor = page.locator(".side").getByRole("textbox", { name: "Edit draft comment" });
    const body = page.getByPlaceholder("Overall review body");
    await editor.press("End");
    // Pauses longer than the autosave delay, so several saves and their late echoes fall between the keys.
    await editor.pressSequentially(" one two", { delay: 350 });
    await expect(editor).toHaveValue("start one two");
    for (let i = 0; i < 4; i++) await editor.press("Backspace", { delay: 350 });
    await body.pressSequentially("Summary", { delay: 350 });
    await page.waitForTimeout(1_500);
    await expect(editor).toHaveValue("start one");
    await expect(body).toHaveValue("Summary");
    await expect.poll(() => savedDrafts(page, pr)).toEqual(["start one"]);

    // Pi drafts while the last save's echo is under way; both survive, and a removed draft stays removed.
    await comment(page, "short-lived");
    await draftFromPi(page, pr, "PI-DRAFT");
    await expect.poll(() => savedDrafts(page, pr)).toEqual(["PI-DRAFT", "short-lived", "start one"]);
    await card(page, "short-lived").getByRole("button", { name: "Remove draft" }).click();
    await expect(card(page, "short-lived")).toHaveCount(0);
    for (let i = 0; i < 20; i++) {
      await page.waitForTimeout(100);
      expect(await card(page, "short-lived").count()).toBe(0);
    }
    await expect.poll(() => savedDrafts(page, pr)).toEqual(["PI-DRAFT", "start one"]);
    await page.reload();
    await page.locator(".review-bar").getByRole("button", { name: /^Review changes/ }).click();
    await expect(cards(page)).toHaveCount(2);
    await expect(body).toHaveValue("Summary");
  });

  test("two tabs on one PR follow each other and then go quiet", async ({ context }) => {
    test.setTimeout(120_000);
    const [first, second] = [await context.newPage(), await context.newPage()];
    const pr = await reviewInBrowser(first);
    await reviewInBrowser(second);
    let saves = 0;
    for (const page of [first, second]) page.on("request", (request) => { if (request.url().endsWith("/api/draft-review/save")) saves++; });

    // On two lines: tabs share the unsent text of one.
    await Promise.all([comment(first, "from first"), comment(second, "from second", 3)]);
    for (const page of [first, second]) await expect(cards(page)).toHaveCount(2);
    await expect.poll(() => savedDrafts(first, pr)).toEqual(["from first", "from second"]);

    await card(second, "from first").getByRole("button", { name: "Edit draft" }).click();
    await second.locator(".side").getByRole("textbox", { name: "Edit draft comment" }).fill("edited in second");
    await expect(card(first, "edited in second")).toBeVisible();
    await card(first, "from second").getByRole("button", { name: "Remove draft" }).click();
    await expect(card(second, "from second")).toHaveCount(0);
    await first.getByPlaceholder("Overall review body").fill("Summary");
    await expect(second.getByPlaceholder("Overall review body")).toHaveValue("Summary");

    await first.waitForTimeout(1_000);
    const settled = saves;
    await first.waitForTimeout(2_000);
    expect(saves, "neither tab answers the other's save with one of its own").toBe(settled);

    await first.getByRole("button", { name: "More review actions" }).click();
    await first.getByRole("menuitem", { name: "Archive locally" }).click();
    for (const page of [first, second]) {
      await expect(cards(page)).toHaveCount(0);
      await expect(page.getByPlaceholder("Overall review body")).toHaveValue("");
    }
    // The other tab does not save the archived review back, not even as an empty one.
    await second.waitForTimeout(1_000);
    expect(await (await second.request.post("/api/draft-review/get", { data: { prKey: pr.key } })).json()).toEqual({ draftReview: null });
  });

  test("what is written while a review is being published stays, and what was published does not come back", async ({ context }) => {
    test.setTimeout(120_000);
    const [page, other] = [await context.newPage(), await context.newPage()];
    const pr = await reviewInBrowser(page);
    await reviewInBrowser(other);
    let publish!: () => void;
    const answered = new Promise<void>((resolve) => { publish = resolve; });
    let published: { body: string; comments: { body: string }[] } | undefined;
    // Archiving stands in for GitHub: it ends the review in the same way.
    await page.route("**/api/review/submit", async (route) => {
      published = route.request().postDataJSON();
      await answered;
      const { draftReview } = await (await page.request.post("/api/review/archive", { data: published })).json();
      await route.fulfill({ json: { result: { ok: true }, pr: null, draftReview } });
    });
    await comment(page, "Published");
    await comment(page, "Reworded", 3);
    await expect(cards(other)).toHaveCount(2);
    const summary = page.getByPlaceholder("Overall review body");
    await summary.fill("Published at once");
    await page.getByRole("button", { name: "Publish to GitHub (2)" }).click();
    await comment(page, "Added meanwhile", 0);
    await card(page, "Reworded").getByRole("button", { name: "Edit draft" }).click();
    await page.locator(".side").getByRole("textbox", { name: "Edit draft comment" }).fill("Worded better meanwhile");
    await expect.poll(() => savedDrafts(page, pr)).toEqual(["Added meanwhile", "Published", "Worded better meanwhile"]);
    publish();

    await expect(page.locator(".side")).toContainText("Review published to GitHub.");
    expect([published?.body, published?.comments.map(({ body }) => body)]).toEqual(["Published at once", ["Published", "Reworded"]]);
    async function expectOnlyNew(target: Page) {
      await expect(card(target, "Published")).toHaveCount(0);
      await expect(card(target, "Added meanwhile")).toBeVisible();
      await expect(cards(target)).toHaveCount(2);
      await expect(target.getByPlaceholder("Overall review body")).toHaveValue("");
    }
    for (const target of [page, other]) await expectOnlyNew(target);
    await page.waitForTimeout(1_000);
    expect(await savedDrafts(page, pr)).toEqual(["Added meanwhile", "Worded better meanwhile"]);
    await page.reload();
    await page.locator(".review-bar").getByRole("button", { name: /^Review changes/ }).click();
    await expectOnlyNew(page);
  });

  test("a draft whose page closed before it heard of the save does not return after the review ended elsewhere", async ({ context }) => {
    const [page, other] = [await context.newPage(), await context.newPage()];
    const pr = await reviewInBrowser(page);
    await reviewInBrowser(other);
    // The server gets the drafts, but this page never hears so, neither from its save nor from the announcement.
    await page.routeWebSocket((url) => url.pathname === "/api/draft-review/watch", () => undefined);
    await page.reload();
    await page.locator(".review-bar").getByRole("button", { name: /^Review changes/ }).click();
    await page.route("**/api/draft-review/save", async (route) => { await page.request.post("/api/draft-review/save", { data: route.request().postDataJSON() }); });
    await comment(page, "Finished");
    await expect.poll(() => savedDrafts(page, pr)).toEqual(["Finished"]);
    await page.goto("about:blank");

    await expect(card(other, "Finished")).toBeVisible();
    await other.getByRole("button", { name: "More review actions" }).click();
    await other.getByRole("menuitem", { name: "Archive locally" }).click();
    await expect(cards(other)).toHaveCount(0);

    const reopened = await context.newPage();
    await openIn(reopened, prUrls[1]);
    await reopened.locator(".review-bar").getByRole("button", { name: /^Review changes/ }).click();
    await reopened.waitForTimeout(1_000);
    await expect(cards(reopened)).toHaveCount(0);
    await expect(cards(other)).toHaveCount(0);
    expect(await savedDrafts(other, pr)).toEqual([]);
    expect(await reopened.evaluate(() => Object.keys(localStorage).filter((name) => name.startsWith("pi-review-unsent:drafts:")))).toEqual([]);
  });

  test("typing in a saved draft goes on while Pi writes another", async ({ context }) => {
    const page = await context.newPage();
    const pr = await reviewInBrowser(page);
    await comment(page, "Mine");
    await expect.poll(() => savedDrafts(page, pr)).toEqual(["Mine"]);
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    await page.route("**/api/draft-review/save", async (route) => { await held; await route.continue().catch(() => undefined); });
    await card(page, "Mine").getByRole("button", { name: "Edit draft" }).click();
    const editor = page.locator(".side").getByRole("textbox", { name: "Edit draft comment" });
    await editor.fill("Mine, not saved yet");
    await draftFromPi(page, pr, "PI-DRAFT");
    await expect(card(page, "PI-DRAFT")).toBeVisible();
    await expect(editor).toBeFocused();
    await editor.pressSequentially(" but kept");
    await expect(editor).toHaveValue("Mine, not saved yet but kept");
    release();
    await expect.poll(() => savedDrafts(page, pr)).toEqual(["Mine, not saved yet but kept", "PI-DRAFT"]);
  });

  test("a draft being edited survives Pi deleting it, also with a second tab open", async ({ context }) => {
    const [first, second] = [await context.newPage(), await context.newPage()];
    const pr = await reviewInBrowser(first);
    await reviewInBrowser(second);
    await comment(first, "mine");
    await expect(card(second, "mine")).toBeVisible();
    await card(first, "mine").getByRole("button", { name: "Edit draft" }).click();
    const { draftReview } = await (await first.request.post("/api/draft-review/get", { data: { prKey: pr.key } })).json() as { draftReview: Drafts };
    const editor = first.locator(".side").getByRole("textbox", { name: "Edit draft comment" });
    await editor.press("End");
    const typing = editor.pressSequentially(" and more to say", { delay: 60 });
    await first.waitForTimeout(300);
    expect((await first.request.post("/api/pi/draft-comment/delete", { data: { prKey: pr.key, id: draftReview.comments[0].id } })).ok()).toBe(true);
    await typing;
    await expect(card(second, "mine and more to say")).toBeVisible();
    await expect(editor).toHaveValue("mine and more to say");
    await expect.poll(() => savedDrafts(first, pr)).toEqual(["mine and more to say"]);
  });

  test("Pi open in Herdr keeps the checkout as it is until one click closes it and opens the PR", async ({ context }, testInfo) => {
    test.setTimeout(120_000);
    const embedded = await context.newPage();
    const pr = await openEmbedded(embedded, prUrls[2]);
    await resetHerdr(embedded);
    const openPi = async (): Promise<HerdrCommand> => {
      const answered = embedded.waitForResponse((response) => response.url().endsWith("/api/pi/terminal/herdr"));
      await embedded.locator(".review-bar").getByRole("button", { name: "Open Pi", exact: true }).click();
      expect((await answered).ok()).toBe(true);
      return (await herdrCommands(embedded)).at(-1)!;
    };
    const { args: { argv }, terminal } = await openPi();
    const sessionDir = argv![argv!.indexOf("--session-dir") + 1];

    // Something that is not Pi holds that session's lock the way Pi does.
    const [command, ...args] = herdrArgv({ cwd: tmpdir(), sessionDir, command: "/bin/sh", args: ["-c", "echo up; exec sleep 600"], env: {}, unset: [] });
    const running = spawn(command, args, { stdio: ["ignore", "pipe", "inherit"] });
    try {
      await once(running.stdout, "data");
      const says = (status: string) => appendFile(herdrLog(embedded), `${JSON.stringify({ terminal, pid: running.pid, status })}\n`);
      await says("idle");
      const refreshed = await embedded.request.post("/api/pr/refresh", { data: { input: prUrls[2] } });
      expect([refreshed.status(), (await refreshed.json()).code]).toEqual([409, "PI_OPEN_IN_HERDR"]);

      // An older revision stands for a checkout that new commits have overtaken.
      const { worktreeDir } = await (await embedded.request.post("/api/pr/open", { data: { input: prUrls[2] } })).json() as { worktreeDir: string };
      const git = (...gitArgs: string[]) => execFileSync("git", ["-C", worktreeDir, ...gitArgs], { encoding: "utf8" }).trim();
      git("checkout", "--quiet", "--detach", "HEAD~1");

      const page = await context.newPage();
      await page.goto(`/#/review?pr=${encodeURIComponent(prUrls[2])}`);
      const alert = page.getByRole("alert");
      await expect(alert).toContainText("Pi is open in a Herdr terminal", { timeout: 60_000 });
      await expect(alert).not.toContainText("working right now");
      // Pi starts working after the page was told that it is idle: the first click only says so.
      await says("working");
      await alert.getByRole("button", { name: "Close Pi and open" }).click();
      await expect(alert).toContainText("Pi is working right now");
      await page.screenshot({ path: testInfo.outputPath("refusal.png") });
      expect(running.exitCode ?? running.signalCode).toBeNull();
      expect(git("rev-parse", "HEAD")).not.toBe(pr.headSha);

      await alert.getByRole("button", { name: "Close Pi and open" }).click();
      await expect(page.locator(".review-layout")).toBeVisible({ timeout: 60_000 });
      expect(running.signalCode).toBe("SIGHUP");
      expect(git("rev-parse", "HEAD")).toBe(pr.headSha);
      expect((await herdrCommands(embedded)).filter(({ command }) => command === "kill").map(({ terminal }) => terminal)).toEqual([terminal]);

      // The next Open Pi continues the same conversation.
      await resetHerdr(embedded);
      const again = (await openPi()).args.argv!;
      expect(again[again.indexOf("--session-dir") + 1]).toBe(sessionDir);
      expect(again).toContain("--continue");
    } finally {
      running.kill("SIGKILL");
    }
  });

  test("a failed launch says why beside the review", async ({ context }) => {
    const page = await context.newPage();
    await openEmbedded(page, prUrls[0]);
    await page.route("**/api/pi/terminal/herdr", (route) => route.fulfill({ status: 500, json: { error: "no Herdr window" } }));
    await page.locator(".review-bar").getByRole("button", { name: "Open Pi", exact: true }).click();
    await expect(page.getByRole("alert")).toContainText("Could not open Pi in Herdr: no Herdr window");
    await expect(page.locator(".review-bar").getByRole("button", { name: "Open Pi", exact: true })).toBeEnabled();
  });
});
