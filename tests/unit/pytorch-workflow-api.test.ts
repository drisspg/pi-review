import assert from "node:assert/strict";
import test from "node:test";

import { classifyPullRequestStage, createPytorchWorkflowApi, githubSearchUrl, normalizeModules, parsePytorchPrNumber, pytorchQueueQueries, type PytorchStore, type PytorchWorkflowDeps } from "../../src/pytorch-workflow-api.js";
import type { PytorchIssueSnapshot, PytorchPullSnapshot } from "../../src/types.js";

const NOW = "2026-09-10T12:00:00Z";

function pull(overrides: Partial<PytorchPullSnapshot>): PytorchPullSnapshot {
  return { number: 1, title: "t", url: "https://github.com/pytorch/pytorch/pull/1", author: "alice", createdAt: "2026-09-01T00:00:00Z", updatedAt: NOW, state: "OPEN", isDraft: false, additions: 1, deletions: 0, changedFiles: 1, labels: ["ready for review"], reviewers: ["viewer"], changesRequestedBy: [], reviewDecision: null, checks: "SUCCESS", ...overrides };
}

function withoutChangesRequestedBy(pr: PytorchPullSnapshot): Omit<PytorchPullSnapshot, "changesRequestedBy"> {
  const { changesRequestedBy: _omitted, ...rest } = pr;
  return rest;
}

function issue(overrides: Partial<PytorchIssueSnapshot>): PytorchIssueSnapshot {
  return { number: 10, title: "bug", url: "https://github.com/pytorch/pytorch/issues/10", author: "bob", createdAt: "2026-09-08T00:00:00Z", updatedAt: NOW, labels: ["triaged", "module: autograd"], assignees: [], comments: 0, ...overrides };
}

type Harness = { deps: PytorchWorkflowDeps; calls: string[]; queries: string[]; stored: () => PytorchStore | null; setNow: (iso: string) => void };

function harness(overrides: Partial<PytorchWorkflowDeps> = {}, initial: PytorchStore | null = null): Harness {
  const calls: string[] = [];
  const queries: string[] = [];
  let stored = initial;
  let now = NOW;
  const deps: PytorchWorkflowDeps = {
    fetchViewerLogin: async () => "viewer",
    searchPullRequests: async (query) => {
      queries.push(query);
      return { total: 3, items: [pull({ number: 4, updatedAt: "2026-09-07T00:00:00Z" }), pull({ number: 5, updatedAt: "2026-09-09T00:00:00Z" }), pull({ number: 6, updatedAt: "2026-09-08T00:00:00Z" })] };
    },
    searchIssues: async (query) => {
      queries.push(query);
      return { total: 2, items: [issue({ number: 10, createdAt: "2026-08-20T00:00:00Z" }), issue({ number: 11 })] };
    },
    fetchPullRequest: async (ref) => pull({ number: ref.number, labels: ["triaged"] }),
    listModuleLabels: async () => ["module: autograd"],
    addLabels: async (ref, labels) => { calls.push(`label ${ref.number} ${labels.join(",")}`); },
    addComment: async (ref, body) => { calls.push(`comment ${ref.number} ${body}`); },
    listRecentPullRequests: async () => [],
    listIssueNotifications: async () => [],
    readStore: async () => stored,
    writeStore: async (store) => { stored = store; },
    now: () => now,
    ...overrides,
  };
  return { deps, calls, queries, stored: () => stored, setNow: (iso) => { now = iso; } };
}

const base = { labels: [] as string[], isDraft: false, state: "OPEN" as const, reviewDecision: null };
const stage = (overrides: Partial<typeof base> & { reviewDecision?: "APPROVED" | "CHANGES_REQUESTED" | null; state?: "OPEN" | "MERGED" | "CLOSED" }) => classifyPullRequestStage({ ...base, ...overrides });

test("PR stage follows the lifecycle, with drafts and terminal states taking precedence over labels", () => {
  assert.equal(stage({}).stage, "awaiting-triage");
  assert.deepEqual([stage({ labels: ["triaged", "in progress"] }).stage, stage({ labels: ["triaged", "in progress"] }).actor], ["in-progress", "author"]);
  assert.deepEqual([stage({ labels: ["triaged", "ready for review"] }).stage, stage({ labels: ["triaged", "ready for review"] }).actor], ["ready-for-review", "reviewers"]);
  assert.equal(stage({ labels: ["ready for review"], reviewDecision: "APPROVED" }).stage, "accepted");
  assert.equal(stage({ labels: ["ready for review"], isDraft: true }).stage, "draft");
  assert.equal(stage({ labels: ["triaged", "missing actionable issue"] }).stage, "missing-issue");
  assert.equal(stage({ labels: ["ready for review"], state: "MERGED" }).stage, "merged");
  assert.deepEqual([stage({ labels: ["Stale", "high priority"] }).stale, stage({ labels: ["Stale", "high priority"] }).highPriority], [true, true]);
});

test("a triaged PR without workflow labels waits on automated review, not on a manual label", () => {
  const triaged = stage({ labels: ["triaged"] });
  assert.deepEqual([triaged.stage, triaged.label, triaged.actor], ["triaged", "Triaged", "bot"]);
  assert.match(triaged.next, /Automated review adds `in progress`/);
});

test("changes requested on a ready-for-review PR is the author's move, with no hand-applied label", () => {
  const changes = stage({ labels: ["ready for review"], reviewDecision: "CHANGES_REQUESTED" });
  assert.deepEqual([changes.stage, changes.label, changes.actor], ["changes-requested", "Changes requested", "author"]);
  for (const info of [changes, stage({ labels: ["triaged"] }), stage({ labels: ["in progress"] })]) {
    assert.doesNotMatch(info.next, /re-add|TEMPORARY/i, `${info.stage} must not ask anyone to add workflow labels by hand`);
  }
});

test("queue queries match the maintainer guide's searches, scoped to pytorch/pytorch", () => {
  const queries = pytorchQueueQueries(["module: autograd"]);
  assert.deepEqual(Object.keys(queries).sort(), ["review", "triage"]);
  assert.equal(queries.review, `repo:pytorch/pytorch is:pr is:open review-requested:@me label:"ready for review" -label:"missing actionable issue"`);
  assert.equal(queries.triage[0].query, `repo:pytorch/pytorch is:issue is:open label:triaged label:"module: autograd" -label:"needs reproduction" -label:"needs research" -label:"needs design" -label:actionable -label:"won't fix"`);
  const url = new URL(githubSearchUrl(queries.triage[0].query));
  assert.equal(url.pathname, "/pytorch/pytorch/issues");
  assert.equal(url.searchParams.get("q"), queries.triage[0].query.replace("repo:pytorch/pytorch ", ""));
});

test("module settings accept only module/oncall labels and dedupe them", () => {
  assert.deepEqual(normalizeModules([" module: autograd ", "oncall: distributed", "module: autograd"]), ["module: autograd", "oncall: distributed"]);
  assert.throws(() => normalizeModules(["triaged"]), /not a module label/);
  assert.throws(() => normalizeModules("module: autograd"), /array/);
});

test("PR references parse from URLs, short refs, and numbers but reject other repos", () => {
  assert.equal(parsePytorchPrNumber("https://github.com/pytorch/pytorch/pull/196508/files"), 196508);
  assert.equal(parsePytorchPrNumber("pytorch/pytorch#12"), 12);
  assert.equal(parsePytorchPrNumber(5), 5);
  assert.throws(() => parsePytorchPrNumber("https://github.com/pytorch/vision/pull/1"), /pytorch\/pytorch/);
});

test("first load awaits one search for the review queue and one per module; reviews sort most recently updated first, triage newest first", async () => {
  const h = harness({}, { version: 1, modules: ["module: autograd"], snapshot: null });
  const api = createPytorchWorkflowApi(h.deps);
  const response = await api.queues();
  assert.equal(h.queries.length, 2);
  assert.deepEqual(response.review.items.map((pr) => pr.number), [5, 6, 4]);
  const triage = response.triage[0];
  assert.equal(triage.module, "module: autograd");
  assert.deepEqual(triage.items.map((item) => [item.number, item.ageDays, item.overdue]), [[11, 2, false], [10, 21, true]]);
  assert.equal(response.refreshing, false);
});

test("a fresh snapshot is served without GitHub calls; stale or module changes refresh in the background", async () => {
  const h = harness({}, { version: 1, modules: [], snapshot: null });
  const api = createPytorchWorkflowApi(h.deps);
  await api.queues();
  assert.equal(h.queries.length, 1);
  await api.queues();
  assert.equal(h.queries.length, 1, "fresh snapshot must not re-query");

  await api.setModules({ modules: ["module: autograd"] });
  await api.settle();
  assert.equal(h.queries.length, 3, "module change refetches every queue");
  assert.deepEqual(h.stored()?.snapshot?.modules, ["module: autograd"]);

  h.setNow("2026-09-10T12:06:00Z");
  const stale = await api.queues();
  assert.equal(stale.refreshing, true);
  assert.equal(stale.triage[0].items.length, 2, "stale data stays visible while refreshing");
  await api.settle();
  assert.equal(h.queries.length, 5);
});

test("a failing queue keeps its previous results and reports a warning", async () => {
  let fail = false;
  const h = harness({}, { version: 1, modules: [], snapshot: null });
  const original = h.deps.searchPullRequests;
  h.deps.searchPullRequests = async (query) => {
    if (fail) throw new Error("gh: HTTP 502");
    return original(query);
  };
  const api = createPytorchWorkflowApi(h.deps);
  await api.queues();
  fail = true;
  await api.queues({ refresh: true });
  await api.settle();
  const response = await api.queues();
  assert.equal(response.review.items.length, 3);
  assert.deepEqual(response.warnings, ["Could not load review queue: HTTP 502"]);
});

test("issue triage applies only workflow labels and requires a reason for won't fix", async () => {
  const h = harness({}, { version: 1, modules: ["module: autograd"], snapshot: null });
  const api = createPytorchWorkflowApi(h.deps);
  await api.queues();
  await assert.rejects(api.triageIssue({ number: 10, label: "bug" }), /one of/);
  await assert.rejects(api.triageIssue({ number: 10, label: "won't fix" }), /explain/);
  assert.deepEqual(h.calls, []);

  await api.triageIssue({ number: 10, label: "won't fix", comment: "Low ROI for now." });
  assert.deepEqual(h.calls, ["label 10 won't fix", "comment 10 Low ROI for now."]);
  const response = await api.queues();
  assert.deepEqual(response.triage[0].items.map((item) => item.number), [11]);
  assert.equal(response.triage[0].total, 1);
});

test("PR status reports stage and whether the viewer is a requested reviewer", async () => {
  const h = harness();
  const api = createPytorchWorkflowApi(h.deps);
  const status = await api.prStatus({ prUrl: "https://github.com/pytorch/pytorch/pull/77" });
  assert.equal(status.pr.number, 77);
  assert.deepEqual([status.pr.stage.stage, status.pr.stage.actor], ["triaged", "bot"]);
  assert.deepEqual([status.viewerIsReviewer, status.viewerIsAuthor], [true, false]);
});

test("issue notifications are read live on every response and a failing read degrades to none", async () => {
  let notifications: Array<{ id: string }> = [{ id: "n1" }];
  const h = harness({ listIssueNotifications: async () => notifications as never });
  const api = createPytorchWorkflowApi(h.deps);
  assert.deepEqual((await api.queues()).issueNotifications.map((item) => item.id), ["n1"]);
  notifications = [];
  assert.deepEqual((await api.queues()).issueNotifications, []);
  h.deps.listIssueNotifications = async () => { throw new Error("inbox down"); };
  assert.deepEqual((await createPytorchWorkflowApi(h.deps).queues()).issueNotifications, []);
});

test("successful triage writes are reported for activity tracking; failed writes are not", async () => {
  const actions: string[] = [];
  const h = harness({ onAction: ({ action, number, title }) => { actions.push(`${action} ${number} ${title}`); } }, { version: 1, modules: ["module: autograd"], snapshot: null });
  const api = createPytorchWorkflowApi(h.deps);
  await api.queues();
  await api.triageIssue({ number: 10, label: "actionable" });
  h.deps.addLabels = async () => { throw new Error("gh: HTTP 403"); };
  await assert.rejects(api.triageIssue({ number: 11, label: "needs design" }), /403/);
  assert.deepEqual(actions, ["triage:actionable 10 bug"]);
});

test("PRs GitHub search still lists after they closed or merged are dropped from the review queue", async () => {
  const h = harness();
  h.deps.searchPullRequests = async () => ({ total: 3, items: [pull({ number: 1 }), pull({ number: 2, state: "CLOSED" }), pull({ number: 3, state: "MERGED" })] });
  const response = await createPytorchWorkflowApi(h.deps).queues();
  assert.deepEqual(response.review.items.map((pr) => pr.number), [1]);
  assert.equal(response.review.total, 1);
});

test("a PR the viewer requested changes on leaves the review queue until the author re-requests them", async () => {
  const h = harness();
  h.deps.searchPullRequests = async () => ({ total: 4, items: [
    pull({ number: 1 }),
    // Viewer requested changes; still listed through a team request: waiting on the author.
    pull({ number: 2, reviewers: ["team:autograd"], changesRequestedBy: ["viewer"], reviewDecision: "CHANGES_REQUESTED" }),
    // Viewer requested changes, then the author re-requested the viewer: needs the viewer again.
    pull({ number: 3, reviewers: ["viewer"], changesRequestedBy: ["viewer"], reviewDecision: "CHANGES_REQUESTED" }),
    // Someone else requested changes; the viewer still owes a review.
    pull({ number: 4, reviewers: ["viewer"], changesRequestedBy: ["bob"], reviewDecision: "CHANGES_REQUESTED" }),
  ] });
  const response = await createPytorchWorkflowApi(h.deps).queues();
  assert.deepEqual(response.review.items.map((pr) => pr.number).sort(), [1, 3, 4]);
  assert.equal(response.review.total, 3);  const again = response.review.items.find((pr) => pr.number === 3)!.stage;
  assert.equal(again.actor, "reviewers", "a re-requested PR is the viewer's turn, not the author's");
  assert.equal(again.label, "Review again");
});

test("hiding kicks a PR out locally until it sees new activity, without touching GitHub", async () => {
  const h = harness();
  const api = createPytorchWorkflowApi(h.deps);
  await api.queues();
  await api.hidePr({ number: 5 });
  assert.deepEqual(h.calls, []);
  assert.deepEqual((await api.queues()).review.items.map((pr) => pr.number), [6, 4]);

  h.deps.searchPullRequests = async () => ({ total: 1, items: [pull({ number: 5, updatedAt: "2026-09-11T00:00:00Z" })] });
  await api.queues({ refresh: true });
  await api.settle();
  assert.deepEqual((await api.queues()).review.items.map((pr) => pr.number), [5], "new activity after hiding brings it back");

  await api.hidePr({ number: 5 });
  await api.hidePr({ number: 5, hidden: false });
  assert.deepEqual((await api.queues()).review.items.map((pr) => pr.number), [5], "unhide restores it");
});

test("a store written before pre-review was retired still loads without its pre-review data", async () => {
  const legacy = {
    version: 1,
    modules: [],
    snapshot: { login: "viewer", fetchedAt: NOW, modules: [], preReview: { total: 1, items: [{ ...pull({ number: 2, labels: ["triaged"] }), id: "PR_2", body: "", viewerThumbsUp: true, linkedIssues: [] }] }, review: { total: 1, items: [{ ...withoutChangesRequestedBy(pull({ number: 5 })), id: "PR_5", body: "secret description", viewerThumbsUp: false, linkedIssues: [] }] }, triage: [], warnings: [] },
    assessments: { 2: { number: 2, recommendation: "accept", why: "ok", preconditions: null, notes: [], comment: null, source: "AI", assessedAt: NOW, prUpdatedAt: NOW } },
    chats: { 2: [{ role: "user", text: "hi", at: NOW }] },
    hidden: { 6: NOW },
  } as unknown as PytorchStore;
  const h = harness({}, legacy);
  const api = createPytorchWorkflowApi(h.deps);
  const response = await api.queues();
  assert.equal(h.queries.length, 0, "the legacy snapshot is still fresh");
  assert.deepEqual(response.review.items.map((pr) => pr.number), [5]);
  assert.equal("preReview" in response, false);
  assert.equal(["body", "id", "viewerThumbsUp", "linkedIssues"].some((field) => field in response.review.items[0]), false);
  await api.hidePr({ number: 5 });
  assert.equal("preReview" in (h.stored()?.snapshot ?? {}), false);
  assert.equal("body" in (h.stored()?.snapshot?.review.items[0] ?? {}), false);
  assert.deepEqual(h.stored()?.snapshot?.review.items[0].changesRequestedBy, [], "an item stored before changesRequestedBy loads as none");
  assert.deepEqual(Object.keys(h.stored() ?? {}).sort(), ["hidden", "modules", "snapshot", "version"]);
  assert.deepEqual(Object.keys(h.stored()?.hidden ?? {}).sort(), ["5", "6"]);
});
