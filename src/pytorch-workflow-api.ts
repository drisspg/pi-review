import { summarizeGhError } from "./gh-error.js";
import type { InboxItem, PullRequestRef, PytorchIssueSnapshot, PytorchPullSnapshot, PytorchQueueIssue, PytorchQueuePr, PytorchQueuesResponse, PytorchSearchResult, PytorchStageInfo, StoredPullRequest } from "./types.js";

/**
 * PyTorch's label-driven issue/PR workflow (CONTRIBUTING.md "Issue and PR Workflow",
 * docs/source/community/maintainer_guide.md). Queue queries mirror the maintainer guide's
 * links verbatim, scoped to the repo so GitHub's API search matches the web search.
 */
export const PYTORCH_REPO = "pytorch/pytorch";
export const ISSUE_TRIAGE_LABELS = ["needs reproduction", "needs research", "needs design", "actionable", "won't fix"] as const;
export type IssueTriageLabel = (typeof ISSUE_TRIAGE_LABELS)[number];
/** Maintainers fully triage issues within one week of creation. */
export const TRIAGE_SLA_DAYS = 7;

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_STALE_MS = 5 * 60 * 1000;
const MODULE_LABELS_TTL_MS = 24 * 60 * 60 * 1000;

function quoteLabel(label: string): string {
  return /[\s:']/.test(label) ? `label:"${label}"` : `label:${label}`;
}

function excludeLabels(labels: readonly string[]): string {
  return labels.map((label) => `-${quoteLabel(label)}`).join(" ");
}

export function pytorchQueueQueries(modules: string[]): { review: string; triage: Array<{ module: string; query: string }> } {
  const repo = `repo:${PYTORCH_REPO}`;
  return {
    review: `${repo} is:pr is:open review-requested:@me ${quoteLabel("ready for review")} ${excludeLabels(["missing actionable issue"])}`,
    triage: modules.map((module) => ({ module, query: `${repo} is:issue is:open label:triaged ${quoteLabel(module)} ${excludeLabels(ISSUE_TRIAGE_LABELS)}` })),
  };
}

/** The same search on github.com, so every queue has a one-click escape hatch. */
export function githubSearchUrl(query: string): string {
  const kind = /\bis:issue\b/.test(query) ? "issues" : "pulls";
  return `https://github.com/${PYTORCH_REPO}/${kind}?q=${encodeURIComponent(query.replace(`repo:${PYTORCH_REPO} `, ""))}`;
}

function has(labels: string[], name: string): boolean {
  return labels.some((label) => label.toLowerCase() === name);
}

/**
 * Pure stage classifier for the PR lifecycle. Labels are bot-managed (maintainers never add
 * `in progress` or `ready for review` by hand), so precedence follows the lifecycle order:
 * terminal states, GitHub draft, the `missing actionable issue` holding label, approval, then
 * the most advanced workflow label.
 */
export function classifyPullRequestStage(pr: { labels: string[]; isDraft: boolean; state: "OPEN" | "MERGED" | "CLOSED"; reviewDecision: PytorchPullSnapshot["reviewDecision"] }): PytorchStageInfo {
  const flags = { stale: has(pr.labels, "stale"), highPriority: has(pr.labels, "high priority") };
  if (pr.state === "MERGED") return { ...flags, stage: "merged", label: "Merged", actor: "none", next: "Nothing left to do." };
  if (pr.state === "CLOSED") return { ...flags, stage: "closed", label: "Closed", actor: "none", next: "Closed; further discussion belongs on the linked issue." };
  if (pr.isDraft) return { ...flags, stage: "draft", label: "Draft", actor: "author", next: "Author marks the PR ready once the description and code can be looked at." };
  if (has(pr.labels, "missing actionable issue")) return { ...flags, stage: "missing-issue", label: "Missing actionable issue", actor: "author", next: "Link an actionable issue or name the sponsoring maintainer; a maintainer can also remove the label." };
  if (pr.reviewDecision === "APPROVED") return { ...flags, stage: "accepted", label: "Accepted", actor: "author", next: "Author fixes CI failures and comments @pytorchbot merge." };
  if (has(pr.labels, "ready for review")) {
    if (pr.reviewDecision === "CHANGES_REQUESTED") return { ...flags, stage: "changes-requested", label: "Changes requested", actor: "author", next: "Author addresses the requested changes." };
    return { ...flags, stage: "ready-for-review", label: "Ready for review", actor: "reviewers", next: "One assigned reviewer does the full review." };
  }
  if (has(pr.labels, "in progress")) return { ...flags, stage: "in-progress", label: "In progress", actor: "author", next: "Author iterates until automated review and CI pass; automation then adds `ready for review`." };
  if (has(pr.labels, "triaged")) return { ...flags, stage: "triaged", label: "Triaged", actor: "bot", next: "Automated review adds `in progress`." };
  return { ...flags, stage: "awaiting-triage", label: "Awaiting triage", actor: "bot", next: "Triage assigns one reviewer per module and adds `triaged`." };
}

export function toQueueIssue(issue: PytorchIssueSnapshot, nowIso: string): PytorchQueueIssue {
  const ageDays = Math.max(0, Math.floor((Date.parse(nowIso) - Date.parse(issue.createdAt)) / DAY_MS));
  return { ...issue, ageDays, overdue: ageDays >= TRIAGE_SLA_DAYS, highPriority: has(issue.labels, "high priority") };
}

function localPrKey(number: number): string {
  return `github.com/${PYTORCH_REPO}#${number}`;
}

export function toQueuePr(pr: PytorchPullSnapshot, localKeys: Set<string>): PytorchQueuePr {
  return { ...pr, stage: classifyPullRequestStage(pr), localPrKey: localKeys.has(localPrKey(pr.number)) ? localPrKey(pr.number) : null };
}

/** A changes-requested PR left in the review queue (see `visibleQueue`) is the viewer's turn, not the author's. */
function toReviewQueuePr(pr: PytorchPullSnapshot, localKeys: Set<string>): PytorchQueuePr {
  const queued = toQueuePr(pr, localKeys);
  if (queued.stage.stage !== "changes-requested") return queued;
  return { ...queued, stage: { ...queued.stage, stage: "ready-for-review", label: "Review again", actor: "reviewers", next: "Changes were requested; your review is requested again." } };
}

/**
 * GitHub's search index lags behind state changes, so an `is:open` search can still return a
 * PR closed seconds ago; trust each node's own state. A PR the viewer requested changes on waits
 * on its author, so it leaves until the author re-requests the viewer directly (reviewing clears
 * the viewer's own request, so a direct request means a re-request); a team request alone does
 * not bring it back. Hidden PRs stay out until they see activity after being hidden.
 */
export function visibleQueue(result: PytorchSearchResult<PytorchPullSnapshot>, hidden: Record<string, string>, login: string | null): PytorchSearchResult<PytorchPullSnapshot> {
  const items = result.items.filter((pr) => {
    if (pr.state !== "OPEN") return false;
    if (login != null && pr.changesRequestedBy.includes(login) && !pr.reviewers.includes(login)) return false;
    const hiddenAt = hidden[pr.number];
    return hiddenAt == null || pr.updatedAt > hiddenAt;
  });
  return { total: Math.max(items.length, result.total - (result.items.length - items.length)), items };
}

function byRecentlyUpdated(items: PytorchQueuePr[]): PytorchQueuePr[] {
  return [...items].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export type PytorchStore = {
  version: 1;
  modules: string[];
  snapshot: {
    login: string | null;
    fetchedAt: string;
    /** Modules the triage queues were fetched for; a mismatch with `modules` forces a refresh. */
    modules: string[];
    review: PytorchSearchResult<PytorchPullSnapshot>;
    triage: Array<PytorchSearchResult<PytorchIssueSnapshot> & { module: string }>;
    warnings: string[];
  } | null;
  /** PRs the viewer kicked out of their queues (number -> hiddenAt); they return on newer PR activity. */
  hidden?: Record<string, string>;
};

export type PytorchWorkflowDeps = {
  fetchViewerLogin: () => Promise<string | null>;
  searchPullRequests: (query: string) => Promise<PytorchSearchResult<PytorchPullSnapshot>>;
  searchIssues: (query: string) => Promise<PytorchSearchResult<PytorchIssueSnapshot>>;
  fetchPullRequest: (ref: PullRequestRef) => Promise<PytorchPullSnapshot>;
  listModuleLabels: () => Promise<string[]>;
  addLabels: (ref: PullRequestRef, labels: string[]) => Promise<void>;
  addComment: (ref: PullRequestRef, body: string) => Promise<void>;
  listRecentPullRequests: () => Promise<StoredPullRequest[]>;
  /** pytorch/pytorch issue notifications, read live from the inbox snapshot on every response. */
  listIssueNotifications: () => Promise<InboxItem[]>;
  /** Successful workflow writes, for the review activity ledger. */
  onAction?: (input: { action: `triage:${string}`; number: number; title: string | null; url: string }) => void;
  readStore: () => Promise<PytorchStore | null>;
  writeStore: (store: PytorchStore) => Promise<void>;
  now: () => string;
  logger?: { info: (scope: string, message: string, data?: Record<string, unknown>) => void; warn: (scope: string, message: string, data?: Record<string, unknown>) => void };
  staleMs?: number;
};

export type PytorchPrStatus = { pr: PytorchQueuePr; login: string | null; viewerIsAuthor: boolean; viewerIsReviewer: boolean };

export type PytorchWorkflowApi = {
  queues: (options?: { refresh?: boolean }) => Promise<PytorchQueuesResponse>;
  setModules: (payload: Record<string, unknown>) => Promise<{ modules: string[] }>;
  moduleLabels: () => Promise<{ labels: string[] }>;
  prStatus: (payload: Record<string, unknown>) => Promise<PytorchPrStatus>;
  triageIssue: (payload: Record<string, unknown>) => Promise<{ number: number; label: IssueTriageLabel }>;
  /** Local-only: kick a PR out of the queues until it sees new activity. Never touches GitHub. */
  hidePr: (payload: Record<string, unknown>) => Promise<{ number: number; hidden: boolean }>;
  settle: () => Promise<void>;
};

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const shortError = summarizeGhError;

function pytorchRef(number: number): PullRequestRef {
  const [owner, repo] = PYTORCH_REPO.split("/");
  return { host: "github.com", owner, repo, number };
}

function requiredNumber(payload: Record<string, unknown>): number {
  const value = payload.number;
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) throw new Error("Expected a positive integer number");
  return value;
}

/** Accepts `https://github.com/pytorch/pytorch/pull/123`, `pytorch/pytorch#123`, or a bare number. */
export function parsePytorchPrNumber(input: unknown): number {
  if (typeof input === "number" && Number.isInteger(input) && input > 0) return input;
  const text = typeof input === "string" ? input.trim() : "";
  const match = /^(?:https?:\/\/github\.com\/pytorch\/pytorch\/(?:pull|issues)\/|(?:github\.com\/)?pytorch\/pytorch#)?(\d+)(?:[/?#].*)?$/i.exec(text);
  if (match == null) throw new Error("Expected a pytorch/pytorch PR URL or number");
  return Number.parseInt(match[1], 10);
}

export function normalizeModules(raw: unknown): string[] {
  if (!Array.isArray(raw)) throw new Error("Expected modules to be an array of label names");
  const modules: string[] = [];
  for (const value of raw) {
    if (typeof value !== "string") throw new Error("Expected modules to be label names");
    const label = value.trim().replace(/\s+/g, " ");
    if (!/^(module|oncall): \S/.test(label)) throw new Error(`"${label}" is not a module label; expected "module: \u2026" or "oncall: \u2026"`);
    if (!modules.includes(label)) modules.push(label);
  }
  if (modules.length > 12) throw new Error("Track at most 12 modules; each one costs a GitHub search per refresh");
  return modules;
}

const PULL_FIELDS = ["number", "title", "url", "author", "createdAt", "updatedAt", "state", "isDraft", "additions", "deletions", "changedFiles", "labels", "reviewers", "reviewDecision", "checks"] as const satisfies ReadonlyArray<keyof PytorchPullSnapshot>;

function knownSnapshot(snapshot: PytorchStore["snapshot"]): PytorchStore["snapshot"] {
  if (snapshot == null) return null;
  const { login, fetchedAt, modules, review, triage, warnings } = snapshot;
  // Stores older than `changesRequestedBy` lack it; treat as none until the next refresh.
  const items = review.items.map((pr) => ({ ...Object.fromEntries(PULL_FIELDS.map((field) => [field, pr[field]])), changesRequestedBy: pr.changesRequestedBy ?? [] }) as PytorchPullSnapshot);
  return { login, fetchedAt, modules, review: { total: review.total, items }, triage, warnings };
}

export function createPytorchWorkflowApi(deps: PytorchWorkflowDeps): PytorchWorkflowApi {
  const staleMs = deps.staleMs ?? DEFAULT_STALE_MS;
  let store: PytorchStore | null = null;
  let loaded: Promise<void> | null = null;
  let inFlight: Promise<void> | null = null;
  let moduleLabels: { at: number; labels: string[] } | null = null;

  function load(): Promise<void> {
    loaded ??= deps.readStore().then((stored) => {
      // Keep known fields only: older stores also carry retired pre-review data (assessments, chats, a
      // preReview queue, PR descriptions and reactions), which must not reach responses or later writes.
      if (store == null) store = stored?.version === 1 ? { version: 1, modules: stored.modules, snapshot: knownSnapshot(stored.snapshot), hidden: stored.hidden } : { version: 1, modules: [], snapshot: null };
    }).catch((error: unknown) => {
      deps.logger?.warn("pytorch", "could not read persisted workflow store", { error: errorText(error) });
      store ??= { version: 1, modules: [], snapshot: null };
    });
    return loaded;
  }

  async function persist(next: PytorchStore): Promise<void> {
    store = next;
    try {
      await deps.writeStore(next);
    } catch (error) {
      deps.logger?.warn("pytorch", "could not persist workflow store", { error: errorText(error) });
    }
  }

  function current(): PytorchStore {
    return store ?? { version: 1, modules: [], snapshot: null };
  }

  /** Sequential on purpose: 1 + modules searches per refresh, never a burst against the shared secondary rate limit. */
  async function refresh(): Promise<void> {
    const modules = current().modules;
    const queries = pytorchQueueQueries(modules);
    const previous = current().snapshot;
    const warnings: string[] = [];
    const empty = { total: 0, items: [] };
    async function attempt<T>(label: string, work: () => Promise<T>, fallback: T): Promise<T> {
      try {
        return await work();
      } catch (error) {
        warnings.push(`Could not load ${label}: ${shortError(error)}`);
        return fallback;
      }
    }
    const login = await deps.fetchViewerLogin();
    const review = await attempt("review queue", () => deps.searchPullRequests(queries.review), previous?.review ?? empty);
    const triage: NonNullable<PytorchStore["snapshot"]>["triage"] = [];
    for (const { module, query } of queries.triage) {
      const fallback = previous?.triage.find((entry) => entry.module === module) ?? { module, ...empty };
      triage.push({ module, ...(await attempt(`${module} triage queue`, () => deps.searchIssues(query), fallback)) });
    }
    deps.logger?.info("pytorch", "queues refreshed", { review: review.total, modules: modules.length, warnings: warnings.length });
    await persist({ ...current(), snapshot: { login, fetchedAt: deps.now(), modules, review, triage, warnings } });
  }

  function startRefresh(): Promise<void> {
    inFlight ??= refresh().catch((error: unknown) => {
      deps.logger?.warn("pytorch", "queue refresh failed", { error: errorText(error) });
    }).finally(() => {
      inFlight = null;
    });
    return inFlight;
  }

  async function updateSnapshot(update: (snapshot: NonNullable<PytorchStore["snapshot"]>) => NonNullable<PytorchStore["snapshot"]>): Promise<void> {
    await load();
    const snapshot = current().snapshot;
    if (snapshot != null) await persist({ ...current(), snapshot: update(snapshot) });
  }

  function snapshotTitle(number: number): string | null {
    const snapshot = current().snapshot;
    const items = [...(snapshot?.review.items ?? []), ...(snapshot?.triage.flatMap((entry) => entry.items) ?? [])];
    return items.find((item) => item.number === number)?.title ?? null;
  }

  function reportAction(action: Parameters<NonNullable<PytorchWorkflowDeps["onAction"]>>[0]["action"], number: number, kind: "pull" | "issues"): void {
    deps.onAction?.({ action, number, title: snapshotTitle(number), url: `https://github.com/${PYTORCH_REPO}/${kind}/${number}` });
  }

  async function response(): Promise<PytorchQueuesResponse> {
    const { modules, snapshot } = current();
    const now = deps.now();
    const [localPrs, issueNotifications] = await Promise.all([deps.listRecentPullRequests(), deps.listIssueNotifications().catch((error: unknown) => {
      deps.logger?.warn("pytorch", "could not read issue notifications", { error: errorText(error) });
      return [];
    })]);
    const localKeys = new Set(localPrs.map((pr) => pr.key));
    const queries = pytorchQueueQueries(modules);
    const review = visibleQueue(snapshot?.review ?? { total: 0, items: [] }, current().hidden ?? {}, snapshot?.login ?? null);
    return {
      login: snapshot?.login ?? null,
      fetchedAt: snapshot?.fetchedAt ?? null,
      refreshing: inFlight != null,
      modules,
      review: { total: review.total, items: byRecentlyUpdated(review.items.map((pr) => toReviewQueuePr(pr, localKeys))), githubUrl: githubSearchUrl(queries.review) },
      triage: queries.triage.map(({ module, query }) => {
        const entry = snapshot?.triage.find((candidate) => candidate.module === module);
        // Newest first: the one-week SLA is about fresh issues, and long-triaged backlogs would otherwise bury them.
        const items = (entry?.items ?? []).map((issue) => toQueueIssue(issue, now)).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
        return { module, total: entry?.total ?? 0, items, githubUrl: githubSearchUrl(query) };
      }),
      issueNotifications,
      warnings: snapshot?.warnings ?? [],
    };
  }

  return {
    async queues(options) {
      await load();
      const { modules, snapshot } = current();
      const moduleMismatch = snapshot != null && snapshot.modules.join("\n") !== modules.join("\n");
      if (snapshot == null) await startRefresh();
      else if (options?.refresh === true || moduleMismatch || Date.parse(deps.now()) - Date.parse(snapshot.fetchedAt) > staleMs) void startRefresh();
      return response();
    },
    async setModules(payload) {
      const modules = normalizeModules(payload.modules);
      await load();
      await persist({ ...current(), modules });
      void startRefresh();
      return { modules };
    },
    async moduleLabels() {
      const now = Date.parse(deps.now());
      if (moduleLabels == null || now - moduleLabels.at > MODULE_LABELS_TTL_MS) moduleLabels = { at: now, labels: await deps.listModuleLabels() };
      return { labels: moduleLabels.labels };
    },
    async prStatus(payload) {
      const number = parsePytorchPrNumber(payload.prUrl ?? payload.number);
      const [snapshot, login] = await Promise.all([deps.fetchPullRequest(pytorchRef(number)), deps.fetchViewerLogin(), load()]);
      const localKeys = new Set((await deps.listRecentPullRequests()).map((pr) => pr.key));
      return { pr: toQueuePr(snapshot, localKeys), login, viewerIsAuthor: login != null && snapshot.author === login, viewerIsReviewer: login != null && snapshot.reviewers.includes(login) };
    },
    async triageIssue(payload) {
      const number = requiredNumber(payload);
      const label = payload.label;
      if (typeof label !== "string" || !(ISSUE_TRIAGE_LABELS as readonly string[]).includes(label)) throw new Error(`Expected label to be one of ${ISSUE_TRIAGE_LABELS.join(", ")}`);
      const comment = typeof payload.comment === "string" ? payload.comment.trim() : "";
      if (label === "won't fix" && comment.length === 0) throw new Error("won't fix is final: explain the reason in a comment");
      const ref = pytorchRef(number);
      await deps.addLabels(ref, [label]);
      if (comment.length > 0) await deps.addComment(ref, comment);
      reportAction(`triage:${label}`, number, "issues");
      await updateSnapshot((snapshot) => ({
        ...snapshot,
        triage: snapshot.triage.map((entry) => {
          const items = entry.items.filter((item) => item.number !== number);
          return { ...entry, items, total: Math.max(0, entry.total - (entry.items.length - items.length)) };
        }),
      }));
      return { number, label: label as IssueTriageLabel };
    },
    async hidePr(payload) {
      const number = requiredNumber(payload);
      const hidden = payload.hidden !== false;
      await load();
      const next = { ...current().hidden };
      if (hidden) next[number] = deps.now();
      else delete next[number];
      await persist({ ...current(), hidden: next });
      return { number, hidden };
    },
    async settle() {
      await load();
      while (inFlight != null) await inFlight;
    },
  };
}
