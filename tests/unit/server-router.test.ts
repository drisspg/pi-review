import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import test from "node:test";

import { createActivityApi } from "../../src/activity-api.js";
import { createPytorchWorkflowApi } from "../../src/pytorch-workflow-api.js";
import { createRequestListener, createServerRoute, type ServerRoute, type ServerRouteDeps } from "../../src/server-router.js";
import { PiOpenInHerdrError } from "../../src/herdr-terminals.js";
import { CheckoutResetRequiredError } from "../../src/worktrees.js";

class FakeResponse extends EventEmitter {
  body = "";
  ended = false;
  headers: Record<string, string> = {};
  statusCode = 200;

  presetHeaders: Record<string, string> = {};

  setHeader(name: string, value: string) {
    this.presetHeaders[name.toLowerCase()] = value;
  }

  writeHead(status: number, headers: Record<string, string>) {
    this.statusCode = status;
    this.headers = headers;
  }

  write(chunk: string | Buffer) {
    this.body += chunk.toString();
  }

  end(chunk?: string | Buffer) {
    if (chunk !== undefined) this.write(chunk);
    this.ended = true;
    this.emit("finish");
  }
}

function fakeRequest(method: string, url: string, body?: unknown): IncomingMessage {
  return fakeRawRequest(method, url, body === undefined ? undefined : JSON.stringify(body));
}

function fakeRawRequest(method: string, url: string, body?: string): IncomingMessage {
  const req = Readable.from(body === undefined ? [] : [body]) as IncomingMessage;
  req.method = method;
  req.url = url;
  req.headers = { host: "test.local" };
  return req;
}

async function routeRequest(route: ServerRoute, method: string, url: string, body?: unknown): Promise<FakeResponse> {
  const res = new FakeResponse();
  await route(fakeRequest(method, url, body), res as unknown as ServerResponse);
  return res;
}

function jsonBody(res: FakeResponse): unknown {
  return JSON.parse(res.body);
}

function baseDeps(overrides: Partial<ServerRouteDeps> = {}): ServerRouteDeps {
  const logger = {
    error() {},
    info() {},
  };
  return {
    askStreamApi: {
      async stream(res) {
        res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
        res.end();
      },
    },
    blameApi: {
      async blame() {
        return { blame: { sha: "a".repeat(40), author: "alice", authorTime: "now", summary: "summary", prNumber: null, commitUrl: "commit-url" } };
      },
    },
    commentApi: {
      async resolve() {
        return { result: { id: "thread-1", isResolved: true } };
      },
      async edit() {
        return { result: "edit" };
      },
      async reply() {
        return { result: "reply" };
      },
    },
    draftReviewApi: {
      async discard() {
        return { ok: true };
      },
      async get() {
        return { draftReview: null };
      },
      async save(payload) {
        return { draftReview: { prKey: String(payload.prKey), headSha: "head", event: "COMMENT", body: "", comments: [], updatedAt: "now" } };
      },
    },
    fileApi: {
      async open() {
        return { target: "target" };
      },
      async text() {
        return { text: "text" };
      },
      async viewed() {
        return { fileReview: { fingerprint: "fp", path: "p", prKey: "pr", updatedAt: "now", viewed: true } };
      },
    },
    githubDraftReviewApi: {
      async addComment() {
        return { review: { id: "review", body: "", comments: [], updatedAt: "now" } };
      },
      async addComments() {
        return { review: { id: "review", body: "", comments: [], updatedAt: "now" } };
      },
      async pull() {
        return { review: null };
      },
    },
    async gpuWorkspaceCreateResponse() {
      return { workspace: { id: "gpu" } };
    },
    async gpuWorkspaceDeleteResponse() {
      return { result: { id: "gpu" } };
    },
    async gpuWorkspaceExecResponse() {
      return { result: { exitCode: 0, id: "gpu" } };
    },
    async gpuWorkspaceStatusResponse() {
      return { workspace: null };
    },
    inboxAgentApi: { async digest() { return { text: "digest" }; } },
    githubReader: { async read() { return { text: "gh" }; } },
    inboxApi: {
      async done(payload) {
        return { done: payload.threadIds as string[] };
      },
      async inbox(options) {
        return { login: "viewer", fetchedAt: "now", refreshing: false, backlog: 0, pausedUntil: null, items: [], tiers: { "needs-you": 0, "review-requests": 0, "your-prs": 0, fyi: 0, resolved: 0 }, pytorchIssues: [], pytorchFlowCount: 0, myPrs: [], recentlyClosedPrs: [], warnings: options?.refresh ? ["refreshed"] : [] };
      },
      async mute(payload) {
        return { muted: payload.threadIds as string[] };
      },
      async settle() {},
    },
    stackApi: { async stack() { return { stack: null }; } },
    discussionApi: { async read() { return { text: "", threadCount: 0 }; } },
    checkoutPruneApi: { async preview() { return { candidates: [] }; }, async prune() { return { deleted: [], kept: [], preserved: 0 }; } },
    activityApi: createActivityApi({ readLedger: async () => "", appendLedger: async () => {}, readUsageLog: async () => "", listReviewMemoryRecords: async () => [], listRecentPullRequests: async () => [], readGithubReviews: async () => null, writeGithubReviews: async () => {}, now: () => "2026-09-03T12:00:00Z" }),
    pytorchWorkflowApi: createPytorchWorkflowApi({
      fetchViewerLogin: async () => "viewer",
      searchPullRequests: async () => ({ total: 0, items: [] }),
      searchIssues: async () => ({ total: 0, items: [] }),
      fetchPullRequest: async () => { throw new Error("unused"); },
      listModuleLabels: async () => ["module: autograd"],
      addLabels: async () => {},
      addComment: async () => {},
      listRecentPullRequests: async () => [],
      listIssueNotifications: async () => [],
      readStore: async () => null,
      writeStore: async () => {},
      now: () => "2026-09-03T12:00:00Z",
    }),
    logger,
    analysisApi: {
      async start(payload) { return { run: { id: "run", prKey: String(payload.prKey), headSha: String(payload.headSha), kind: "main-review", status: "running", startedAt: "now" } }; },
      async status() { return { run: { id: "run", prKey: "pr", headSha: "head", kind: "main-review", status: "running", startedAt: "now" } }; },
      invalidate() {},
      async stop() { return { stopped: 0 }; },
    },
    piApi: {
      async ask(payload) {
        return { answer: `ask:${payload.prompt}` };
      },
      async diagnostics() {
        return { diagnostics: { ok: true } };
      },
      async setModel() {
        return { diagnostics: { ok: true } };
      },
    },
    piTerminalApi: {
      async openInHerdr() {
        return { terminal: "t1", action: "launched" };
      },
      async remove() {
        return { ok: true };
      },
    },
    piTerminalDraftApi: {
      async add(payload) {
        return { created: true, comment: { id: "draft", path: String(payload.path), line: Number(payload.line), side: "RIGHT", body: String(payload.body) }, draftReview: { prKey: String(payload.prKey), headSha: String(payload.headSha), event: "COMMENT", body: "", comments: [], updatedAt: "now" } };
      },
    },
    prApi: {
      async deleteCheckout() {
        return { ok: true, prKey: "pr", worktreeDir: "/tmp/pr" };
      },
      async refresh() {
        return { pr: { existingCommentCount: 0, filesChanged: 0, key: "pr" }, draftReview: null, focusScan: null, focusScans: [], aiReview: null, aiReviews: [] };
      },
      async activity() {
        return { pr: { existingCommentCount: 0, filesChanged: 0, key: "pr" }, draftReview: null, focusScan: null, focusScans: [], aiReview: null, aiReviews: [] };
      },
      async cleanup() {
        return { prKey: "pr", worktreeDir: "/tmp/pr" };
      },
      async open() {
        return { pr: { existingCommentCount: 0, filesChanged: 0, key: "pr" }, draftReview: null, focusScan: null, focusScans: [], aiReview: null, aiReviews: [], worktreeDir: "/tmp/pr" };
      },
      parse(input) {
        return { ref: { host: "github.com", owner: "o", repo: "r", number: Number(input) || 1 } };
      },
      async interdiff() {
        return { files: [], totalCommits: 0, sinceSha: "aaa1111", headSha: "bbb2222" };
      },
      async checks() {
        return { checks: { total: 0, success: 0, failure: 0, pending: 0, neutral: 0, failures: [] } };
      },
    },
    reviewArchiveApi: {
      async history() { return { archives: [], nextOffset: null }; },
      async archive() {
        return { memory: { body: "", changeSet: { files: [] }, comments: [], createdAt: "now", disposition: "archived", event: "COMMENT", headSha: "head", id: "archive", prKey: "pr" } };
      },
    },
    reviewMemoryApi: {
      async capture() {
        return { memory: { body: "", changeSet: { files: [] }, comments: [], createdAt: "now", event: "COMMENT", headSha: "head", id: "m", prKey: "pr" } };
      },
      async distill() {
        return { profile: "profile" };
      },
      async status() {
        return { prompt: "prompt", profile: null, records: [], stats: { inlineCommentCount: 0, latestCreatedAt: null, prCount: 0, profileSourceRecordCount: null, profileUpdatedAt: null, recordCount: 0 } };
      },
    },
    reviewPromptApi: {
      async build(payload) {
        return { prompt: `prompt:${payload.mode}`, purpose: String(payload.mode) };
      },
    },
    reviewSubmitRouteApi: {
      async submit() {
        return { result: { ok: true }, pr: null };
      },
    },
    savedAnalysisApi: {
      async updateFocusScanProgress() { return { scan: { answer: "answer", areaStates: {}, createdAt: "now", headSha: "head", id: "scan", prKey: "pr", updatedAt: "now" } }; },
      async updateGuideReviewProgress() { return { guide: { answer: "answer", createdAt: "now", headSha: "head", id: "guide", prKey: "pr", updatedAt: "now" } }; },
      async saveAiReview() {
        return { review: { answer: "answer", createdAt: "now", headSha: "head", id: "ai", prKey: "pr", updatedAt: "now" } };
      },
      async readGeneralReview() { return { review: null, olderCount: 0 }; },
      async saveFocusScan() {
        return { scan: { answer: "answer", areaStates: {}, createdAt: "now", headSha: "head", id: "scan", prKey: "pr", updatedAt: "now" } };
      },
      async saveGuideReview() {
        return { guide: { answer: "answer", createdAt: "now", headSha: "head", id: "guide", prKey: "pr", updatedAt: "now" } };
      },
      async saveOverview() {
        return { overview: { answer: "answer", createdAt: "now", headSha: "head", id: "overview", prKey: "pr", updatedAt: "now" } };
      },
    },
    async sendStatic(res, pathname, head = false) {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(head ? undefined : `static:${pathname}`);
    },
    serverConfig() {
      return { autoReviews: true };
    },
    shellApi: {
      health() {
        return { ok: true };
      },
      logs() {
        return { logs: [{ message: "log" }] };
      },
      async prs() {
        return { prs: [{ key: "pr" }] };
      },
    },
    usageApi: {
      recordClientEvents(payload) {
        return { recorded: Array.isArray(payload.events) ? payload.events.length : 0 };
      },
    },
    ...overrides,
  } as ServerRouteDeps;
}

test("checkout deletion has a distinct route from saved-review removal", async () => {
  const deps = baseDeps();
  const calls: string[] = [];
  deps.prApi.cleanup = async () => { throw new Error("must not remove saved review"); };
  deps.prApi.deleteCheckout = async (input) => {
    calls.push(input);
    return { ok: true, prKey: "pr", worktreeDir: "/tmp/pr" };
  };
  const route = createServerRoute(deps);
  const response = await routeRequest(route, "POST", "/api/pr/checkout/delete", { input: "url" });
  assert.deepEqual(jsonBody(response), { ok: true, prKey: "pr", worktreeDir: "/tmp/pr" });
  assert.deepEqual(calls, ["url"]);
  await assert.rejects(routeRequest(route, "POST", "/api/pr/checkout/delete", {}));
  assert.deepEqual(calls, ["url"]);
});

test("only the explicit PR refresh route dispatches reset behavior", async () => {
  const deps = baseDeps();
  const calls: string[] = [];
  const response = await deps.prApi.activity("url");
  deps.prApi.activity = async (input) => { calls.push(`activity:${input}`); return response; };
  deps.prApi.refresh = async (input) => { calls.push(`refresh:${input}`); return response; };
  const route = createServerRoute(deps);
  for (const endpoint of ["activity", "refresh"]) {
    assert.equal((await routeRequest(route, "POST", `/api/pr/${endpoint}`, { input: "url" })).statusCode, 200);
  }
  assert.deepEqual(calls, ["activity:url", "refresh:url"]);
});

test("server route handles health and OPTIONS without feature deps", async () => {
  const route = createServerRoute(baseDeps());

  const health = await routeRequest(route, "GET", "/api/health");
  assert.equal(health.statusCode, 200);
  assert.deepEqual(jsonBody(health), { ok: true });

  const options = await routeRequest(route, "OPTIONS", "/api/anything");
  assert.equal(options.statusCode, 204);
  assert.equal(jsonBody(options), null);
});

test("server route parses JSON and dispatches POST feature routes", async () => {
  const calls: unknown[] = [];
  const route = createServerRoute(baseDeps({
    piApi: {
      async ask(payload) {
        calls.push(payload);
        return { answer: "answer" };
      },
      async diagnostics() {
        throw new Error("unused");
      },
      async setModel() {
        throw new Error("unused");
      },
    },
  }));

  const res = await routeRequest(route, "POST", "/api/ask", { prKey: "pr", prompt: "prompt" });

  assert.equal(res.statusCode, 200);
  assert.deepEqual(jsonBody(res), { answer: "answer" });
  assert.deepEqual(calls, [{ prKey: "pr", prompt: "prompt" }]);
});

test("server route serves the inbox and forwards refresh + done payloads", async () => {
  const route = createServerRoute(baseDeps());

  const cached = await routeRequest(route, "GET", "/api/inbox");
  assert.equal(cached.statusCode, 200);
  assert.deepEqual((jsonBody(cached) as { warnings: string[] }).warnings, []);

  const refreshed = await routeRequest(route, "GET", "/api/inbox?refresh=1");
  assert.deepEqual((jsonBody(refreshed) as { warnings: string[] }).warnings, ["refreshed"]);

  const done = await routeRequest(route, "POST", "/api/inbox/done", { threadIds: ["t1", "t2"] });
  assert.equal(done.statusCode, 200);
  assert.deepEqual(jsonBody(done), { done: ["t1", "t2"] });
});

test("server route wires PyTorch workflow queues, module labels, and validated actions", async () => {
  const route = createServerRoute(baseDeps());

  const queues = await routeRequest(route, "GET", "/api/pytorch/queues");
  assert.equal(queues.statusCode, 200);
  assert.match((jsonBody(queues) as { review: { githubUrl: string } }).review.githubUrl, /^https:\/\/github\.com\/pytorch\/pytorch\/pulls\?q=/);

  const labels = await routeRequest(route, "GET", "/api/pytorch/module-labels");
  assert.deepEqual(jsonBody(labels), { labels: ["module: autograd"] });

  const triage = await routeRequest(route, "POST", "/api/pytorch/issue/triage", { number: 7, label: "actionable" });
  assert.deepEqual(jsonBody(triage), { number: 7, label: "actionable" });

  // Maintainers never add `in progress` by hand, and pre-review left the PR lifecycle.
  for (const path of ["/api/pytorch/pre-review/accept", "/api/pytorch/pr/send-back", "/api/pytorch/chat"]) {
    assert.equal((await routeRequest(route, "POST", path, { number: 7 })).statusCode, 404, path);
  }
});

test("server route gets local draft reviews", async () => {
  const draftReview = { prKey: "pr", headSha: "head", event: "COMMENT" as const, body: "", comments: [], updatedAt: "now" };
  const route = createServerRoute(baseDeps({
    draftReviewApi: {
      async discard() {
        return { ok: true };
      },
      async get(payload) {
        return { draftReview: payload.prKey === "pr" ? draftReview : null };
      },
      async save() {
        return { draftReview };
      },
    },
  }));

  assert.deepEqual(jsonBody(await routeRequest(route, "POST", "/api/draft-review/get", { prKey: "pr" })), { draftReview });
});

test("server route discards local draft reviews", async () => {
  assert.deepEqual(jsonBody(await routeRequest(createServerRoute(baseDeps()), "POST", "/api/draft-review/discard", { prKey: "pr" })), { ok: true });
});

test("server route creates Pi terminal review drafts", async () => {
  const payloads: Record<string, unknown>[] = [];
  const route = createServerRoute(baseDeps({
    piTerminalDraftApi: {
      async add(payload) {
        payloads.push(payload);
        return { created: true, comment: { id: "draft", path: "src/a.ts", line: 5, side: "RIGHT" as const, body: "note" }, draftReview: { prKey: "pr", headSha: "abcdef1", event: "COMMENT" as const, body: "", comments: [], updatedAt: "now" } };
      },
    },
  }));

  const payload = { prKey: "pr", headSha: "abcdef1", path: "src/a.ts", line: 5, body: "note" };
  const response = await routeRequest(route, "POST", "/api/pi/draft-comment", payload);
  assert.equal(response.statusCode, 200);
  assert.equal((jsonBody(response) as { created: boolean }).created, true);
  assert.deepEqual(payloads, [payload]);
});

test("server route deletes persisted Pi terminal sessions", async () => {
  const response = await routeRequest(createServerRoute(baseDeps()), "POST", "/api/pi/terminal/delete", { prKey: "pr", session: "inline-1" });

  assert.equal(response.statusCode, 200);
  assert.deepEqual(jsonBody(response), { ok: true });
});

test("server route retrieves archived feedback without using the archive mutation", async () => {
  const payloads: Record<string, unknown>[] = [];
  const deps = baseDeps();
  deps.reviewArchiveApi.history = async (payload) => { payloads.push(payload); return { archives: [], nextOffset: null }; };
  deps.reviewArchiveApi.archive = async () => { throw new Error("must not archive"); };
  const payload = { prKey: "pr", offset: 20 };
  const response = await routeRequest(createServerRoute(deps), "POST", "/api/review/archive/history", payload);
  assert.equal(response.statusCode, 200);
  assert.deepEqual(jsonBody(response), { archives: [], nextOffset: null });
  assert.deepEqual(payloads, [payload]);
});

test("server route archives local reviews", async () => {
  const payloads: Record<string, unknown>[] = [];
  const route = createServerRoute(baseDeps({
    reviewArchiveApi: {
      async history() { return { archives: [], nextOffset: null }; },
      async archive(payload) {
        payloads.push(payload);
        return { memory: { body: "local", comments: [], createdAt: "now", disposition: "archived", event: "COMMENT", headSha: "head", id: "archive", prKey: "pr" } };
      },
    },
  }));

  const payload = { prUrl: "url", event: "COMMENT", comments: [] };
  assert.deepEqual(jsonBody(await routeRequest(route, "POST", "/api/review/archive", payload)), { memory: { body: "local", comments: [], createdAt: "now", disposition: "archived", event: "COMMENT", headSha: "head", id: "archive", prKey: "pr" } });
  assert.deepEqual(payloads, [payload]);
});

test("server route saves draft reviews", async () => {
  const payloads: Record<string, unknown>[] = [];
  const route = createServerRoute(baseDeps({
    draftReviewApi: {
      async discard() {
        return { ok: true };
      },
      async get() {
        return { draftReview: null };
      },
      async save(payload) {
        payloads.push(payload);
        return { draftReview: { prKey: String(payload.prKey), headSha: "head", event: "COMMENT", body: "body", comments: [], updatedAt: "now" } };
      },
    },
  }));

  const res = await routeRequest(route, "POST", "/api/draft-review/save", { prKey: "pr", body: "body" });

  assert.equal(res.statusCode, 200);
  assert.deepEqual(payloads, [{ prKey: "pr", body: "body" }]);
  assert.deepEqual(jsonBody(res), { draftReview: { prKey: "pr", headSha: "head", event: "COMMENT", body: "body", comments: [], updatedAt: "now" } });
});

test("server route pulls and saves private GitHub review comments", async () => {
  const calls: unknown[] = [];
  const review = { id: "review", body: "", comments: [], updatedAt: "now" };
  const route = createServerRoute(baseDeps({
    githubDraftReviewApi: {
      async addComment(payload) {
        calls.push(["add", payload]);
        return { review };
      },
      async addComments(payload) {
        calls.push(["add-many", payload]);
        return { review };
      },
      async pull(payload) {
        calls.push(["pull", payload]);
        return { review };
      },
    },
  }));

  assert.deepEqual(jsonBody(await routeRequest(route, "POST", "/api/github-draft-review/pull", { prUrl: "url" })), { review });
  assert.deepEqual(jsonBody(await routeRequest(route, "POST", "/api/github-draft-review/comment", { prUrl: "url", body: "note" })), { review });
  assert.deepEqual(jsonBody(await routeRequest(route, "POST", "/api/github-draft-review/comments", { prUrl: "url", comments: [] })), { review });
  assert.deepEqual(calls, [
    ["pull", { prUrl: "url" }],
    ["add", { prUrl: "url", body: "note" }],
    ["add-many", { prUrl: "url", comments: [] }],
  ]);
});

test("server route exposes auto-review config", async () => {
  const route = createServerRoute(baseDeps());

  const res = await routeRequest(route, "GET", "/api/config");

  assert.equal(res.statusCode, 200);
  assert.deepEqual(jsonBody(res), { autoReviews: true });
});

test("server route exposes backend prompt contracts", async () => {
  const route = createServerRoute(baseDeps());

  const res = await routeRequest(route, "POST", "/api/pi/prompt", { mode: "guide-review" });

  assert.equal(res.statusCode, 200);
  assert.deepEqual(jsonBody(res), { prompt: "prompt:guide-review", purpose: "guide-review" });
});

test("server route starts backend-owned analysis", async () => {
  const route = createServerRoute(baseDeps());

  const res = await routeRequest(route, "POST", "/api/analysis/start", { prKey: "pr", headSha: "head", kind: "main-review" });

  assert.equal(res.statusCode, 200);
  assert.deepEqual(jsonBody(res), { run: { id: "run", prKey: "pr", headSha: "head", kind: "main-review", startedAt: "now", status: "running" } });
});

test("server route delegates GET and HEAD misses to static handler", async () => {
  const calls: unknown[] = [];
  const route = createServerRoute(baseDeps({
    async sendStatic(res, pathname, head = false) {
      calls.push({ pathname, head });
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(head ? undefined : "static");
    },
  }));

  const get = await routeRequest(route, "GET", "/review/123");
  const head = await routeRequest(route, "HEAD", "/assets/app.js");

  assert.equal(get.body, "static");
  assert.equal(head.body, "");
  assert.deepEqual(calls, [
    { pathname: "/review/123", head: false },
    { pathname: "/assets/app.js", head: true },
  ]);
});

test("server route returns JSON 404 for unsupported methods", async () => {
  const route = createServerRoute(baseDeps());

  const res = await routeRequest(route, "DELETE", "/api/health");

  assert.equal(res.statusCode, 404);
  assert.deepEqual(jsonBody(res), { error: "No route for DELETE /api/health" });
});

test("server route records client usage events", async () => {
  const payloads: Record<string, unknown>[] = [];
  const route = createServerRoute(baseDeps({
    usageApi: {
      recordClientEvents(payload) {
        payloads.push(payload);
        return { recorded: 1 };
      },
    },
  }));

  const res = await routeRequest(route, "POST", "/api/usage", { events: [{ name: "ui:side-tab", data: { tab: "pi" } }] });

  assert.equal(res.statusCode, 200);
  assert.deepEqual(jsonBody(res), { recorded: 1 });
  assert.deepEqual(payloads, [{ events: [{ name: "ui:side-tab", data: { tab: "pi" } }] }]);
});

test("request listener records API usage but skips polling and non-API paths", async () => {
  const deps = baseDeps();
  const usage: { name: string; data: Record<string, unknown> }[] = [];
  const listener = createRequestListener(createServerRoute(deps), deps.logger, (name, data) => usage.push({ name, data }));

  async function dispatch(method: string, url: string, body?: unknown): Promise<void> {
    const res = new FakeResponse();
    await new Promise<void>((resolve) => {
      res.on("finish", resolve);
      listener(fakeRequest(method, url, body), res as unknown as ServerResponse);
    });
  }

  await dispatch("POST", "/api/ask", { prKey: "pr", prompt: "prompt" });
  await dispatch("GET", "/api/prs?limit=5");
  await dispatch("GET", "/api/health");
  await dispatch("POST", "/api/usage", { events: [] });
  await dispatch("POST", "/api/analysis/status", { runId: "run" });
  await dispatch("OPTIONS", "/api/ask");
  await dispatch("GET", "/assets/app.js");

  assert.deepEqual(usage.map((entry) => entry.name), ["/api/ask", "/api/prs"]);
  assert.deepEqual(usage.map((entry) => ({ method: entry.data.method, status: entry.data.status })), [
    { method: "POST", status: 200 },
    { method: "GET", status: 200 },
  ]);
  assert.ok(usage.every((entry) => typeof entry.data.ms === "number"));
});

test("request listener returns JSON 400 for malformed request bodies", async () => {
  const deps = baseDeps();
  const listener = createRequestListener(createServerRoute(deps), deps.logger);
  const res = new FakeResponse();

  await new Promise<void>((resolve) => {
    res.on("finish", resolve);
    listener(fakeRawRequest("POST", "/api/pi/diagnostics", "{prKey:github.com/pytorch/pytorch#188469}"), res as unknown as ServerResponse);
  });

  assert.equal(res.statusCode, 400);
  assert.deepEqual(jsonBody(res), { error: "Malformed JSON request body" });
});

for (const error of [new CheckoutResetRequiredError("/tmp/pr"), new PiOpenInHerdrError(true)]) test(`request listener identifies ${error.code} as recoverable without acting on it`, async () => {
  const listener = createRequestListener(async () => { throw error; }, { info() {}, error() {} });
  const res = new FakeResponse();
  await new Promise<void>((resolve) => {
    res.on("finish", resolve);
    listener(fakeRequest("POST", "/api/pr/open"), res as unknown as ServerResponse);
  });
  assert.equal(res.statusCode, 409);
  assert.deepEqual(jsonBody(res), { error: error.message, code: error.code });
});

test("status polls stay quiet on success but log an unsuccessful response", async () => {
  const messages: string[] = [];
  const listener = createRequestListener(async (_req, res) => { res.end(); }, { info: (_scope, message) => messages.push(message), error: (_scope, message) => messages.push(message) });
  for (const status of [200, 403]) {
    const res = new FakeResponse();
    res.statusCode = status;
    await new Promise<void>(resolve => {
      res.on("finish", resolve);
      listener(fakeRequest("POST", "/api/analysis/status?test=1"), res as unknown as ServerResponse);
    });
    assert.deepEqual(messages, status === 200 ? [] : ["request finish"]);
  }
});

test("request listener logs and wraps route failures as JSON 500", async () => {
  const logs: unknown[] = [];
  const logger = {
    error(scope: string, message: string, data?: Record<string, unknown>) {
      logs.push({ level: "error", scope, message, data });
    },
    info(scope: string, message: string, data?: Record<string, unknown>) {
      logs.push({ level: "info", scope, message, data });
    },
  };
  const listener = createRequestListener(async () => {
    throw new Error("boom");
  }, logger);
  const res = new FakeResponse();

  await new Promise<void>((resolve) => {
    res.on("finish", resolve);
    listener(fakeRequest("POST", "/api/fail"), res as unknown as ServerResponse);
  });

  assert.equal(res.statusCode, 500);
  assert.deepEqual(jsonBody(res), { error: "boom" });
  assert.deepEqual(logs.map((entry) => (entry as { message: string }).message), ["request start", "request failed", "request finish"]);
});

test("server route rejects cross-origin browser requests but allows local origins", async () => {
  const route = createServerRoute(baseDeps());

  const crossOrigin = fakeRequest("POST", "/api/ask", { prKey: "pr", prompt: "p" });
  crossOrigin.headers = { host: "test.local", origin: "https://evil.example" };
  const rejected = new FakeResponse();
  await route(crossOrigin, rejected as unknown as ServerResponse);
  assert.equal(rejected.statusCode, 403);
  assert.deepEqual(jsonBody(rejected), { error: "Cross-origin requests are not allowed" });

  const localOrigin = fakeRequest("GET", "/api/health");
  localOrigin.headers = { host: "test.local", origin: "http://localhost:5173" };
  const allowed = new FakeResponse();
  await route(localOrigin, allowed as unknown as ServerResponse);
  assert.equal(allowed.statusCode, 200);
});

test("responses flag a server whose code on disk is newer than the running process", async () => {
  let stale = false;
  const deps = baseDeps();
  const listener = createRequestListener(createServerRoute(deps), deps.logger, undefined, () => "build-1", () => stale);
  async function headersFor(): Promise<Record<string, string>> {
    const res = new FakeResponse();
    await new Promise<void>((resolve) => {
      res.on("finish", resolve);
      listener(fakeRequest("GET", "/api/health"), res as unknown as ServerResponse);
    });
    return res.presetHeaders;
  }
  assert.deepEqual(await headersFor(), { "x-pi-review-assets": "build-1" });
  stale = true;
  assert.deepEqual(await headersFor(), { "x-pi-review-assets": "build-1", "x-pi-review-server-stale": "1" });
});
