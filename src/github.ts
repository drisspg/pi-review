import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { fileFingerprint } from "./file-fingerprint.js";
import { markGeneratedPullFiles, parseGitattributes, type GitattributesRule } from "./gitattributes.js";
import { logger } from "./logger.js";
import { prKey } from "./pr.js";
import { groupReplyThreads } from "./review-threads.js";
import type { GithubReview } from "./activity-api.js";
import type { PrunePrState } from "./checkout-prune-api.js";
import type { StackMemberState } from "./stack-api.js";
import type { InboxSubjectRef } from "./inbox-api.js";
import type { CheckRollupState, CommitChecks, GitHubDraftComment, GitHubNotification, InboxLatestActivity, GitHubDraftCommentInput, GitHubPendingReview, GitHubPendingReviewLookup, InboxSubjectKind, InboxSubjectSnapshot, PullFile, PullIssueComment, PullRequest, PullRequestDiscussion, PullRequestRef, PullRequestReviewData, PullRequestReviewDecision, PullRequestReviewSummary, PullReviewComment, PytorchEvidenceComment, PytorchIssueSnapshot, PytorchPreReviewEvidence, PytorchPullSnapshot, PytorchSearchResult, StoredPullRequest, ViewerPullRequest, ViewerPullRequestScope } from "./types.js";

const execFileAsync = promisify(execFile);

export type ExecFileOptions = { maxBuffer: number };

export type GitHubRuntime = {
  execFile: (command: string, args: string[], options: ExecFileOptions) => Promise<{ stdout: string; stderr: string }>;
  sleep: (ms: number) => Promise<void>;
  mkdtemp: (prefix: string) => Promise<string>;
  rm: (path: string) => Promise<void>;
  now: () => string;
  writeFile: (path: string, data: string) => Promise<void>;
};

export type GitHubClient = {
  fetchPullRequestReviewData: (ref: PullRequestRef) => Promise<PullRequestReviewData>;
  fetchDiscussion: (ref: PullRequestRef) => Promise<PullRequestDiscussion>;
  compareCommits: (ref: PullRequestRef, baseSha: string, headSha: string) => Promise<{ files: PullFile[]; totalCommits: number }>;
  fetchCommitChecks: (ref: PullRequestRef, sha: string) => Promise<CommitChecks>;
  fetchFileText: (ref: PullRequestRef, path: string, sha: string) => Promise<string>;
  fetchPendingPullRequestReview: (ref: PullRequestRef) => Promise<GitHubPendingReviewLookup>;
  createPendingPullRequestReview: (ref: PullRequestRef, pullRequestId: string) => Promise<string>;
  addPendingPullRequestReviewThread: (ref: PullRequestRef, reviewId: string, comment: GitHubDraftCommentInput) => Promise<void>;
  submitPullRequestReview: (ref: PullRequestRef, payload: unknown) => Promise<unknown>;
  replyToReviewComment: (ref: PullRequestRef, commentId: number, body: string) => Promise<unknown>;
  addIssueComment: (ref: PullRequestRef, body: string) => Promise<unknown>;
  editReviewComment: (ref: PullRequestRef, commentId: number, body: string) => Promise<unknown>;
  editIssueComment: (ref: PullRequestRef, commentId: number, body: string) => Promise<unknown>;
  editReviewSummary: (ref: PullRequestRef, reviewId: number, body: string) => Promise<unknown>;
  setReviewThreadResolved: (ref: PullRequestRef, threadId: string, resolved: boolean) => Promise<{ id: string; isResolved: boolean }>;
  fetchViewerLogin: () => Promise<string | null>;
  fetchNotifications: () => Promise<GitHubNotification[]>;
  fetchSubjectSnapshots: (refs: InboxSubjectRef[]) => Promise<InboxSubjectSnapshot[]>;
  fetchViewerPullRequests: (login: string, scope: ViewerPullRequestScope) => Promise<ViewerPullRequest[]>;
  fetchLatestActivity: (urls: string[], login: string | null) => Promise<Map<string, InboxLatestActivity>>;
  markNotificationDone: (threadId: string) => Promise<void>;
  unsubscribeNotification: (threadId: string) => Promise<void>;
  searchWorkflowPullRequests: (query: string) => Promise<PytorchSearchResult<PytorchPullSnapshot>>;
  searchWorkflowIssues: (query: string) => Promise<PytorchSearchResult<PytorchIssueSnapshot>>;
  fetchWorkflowPullRequest: (ref: PullRequestRef) => Promise<PytorchPullSnapshot>;
  listModuleLabels: (repo: string) => Promise<string[]>;
  addReaction: (ref: PullRequestRef, content: "+1") => Promise<void>;
  addLabels: (ref: PullRequestRef, labels: string[]) => Promise<void>;
  closeIssue: (ref: PullRequestRef) => Promise<void>;
  convertPullRequestToDraft: (ref: PullRequestRef) => Promise<void>;
  fetchPreReviewEvidence: (ref: PullRequestRef) => Promise<PytorchPreReviewEvidence>;
  fetchViewerReviewContributions: (fromIso: string, toIso: string) => Promise<GithubReview[]>;
  fetchPullRequestStates: (refs: PullRequestRef[]) => Promise<Map<string, PrunePrState>>;
  commitExists: (repo: string, sha: string) => Promise<boolean>;
  fetchStackMembers: (repo: string, numbers: number[]) => Promise<StackMemberState[]>;
  fetchPullRequestBody: (ref: PullRequestRef) => Promise<string | null>;
};

const defaultRuntime: GitHubRuntime = {
  async execFile(command, args, options) {
    const { stdout, stderr } = await execFileAsync(command, args, options);
    return { stdout, stderr };
  },
  async mkdtemp(prefix) {
    return await mkdtemp(prefix);
  },
  async rm(path) {
    await rm(path, { recursive: true, force: true });
  },
  now: () => new Date().toISOString(),
  sleep: (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms)),
  async writeFile(path, data) {
    await writeFile(path, data, "utf8");
  },
};

function isServerError(error: unknown): boolean {
  const text = `${error instanceof Error ? error.message : String(error)} ${String((error as { stderr?: unknown })?.stderr ?? "")}`;
  return /HTTP 50[0-9]\b/.test(text);
}

type ReviewThreadGraphql = { data?: { repository?: { pullRequest?: { reviewThreads?: { nodes?: Array<{ id: string; isResolved: boolean; comments?: { nodes?: Array<{ databaseId: number | null }> } }>; pageInfo?: { hasNextPage?: boolean; endCursor?: string | null } } } } } };
type ReviewDecisionGraphql = { data?: { repository?: { pullRequest?: { reviewDecision?: PullRequestReviewDecision } } } };
type GraphqlResponse<T> = { data?: T; errors?: Array<{ message?: string }> };
type NotificationRest = { id?: string; reason?: string; unread?: boolean; updated_at?: string; subject?: { title?: string; url?: string | null; latest_comment_url?: string | null; type?: string }; repository?: { full_name?: string } };
type SnapshotGraphql = { number?: number; url?: string; state?: string; merged?: boolean; isDraft?: boolean; reviewDecision?: PullRequestReviewDecision; updatedAt?: string; author?: { login?: string } | null; commits?: { nodes?: Array<{ commit?: { statusCheckRollup?: { state?: string } | null } }> } };
type LabelsGraphql = { labels?: { nodes?: Array<{ name?: string }> } };
type WorkflowPullGraphql = SnapshotGraphql & LabelsGraphql & { id?: string; title?: string; body?: string; createdAt?: string; additions?: number; deletions?: number; changedFiles?: number; reactionGroups?: Array<{ content?: string; viewerHasReacted?: boolean }>; closingIssuesReferences?: { nodes?: Array<LabelsGraphql & { number?: number; title?: string; url?: string }> }; reviewRequests?: { nodes?: Array<{ requestedReviewer?: { login?: string; slug?: string } | null }> } };
type WorkflowIssueGraphql = LabelsGraphql & { number?: number; title?: string; url?: string; createdAt?: string; updatedAt?: string; author?: { login?: string } | null; assignees?: { nodes?: Array<{ login?: string }> }; comments?: { totalCount?: number } };
type ViewerPullGraphql = SnapshotGraphql & LabelsGraphql & { title?: string; mergeable?: string; closedAt?: string | null; mergedAt?: string | null; headRefOid?: string; repository?: { nameWithOwner?: string }; reviewRequests?: { nodes?: Array<{ requestedReviewer?: { login?: string; name?: string } | null }> }; commits?: { nodes?: Array<{ commit?: { statusCheckRollup?: { state?: string; contexts?: { nodes?: Array<{ name?: string; context?: string; conclusion?: string | null; status?: string; state?: string }> } } | null } }> } };
type LatestCommentRest = { user?: { login?: string; type?: string } | null; body?: string | null; html_url?: string };
type ViewerPullsGraphql = { search?: { nodes?: ViewerPullGraphql[]; pageInfo?: { hasNextPage?: boolean; endCursor?: string | null } } };
type PendingReviewCommentGraphql = { id?: string; path?: string; line?: number | null; startLine?: number | null; subjectType?: "LINE" | "FILE"; body?: string; url?: string };
type PendingReviewGraphql = { id?: string; body?: string; state?: string; updatedAt?: string; viewerDidAuthor?: boolean; comments?: { nodes?: PendingReviewCommentGraphql[]; pageInfo?: { hasNextPage?: boolean; endCursor?: string | null } } };

function apiBase(ref: PullRequestRef): string {
  return `/repos/${ref.owner}/${ref.repo}/pulls/${ref.number}`;
}

function pendingReviewComment(comment: PendingReviewCommentGraphql): GitHubDraftComment {
  if (typeof comment.id !== "string" || typeof comment.path !== "string" || typeof comment.body !== "string" || typeof comment.url !== "string") throw new Error("GitHub returned an invalid pending review comment");
  return {
    id: comment.id,
    path: comment.path,
    line: typeof comment.line === "number" ? comment.line : null,
    startLine: typeof comment.startLine === "number" ? comment.startLine : null,
    subjectType: comment.subjectType === "FILE" ? "FILE" : "LINE",
    body: comment.body,
    url: comment.url,
  };
}

function pendingReview(review: PendingReviewGraphql, comments: PendingReviewCommentGraphql[]): GitHubPendingReview {
  if (typeof review.id !== "string") throw new Error("GitHub returned an invalid pending review");
  return {
    id: review.id,
    body: typeof review.body === "string" ? review.body : "",
    comments: comments.map(pendingReviewComment),
    updatedAt: typeof review.updatedAt === "string" ? review.updatedAt : "",
  };
}

function reviewEventFromState(state: string): StoredPullRequest["lastReviewEvent"] {
  if (state === "APPROVED") return "APPROVE";
  if (state === "CHANGES_REQUESTED") return "REQUEST_CHANGES";
  return "COMMENT";
}

/**
 * The head SHA of the viewer's most recent submitted review, so re-review
 * interdiffs work even when the review happened on GitHub itself or before
 * this app started recording reviews. Local records still win on upsert.
 */
function latestViewerReview(reviews: PullRequestReviewSummary[], viewer: string | null): PullRequestReviewSummary | null {
  if (viewer == null) return null;
  const own = reviews.filter((review) => review.user?.login === viewer && typeof review.commit_id === "string" && review.commit_id.length > 0 && review.submitted_at != null);
  own.sort((a, b) => String(b.submitted_at).localeCompare(String(a.submitted_at)));
  return own[0] ?? null;
}

function toStoredPullRequest(ref: PullRequestRef, pr: PullRequest, files: PullFile[], comments: PullReviewComment[], issueComments: PullIssueComment[], reviewSummaries: PullRequestReviewSummary[], reviewDecision: PullRequestReviewDecision, now: string, viewerReview: PullRequestReviewSummary | null): StoredPullRequest {
  return {
    key: prKey(ref),
    ref,
    url: pr.html_url,
    title: pr.title,
    body: pr.body ?? null,
    state: pr.state,
    merged: pr.merged === true || (pr.state === "closed" && pr.labels?.some((label) => label.name?.trim().toLowerCase() === "merged") === true),
    author: pr.user?.login ?? null,
    baseSha: pr.base.sha,
    headSha: pr.head.sha,
    filesChanged: files.length,
    existingCommentCount: comments.length + issueComments.length + reviewSummaries.length,
    lastOpenedAt: now,
    lastReviewedHeadSha: viewerReview?.commit_id ?? null,
    lastReviewEvent: viewerReview == null ? null : reviewEventFromState(viewerReview.state),
    reviewDecision,
  };
}

function subjectKindFromRest(type: string | undefined): InboxSubjectKind {
  if (type === "PullRequest") return "pr";
  if (type === "Issue") return "issue";
  return "other";
}

function subjectNumberFromUrl(url: string | null | undefined): number | null {
  const match = /\/(?:pulls|issues)\/(\d+)$/.exec(url ?? "");
  return match == null ? null : Number.parseInt(match[1], 10);
}

function toNotification(raw: NotificationRest): GitHubNotification | null {
  if (typeof raw.id !== "string" || typeof raw.repository?.full_name !== "string") return null;
  return {
    id: raw.id,
    reason: raw.reason ?? "subscribed",
    unread: raw.unread !== false,
    updatedAt: raw.updated_at ?? "",
    repo: raw.repository.full_name,
    subjectKind: subjectKindFromRest(raw.subject?.type),
    subjectNumber: subjectNumberFromUrl(raw.subject?.url),
    subjectTitle: raw.subject?.title ?? "(untitled)",
    latestCommentUrl: raw.subject?.latest_comment_url ?? null,
  };
}

function checkRollupState(node: SnapshotGraphql): CheckRollupState {
  const state = node.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state;
  return state === "SUCCESS" || state === "FAILURE" || state === "ERROR" || state === "PENDING" || state === "EXPECTED" ? state : null;
}

function snapshotState(node: SnapshotGraphql): InboxSubjectSnapshot["state"] {
  if (node.merged === true || node.state === "MERGED") return "MERGED";
  if (node.state === "OPEN" || node.state === "CLOSED") return node.state;
  return null;
}

function toSnapshot(ref: InboxSubjectRef, node: SnapshotGraphql): InboxSubjectSnapshot {
  return {
    key: `${ref.repo}#${ref.number}`,
    kind: ref.kind,
    url: node.url ?? `https://github.com/${ref.repo}/${ref.kind === "pr" ? "pull" : "issues"}/${ref.number}`,
    state: snapshotState(node),
    isDraft: node.isDraft === true,
    author: node.author?.login ?? null,
    reviewDecision: node.reviewDecision ?? null,
    checks: checkRollupState(node),
    updatedAt: node.updatedAt ?? null,
  };
}

function toViewerPullRequest(node: ViewerPullGraphql): ViewerPullRequest | null {
  const repo = node.repository?.nameWithOwner;
  if (typeof repo !== "string" || typeof node.number !== "number") return null;
  const rollup = node.commits?.nodes?.[0]?.commit?.statusCheckRollup;
  const failingChecks = (rollup?.contexts?.nodes ?? []).filter((context) => context.conclusion === "FAILURE" || context.conclusion === "TIMED_OUT" || context.state === "FAILURE" || context.state === "ERROR").map((context) => context.name ?? context.context ?? "check");
  const mergeable = node.mergeable === "MERGEABLE" || node.mergeable === "CONFLICTING" ? node.mergeable : "UNKNOWN";
  return {
    key: `${repo}#${node.number}`,
    repo,
    number: node.number,
    title: node.title ?? "(untitled)",
    url: node.url ?? `https://github.com/${repo}/pull/${node.number}`,
    state: node.merged === true || node.state === "MERGED" ? "MERGED" : node.state === "CLOSED" ? "CLOSED" : "OPEN",
    closedAt: node.mergedAt ?? node.closedAt ?? null,
    isDraft: node.isDraft === true,
    reviewDecision: node.reviewDecision ?? null,
    mergeable,
    checks: checkRollupState(node),
    failingChecks,
    reviewers: (node.reviewRequests?.nodes ?? []).map((request) => request.requestedReviewer?.login ?? request.requestedReviewer?.name).filter((name): name is string => typeof name === "string"),
    updatedAt: node.updatedAt ?? "",
    headSha: node.headRefOid ?? "",
    localPrKey: null,
    labels: labelNames(node),
  };
}

function labelNames(node: LabelsGraphql): string[] {
  return (node.labels?.nodes ?? []).map((label) => label.name).filter((name): name is string => typeof name === "string");
}

function toWorkflowPull(node: WorkflowPullGraphql): PytorchPullSnapshot | null {
  if (typeof node.number !== "number" || typeof node.id !== "string") return null;
  return {
    id: node.id,
    number: node.number,
    title: node.title ?? "(untitled)",
    url: node.url ?? "",
    author: node.author?.login ?? null,
    body: node.body ?? "",
    createdAt: node.createdAt ?? "",
    updatedAt: node.updatedAt ?? "",
    state: snapshotState(node) ?? "OPEN",
    isDraft: node.isDraft === true,
    additions: node.additions ?? 0,
    deletions: node.deletions ?? 0,
    changedFiles: node.changedFiles ?? 0,
    labels: labelNames(node),
    reviewers: (node.reviewRequests?.nodes ?? []).map((request) => request.requestedReviewer?.login ?? (request.requestedReviewer?.slug == null ? undefined : `team:${request.requestedReviewer.slug}`)).filter((name): name is string => typeof name === "string"),
    reviewDecision: node.reviewDecision ?? null,
    checks: checkRollupState(node),
    viewerThumbsUp: node.reactionGroups?.some((group) => group.content === "THUMBS_UP" && group.viewerHasReacted === true) === true,
    linkedIssues: (node.closingIssuesReferences?.nodes ?? []).flatMap((issue) => {
      if (typeof issue.number !== "number") return [];
      const labels = labelNames(issue);
      return [{ number: issue.number, title: issue.title ?? "", url: issue.url ?? "", labels, actionable: labels.includes("actionable") }];
    }),
  };
}

function toWorkflowIssue(node: WorkflowIssueGraphql): PytorchIssueSnapshot | null {
  if (typeof node.number !== "number") return null;
  return {
    number: node.number,
    title: node.title ?? "(untitled)",
    url: node.url ?? "",
    author: node.author?.login ?? null,
    createdAt: node.createdAt ?? "",
    updatedAt: node.updatedAt ?? "",
    labels: labelNames(node),
    assignees: (node.assignees?.nodes ?? []).map((user) => user.login).filter((login): login is string => typeof login === "string"),
    comments: node.comments?.totalCount ?? 0,
  };
}

const KNOWN_BOTS = new Set(["pytorchmergebot", "pytorch-bot", "facebook-github-bot", "github-actions", "dependabot", "codecov", "meta-codesync"]);
// Low on purpose: GitHub's secondary rate limit counts concurrent requests per account, browser included.
const LATEST_ACTIVITY_CONCURRENCY = 2;
const RECENTLY_CLOSED_DAYS = 14;

function isBotLogin(user: LatestCommentRest["user"]): boolean {
  const login = user?.login ?? "";
  return user?.type === "Bot" || login.endsWith("[bot]") || KNOWN_BOTS.has(login.toLowerCase());
}

function toLatestActivity(raw: LatestCommentRest, fallbackUrl: string, login: string | null): InboxLatestActivity {
  const body = (raw.body ?? "").replace(/\r?\n+/g, " ").replace(/\s+/g, " ").trim();
  return {
    author: raw.user?.login ?? null,
    bot: isBotLogin(raw.user),
    pingsViewer: login != null && new RegExp(`@${login}\\b`, "i").test(body),
    snippet: body.length > 200 ? `${body.slice(0, 197)}…` : body,
    url: raw.html_url ?? fallbackUrl,
  };
}

/** Run async work over a list with bounded concurrency, keeping result order irrelevant (callers key by input). */
async function mapWithConcurrency<T>(inputs: string[], limit: number, work: (input: string) => Promise<T>): Promise<T[]> {
  const results: T[] = [];
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(limit, inputs.length) }, async () => {
    while (cursor < inputs.length) {
      const input = inputs[cursor];
      cursor += 1;
      results.push(await work(input));
    }
  }));
  return results;
}

const SNAPSHOT_FIELDS = "number url state isDraft reviewDecision updatedAt author { login } commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }";
const ISSUE_FIELDS = "number url state updatedAt author { login }";
const SNAPSHOT_BATCH = 40;
const WORKFLOW_PULL_FIELDS = "id number title url body createdAt updatedAt state merged isDraft additions deletions changedFiles reviewDecision author { login } labels(first: 40) { nodes { name } } reactionGroups { content viewerHasReacted } closingIssuesReferences(first: 5) { nodes { number title url labels(first: 30) { nodes { name } } } } reviewRequests(first: 15) { nodes { requestedReviewer { ... on User { login } ... on Team { slug } } } } commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }";
const WORKFLOW_ISSUE_FIELDS = "number title url createdAt updatedAt author { login } labels(first: 30) { nodes { name } } assignees(first: 5) { nodes { login } } comments { totalCount }";
const WORKFLOW_SEARCH_LIMIT = 50;
/** Heavy PR selections make 50-node searches time out on GitHub's side (HTTP 502 / "Something went wrong"); page smaller and retry smaller. */
const WORKFLOW_PAGE_SIZE = 25;
const WORKFLOW_RETRY_PAGE_SIZE = 10;

function isRetryableSearchError(error: unknown): boolean {
  const text = `${error instanceof Error ? error.message : String(error)} ${String((error as { stderr?: unknown } | null)?.stderr ?? "")}`;
  return /HTTP 50[0-9]\b|Something went wrong|timed? ?out|no search results/i.test(text);
}

export function createGitHubClient(runtime: GitHubRuntime = defaultRuntime): GitHubClient {
  let viewerLoginPromise: Promise<string | null> | null = null;

  function fetchViewerLogin(): Promise<string | null> {
    viewerLoginPromise ??= ghApi<{ login?: string }>("/user").then((user) => user.login ?? null).catch((error: unknown) => {
      logger.warn("github", "fetch viewer login failed", { error: error instanceof Error ? error.message : String(error) });
      return null;
    });
    return viewerLoginPromise;
  }

  async function ghApi<T>(path: string): Promise<T> {
    const startedAt = performance.now();
    logger.info("github", "gh api start", { path });
    try {
      const { stdout, stderr } = await runtime.execFile("gh", ["api", path], { maxBuffer: 50 * 1024 * 1024 });
      logger.info("github", "gh api complete", { path, ms: Math.round(performance.now() - startedAt), bytes: stdout.length, stderr: stderr.trim() || undefined });
      return JSON.parse(stdout) as T;
    } catch (error) {
      logger.error("github", "gh api failed", { path, ms: Math.round(performance.now() - startedAt), error: error instanceof Error ? error.message : String(error) });
      throw error;
    }
  }

  async function ghGraphql<T>(query: string, variables: Record<string, string | number>, scope: string, options: { allowPartial?: boolean; retryOnServerError?: boolean } = {}): Promise<T> {
    const startedAt = performance.now();
    const args = ["api", "graphql", "-f", `query=${query}`];
    for (const [key, value] of Object.entries(variables)) args.push(typeof value === "number" ? "-F" : "-f", `${key}=${value}`);
    logger.info("github", `${scope} start`);
    const run = () => runtime.execFile("gh", args, { maxBuffer: 50 * 1024 * 1024 });
    try {
      const { stdout, stderr } = await run().catch(async (error: unknown) => {
        // Heavy search queries occasionally 502/504 at GitHub's edge; one retry after a short pause usually succeeds.
        if (options.retryOnServerError && isServerError(error)) {
          logger.warn("github", `${scope} retrying after server error`, { error: error instanceof Error ? error.message.slice(-40) : String(error) });
          await runtime.sleep(1500);
          return run();
        }
        throw error;
      }).catch((error: unknown) => {
        // gh exits non-zero when a GraphQL response carries partial errors but still prints the JSON body.
        const partialStdout = typeof (error as { stdout?: unknown })?.stdout === "string" ? (error as { stdout: string }).stdout : "";
        if (options.allowPartial && partialStdout.trim().startsWith("{")) return { stdout: partialStdout, stderr: "" };
        throw error;
      });
      const response = JSON.parse(stdout) as GraphqlResponse<T>;
      if (response.errors?.length) {
        const message = response.errors.map((error) => error.message ?? "GraphQL error").join("; ");
        if (!options.allowPartial || response.data == null) throw new Error(message);
        logger.warn("github", `${scope} partial`, { errors: message.slice(0, 500) });
      }
      if (response.data == null) throw new Error("GitHub GraphQL response did not include data");
      logger.info("github", `${scope} complete`, { ms: Math.round(performance.now() - startedAt), bytes: stdout.length, stderr: stderr.trim() || undefined });
      return response.data;
    } catch (error) {
      logger.error("github", `${scope} failed`, { ms: Math.round(performance.now() - startedAt), error: error instanceof Error ? error.message : String(error) });
      throw error;
    }
  }

  async function fetchReviewDecision(ref: PullRequestRef): Promise<PullRequestReviewDecision> {
    if (ref.host !== "github.com") return null;
    const query = `query($owner: String!, $repo: String!, $number: Int!) { repository(owner: $owner, name: $repo) { pullRequest(number: $number) { reviewDecision } } }`;
    try {
      const { stdout } = await runtime.execFile("gh", ["api", "graphql", "-f", `query=${query}`, "-F", `owner=${ref.owner}`, "-F", `repo=${ref.repo}`, "-F", `number=${ref.number}`], { maxBuffer: 50 * 1024 * 1024 });
      return (JSON.parse(stdout) as ReviewDecisionGraphql).data?.repository?.pullRequest?.reviewDecision ?? null;
    } catch (error) {
      logger.warn("github", "fetch review decision failed", { ref, error: error instanceof Error ? error.message : String(error) });
      return null;
    }
  }

  async function fetchRootGitattributes(ref: PullRequestRef, commitish: string): Promise<GitattributesRule[] | null> {
    const endpoint = `/repos/${ref.owner}/${ref.repo}/contents/.gitattributes?ref=${encodeURIComponent(commitish)}`;
    try {
      const { stdout } = await runtime.execFile("gh", ["api", endpoint, "-H", "Accept: application/vnd.github.raw"], { maxBuffer: 1024 * 1024 });
      const rules = parseGitattributes(stdout);
      logger.info("github", "fetched gitattributes", { ref, at: commitish, rules: rules.length });
      return rules;
    } catch (error) {
      logger.info("github", "gitattributes unavailable", { ref, at: commitish, error: error instanceof Error ? error.message : String(error) });
      return null;
    }
  }

  /** Resolved state per comment id, every page of threads (a PR can have more than 100). Best effort: a failed page keeps the states read so far. */
  async function fetchReviewThreadStates(ref: PullRequestRef): Promise<Map<number, { thread_id: string; thread_resolved: boolean }>> {
    if (ref.host !== "github.com") return new Map();
    type Connection = NonNullable<NonNullable<NonNullable<ReviewThreadGraphql["data"]>["repository"]>["pullRequest"]>["reviewThreads"];
    const query = `query($owner: String!, $repo: String!, $number: Int!, $after: String) { repository(owner: $owner, name: $repo) { pullRequest(number: $number) { reviewThreads(first: 100, after: $after) { nodes { id isResolved comments(first: 100) { nodes { databaseId } } } pageInfo { hasNextPage endCursor } } } } }`;
    const startedAt = performance.now();
    logger.info("github", "fetch review thread states start", { ref });
    const states = new Map<number, { thread_id: string; thread_resolved: boolean }>();
    let threads = 0;
    let after: string | null = null;
    // Bounded: 20 pages is 2000 threads.
    for (let page = 0; page < 20; page += 1) {
      let connection: Connection;
      try {
        const data: { repository?: { pullRequest?: { reviewThreads?: Connection } } } = await ghGraphql(query, { owner: ref.owner, repo: ref.repo, number: ref.number, ...(after == null ? {} : { after }) }, "fetch review thread states");
        connection = data.repository?.pullRequest?.reviewThreads;
      } catch (error) {
        logger.warn("github", "fetch review thread states failed", { ref, page, error: error instanceof Error ? error.message : String(error) });
        break;
      }
      for (const thread of connection?.nodes ?? []) {
        threads += 1;
        for (const comment of thread.comments?.nodes ?? []) {
          if (comment.databaseId != null) states.set(comment.databaseId, { thread_id: thread.id, thread_resolved: thread.isResolved });
        }
      }
      if (connection?.pageInfo?.hasNextPage !== true || typeof connection.pageInfo.endCursor !== "string") break;
      after = connection.pageInfo.endCursor;
    }
    logger.info("github", "fetch review thread states complete", { ref, ms: Math.round(performance.now() - startedAt), threads, comments: states.size });
    return states;
  }

  /** Review comments with their thread's state; a reply missing from the state query (past a thread's first 100) takes its thread's. */
  async function fetchReviewComments(ref: PullRequestRef): Promise<PullReviewComment[]> {
    const [rawComments, threadStates] = await Promise.all([ghApiList<PullReviewComment>(`${apiBase(ref)}/comments`), fetchReviewThreadStates(ref)]);
    return groupReplyThreads(rawComments).flatMap((thread) => {
      const state = thread.map((comment) => threadStates.get(comment.id)).find((candidate) => candidate != null);
      return thread.map((comment) => ({ ...comment, ...(threadStates.get(comment.id) ?? state) }));
    });
  }

  /** Just the PR's discussion (no files, patches, or PR metadata), always fresh: what an agent reads to answer about a thread. */
  async function fetchDiscussion(ref: PullRequestRef): Promise<PullRequestDiscussion> {
    const [comments, issueComments, reviewSummaries] = await Promise.all([
      fetchReviewComments(ref),
      ghApiList<PullIssueComment>(`/repos/${ref.owner}/${ref.repo}/issues/${ref.number}/comments`),
      ghApiList<PullRequestReviewSummary>(`${apiBase(ref)}/reviews`),
    ]);
    // A pending review is the viewer's private draft, not discussion.
    return { comments, issueComments, reviewSummaries: reviewSummaries.filter((review) => review.state !== "PENDING" && review.body.trim().length > 0) };
  }

  async function fetchPullRequestReviewData(ref: PullRequestRef): Promise<PullRequestReviewData> {
    logger.info("github", "fetch PR review data", { ref });
    // The base repo's refs/pull/N/head names the head commit (forks included), so the lookup need
    // not wait for the PR call to learn the head SHA.
    const [rawPr, rawFiles, comments, issueComments, rawReviewSummaries, reviewDecision, gitattributes, viewer] = await Promise.all([
      ghApi<PullRequest>(apiBase(ref)),
      ghApiList<PullFile>(`${apiBase(ref)}/files`),
      fetchReviewComments(ref),
      ghApiList<PullIssueComment>(`/repos/${ref.owner}/${ref.repo}/issues/${ref.number}/comments`),
      ghApiList<PullRequestReviewSummary>(`${apiBase(ref)}/reviews`),
      fetchReviewDecision(ref),
      fetchRootGitattributes(ref, `refs/pull/${ref.number}/head`),
      fetchViewerLogin(),
    ]);
    const files = markGeneratedPullFiles(rawFiles, gitattributes);
    const reviewSummaries = rawReviewSummaries.filter((review) => review.body.trim().length > 0);
    const pr = toStoredPullRequest(ref, rawPr, files, comments, issueComments, reviewSummaries, reviewDecision, runtime.now(), latestViewerReview(rawReviewSummaries, viewer));
    logger.info("github", "fetched PR review data", { key: pr.key, title: pr.title, files: files.length, reviewComments: comments.length, issueComments: issueComments.length, reviewSummaries: reviewSummaries.length });
    // Viewed flags are local mutable state resolved at request time in pr-api; this cached fetch only supplies fingerprints.
    const fileReviews = files.map((file) => ({ prKey: pr.key, path: file.filename, fingerprint: fileFingerprint(file), viewed: false, updatedAt: runtime.now() }));
    return { pr, raw: rawPr, files, comments, issueComments, reviewSummaries, fileReviews };
  }

  /** Diff two arbitrary commits of the PR repo, e.g. the previously reviewed head vs the current head. */
  async function compareCommits(ref: PullRequestRef, baseSha: string, headSha: string): Promise<{ files: PullFile[]; totalCommits: number }> {
    const data = await ghApi<{ total_commits?: number; files?: PullFile[] }>(`/repos/${ref.owner}/${ref.repo}/compare/${baseSha}...${headSha}`);
    const gitattributes = await fetchRootGitattributes(ref, headSha);
    const files = markGeneratedPullFiles(data.files ?? [], gitattributes);
    logger.info("github", "compared commits", { ref, baseSha: baseSha.slice(0, 12), headSha: headSha.slice(0, 12), files: files.length, commits: data.total_commits ?? 0 });
    return { files, totalCommits: data.total_commits ?? 0 };
  }

  async function fetchCommitChecks(ref: PullRequestRef, sha: string): Promise<CommitChecks> {
    type CheckRun = { name?: string; status?: string; conclusion?: string | null; html_url?: string | null };
    const runs: CheckRun[] = [];
    let total = 0;
    for (let page = 1; page <= 5; page += 1) {
      const data = await ghApi<{ total_count?: number; check_runs?: CheckRun[] }>(`/repos/${ref.owner}/${ref.repo}/commits/${sha}/check-runs?per_page=100&page=${page}`);
      total = data.total_count ?? 0;
      runs.push(...(data.check_runs ?? []));
      if (runs.length >= total || (data.check_runs?.length ?? 0) === 0) break;
    }
    const checks: CommitChecks = { total, success: 0, failure: 0, pending: 0, neutral: 0, failures: [] };
    for (const run of runs) {
      if (run.status !== "completed") checks.pending += 1;
      else if (run.conclusion === "success") checks.success += 1;
      else if (run.conclusion === "neutral" || run.conclusion === "skipped" || run.conclusion === "stale") checks.neutral += 1;
      else {
        checks.failure += 1;
        if (checks.failures.length < 30) checks.failures.push({ name: run.name ?? "unknown check", url: run.html_url ?? null });
      }
    }
    logger.info("github", "fetched commit checks", { ref, sha: sha.slice(0, 12), total: checks.total, failure: checks.failure, pending: checks.pending });
    return checks;
  }

  async function fetchFileText(ref: PullRequestRef, path: string, sha: string): Promise<string> {
    const endpoint = `/repos/${ref.owner}/${ref.repo}/contents/${encodeURIComponent(path).replace(/%2F/g, "/")}?ref=${sha}`;
    const startedAt = performance.now();
    logger.info("github", "fetch file text start", { path, sha: sha.slice(0, 12) });
    const { stdout } = await runtime.execFile("gh", ["api", endpoint, "-H", "Accept: application/vnd.github.raw"], { maxBuffer: 50 * 1024 * 1024 });
    logger.info("github", "fetch file text complete", { path, ms: Math.round(performance.now() - startedAt), bytes: stdout.length });
    return stdout.replace(/\r\n/g, "\n");
  }

  async function fetchPendingPullRequestReview(ref: PullRequestRef): Promise<GitHubPendingReviewLookup> {
    const query = `query($owner: String!, $repo: String!, $number: Int!) { repository(owner: $owner, name: $repo) { pullRequest(number: $number) { id reviews(first: 10, states: [PENDING]) { nodes { id body state updatedAt viewerDidAuthor comments(first: 100) { nodes { id path line startLine subjectType body url } pageInfo { hasNextPage endCursor } } } } } } }`;
    const data = await ghGraphql<{ repository?: { pullRequest?: { id?: string; reviews?: { nodes?: PendingReviewGraphql[] } } } }>(query, { owner: ref.owner, repo: ref.repo, number: ref.number }, "fetch pending review");
    const pullRequest = data.repository?.pullRequest;
    if (typeof pullRequest?.id !== "string") throw new Error("GitHub pull request was not found");
    const review = pullRequest.reviews?.nodes?.find((candidate) => candidate.state === "PENDING" && candidate.viewerDidAuthor === true);
    if (review == null) return { pullRequestId: pullRequest.id, review: null };
    if (typeof review.id !== "string") throw new Error("GitHub returned an invalid pending review");
    const comments = [...(review.comments?.nodes ?? [])];
    let pageInfo = review.comments?.pageInfo;
    while (pageInfo?.hasNextPage === true && typeof pageInfo.endCursor === "string") {
      const commentsQuery = `query($reviewId: ID!, $after: String!) { node(id: $reviewId) { ... on PullRequestReview { comments(first: 100, after: $after) { nodes { id path line startLine subjectType body url } pageInfo { hasNextPage endCursor } } } } }`;
      const next = await ghGraphql<{ node?: { comments?: { nodes?: PendingReviewCommentGraphql[]; pageInfo?: { hasNextPage?: boolean; endCursor?: string | null } } } }>(commentsQuery, { reviewId: review.id, after: pageInfo.endCursor }, "fetch pending review comments");
      comments.push(...(next.node?.comments?.nodes ?? []));
      pageInfo = next.node?.comments?.pageInfo;
    }
    return { pullRequestId: pullRequest.id, review: pendingReview(review, comments) };
  }

  async function createPendingPullRequestReview(_ref: PullRequestRef, pullRequestId: string): Promise<string> {
    const mutation = `mutation($pullRequestId: ID!) { addPullRequestReview(input: { pullRequestId: $pullRequestId }) { pullRequestReview { id } } }`;
    const data = await ghGraphql<{ addPullRequestReview?: { pullRequestReview?: { id?: string } } }>(mutation, { pullRequestId }, "create pending review");
    const reviewId = data.addPullRequestReview?.pullRequestReview?.id;
    if (typeof reviewId !== "string") throw new Error("GitHub did not return the new pending review");
    return reviewId;
  }

  async function addPendingPullRequestReviewThread(_ref: PullRequestRef, reviewId: string, comment: GitHubDraftCommentInput): Promise<void> {
    const mutation = `mutation($reviewId: ID!, $path: String!, $body: String!, $line: Int, $side: DiffSide, $startLine: Int, $startSide: DiffSide, $subjectType: PullRequestReviewThreadSubjectType!) { addPullRequestReviewThread(input: { pullRequestReviewId: $reviewId, path: $path, body: $body, line: $line, side: $side, startLine: $startLine, startSide: $startSide, subjectType: $subjectType }) { thread { id } } }`;
    const variables: Record<string, string | number> = { reviewId, path: comment.path, body: comment.body, subjectType: comment.line == null ? "FILE" : "LINE" };
    if (comment.line != null) {
      variables.line = comment.line;
      variables.side = comment.side;
    }
    if (comment.startLine != null && comment.startLine !== comment.line) {
      variables.startLine = comment.startLine;
      variables.startSide = comment.side;
    }
    await ghGraphql(mutation, variables, "add pending review thread");
  }

  async function ghApiWrite(ref: PullRequestRef, method: "POST" | "PATCH", path: string, payload: unknown, scope: string): Promise<unknown> {
    const dir = await runtime.mkdtemp(join(tmpdir(), "pi-review-"));
    const inputPath = join(dir, "payload.json");
    await runtime.writeFile(inputPath, JSON.stringify(payload));
    const startedAt = performance.now();
    let failed = false;
    logger.info("github", `${scope} start`, { ref });
    try {
      const { stdout, stderr } = await runtime.execFile("gh", ["api", path, "--method", method, "--input", inputPath], { maxBuffer: 50 * 1024 * 1024 });
      logger.info("github", `${scope} complete`, { ref, ms: Math.round(performance.now() - startedAt), bytes: stdout.length, stderr: stderr.trim() || undefined });
      return JSON.parse(stdout) as unknown;
    } catch (error) {
      failed = true;
      logger.error("github", `${scope} failed`, { ref, inputPath, error: error instanceof Error ? error.message : String(error) });
      throw error;
    } finally {
      if (!failed) await runtime.rm(dir);
    }
  }

  async function ghApiPost(ref: PullRequestRef, path: string, payload: unknown, scope: string): Promise<unknown> {
    return ghApiWrite(ref, "POST", path, payload, scope);
  }

  async function ghApiPatch(ref: PullRequestRef, path: string, payload: unknown, scope: string): Promise<unknown> {
    return ghApiWrite(ref, "PATCH", path, payload, scope);
  }

  async function submitPullRequestReview(ref: PullRequestRef, payload: unknown): Promise<unknown> {
    return ghApiPost(ref, apiBase(ref) + "/reviews", payload, "submit review");
  }

  async function replyToReviewComment(ref: PullRequestRef, commentId: number, body: string): Promise<unknown> {
    return ghApiPost(ref, `${apiBase(ref)}/comments/${commentId}/replies`, { body }, "reply review comment");
  }

  async function addIssueComment(ref: PullRequestRef, body: string): Promise<unknown> {
    return ghApiPost(ref, `/repos/${ref.owner}/${ref.repo}/issues/${ref.number}/comments`, { body }, "add issue comment");
  }

  async function editReviewComment(ref: PullRequestRef, commentId: number, body: string): Promise<unknown> {
    return ghApiPatch(ref, `/repos/${ref.owner}/${ref.repo}/pulls/comments/${commentId}`, { body }, "edit review comment");
  }

  async function editIssueComment(ref: PullRequestRef, commentId: number, body: string): Promise<unknown> {
    return ghApiPatch(ref, `/repos/${ref.owner}/${ref.repo}/issues/comments/${commentId}`, { body }, "edit issue comment");
  }

  async function editReviewSummary(ref: PullRequestRef, reviewId: number, body: string): Promise<unknown> {
    return ghApiPatch(ref, `${apiBase(ref)}/reviews/${reviewId}`, { body }, "edit review summary");
  }

  /** Validate PR ownership before applying an explicit, retry-safe thread resolution. */
  async function setReviewThreadResolved(ref: PullRequestRef, threadId: string, resolved: boolean): Promise<{ id: string; isResolved: boolean }> {
    if (ref.host !== "github.com") throw new Error("Review thread resolution currently supports github.com only");
    const query = `query($id: ID!) { node(id: $id) { ... on PullRequestReviewThread { pullRequest { number repository { nameWithOwner } } } } }`;
    const data = await ghGraphql<{ node?: { pullRequest?: { number: number; repository: { nameWithOwner: string } } } }>(query, { id: threadId }, "validate review thread");
    const pull = data.node?.pullRequest;
    if (pull?.number !== ref.number || pull.repository.nameWithOwner.toLowerCase() !== `${ref.owner}/${ref.repo}`.toLowerCase()) throw new Error("Review thread does not belong to this pull request");
    const operation = resolved ? "resolveReviewThread" : "unresolveReviewThread";
    const mutation = `mutation($threadId: ID!) { ${operation}(input: {threadId: $threadId}) { thread { id isResolved } } }`;
    const result = await ghGraphql<Record<string, { thread?: { id: string; isResolved: boolean } }>>(mutation, { threadId }, "set review thread resolution");
    const thread = result[operation]?.thread;
    if (thread?.id !== threadId || thread.isResolved !== resolved) throw new Error("GitHub did not confirm the requested thread state");
    return thread;
  }

  async function fetchNotifications(): Promise<GitHubNotification[]> {
    const pages = await ghApiArgs<unknown>(["--paginate", "--slurp", "notifications?per_page=100"]);
    const raw = (Array.isArray(pages) ? pages : []).flatMap((page) => (Array.isArray(page) ? page : [page])) as NotificationRest[];
    return raw.map(toNotification).filter((notification): notification is GitHubNotification => notification != null);
  }

  /** Every page of a REST list (GitHub returns 30 items per page by default, silently). */
  async function ghApiList<T>(path: string): Promise<T[]> {
    const pages = await ghApiArgs<T[][] | null>(["--paginate", "--slurp", `${path}${path.includes("?") ? "&" : "?"}per_page=100`]);
    return (pages ?? []).flat();
  }

  async function ghApiArgs<T>(args: string[]): Promise<T> {
    const startedAt = performance.now();
    logger.info("github", "gh api start", { path: args.join(" ") });
    try {
      const { stdout, stderr } = await runtime.execFile("gh", ["api", ...args], { maxBuffer: 50 * 1024 * 1024 });
      logger.info("github", "gh api complete", { path: args.join(" "), ms: Math.round(performance.now() - startedAt), bytes: stdout.length, stderr: stderr.trim() || undefined });
      return (stdout.trim().length === 0 ? null : JSON.parse(stdout)) as T;
    } catch (error) {
      logger.error("github", "gh api failed", { path: args.join(" "), ms: Math.round(performance.now() - startedAt), error: error instanceof Error ? error.message : String(error) });
      throw error;
    }
  }

  async function fetchSubjectSnapshots(refs: InboxSubjectRef[]): Promise<InboxSubjectSnapshot[]> {
    const batches: InboxSubjectRef[][] = [];
    for (let index = 0; index < refs.length; index += SNAPSHOT_BATCH) batches.push(refs.slice(index, index + SNAPSHOT_BATCH));
    const results = await Promise.all(batches.map(async (batch, batchIndex) => {
      const aliases = batch.map((ref, index) => {
        const [owner, repo] = ref.repo.split("/");
        const field = ref.kind === "pr" ? `pullRequest(number: ${ref.number}) { ${SNAPSHOT_FIELDS} }` : `issue(number: ${ref.number}) { ${ISSUE_FIELDS} }`;
        return `s${index}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(repo)}) { ${field} }`;
      });
      const data = await ghGraphql<Record<string, { pullRequest?: SnapshotGraphql | null; issue?: SnapshotGraphql | null } | null>>(`query { ${aliases.join(" ")} }`, {}, `inbox snapshots ${batchIndex + 1}/${batches.length}`, { allowPartial: true });
      return batch.flatMap((ref, index) => {
        const node = data[`s${index}`]?.pullRequest ?? data[`s${index}`]?.issue;
        return node == null ? [] : [toSnapshot(ref, node)];
      });
    }));
    return results.flat();
  }

  async function fetchViewerPullRequests(login: string, scope: ViewerPullRequestScope): Promise<ViewerPullRequest[]> {
    const query = `query($q: String!, $after: String) { search(query: $q, type: ISSUE, first: 25, after: $after) { pageInfo { hasNextPage endCursor } nodes { ... on PullRequest { number url state merged closedAt mergedAt isDraft reviewDecision updatedAt author { login } title mergeable headRefOid labels(first: 30) { nodes { name } } repository { nameWithOwner } reviewRequests(first: 10) { nodes { requestedReviewer { ... on User { login } ... on Team { name } } } } commits(last: 1) { nodes { commit { statusCheckRollup { state contexts(first: 60) { nodes { ... on CheckRun { name conclusion status } ... on StatusContext { context state } } } } } } } } } } }`;
    const since = new Date(Date.parse(runtime.now()) - RECENTLY_CLOSED_DAYS * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const filter = scope === "open" ? "is:open" : `is:closed closed:>=${since}`;
    const prs: ViewerPullRequest[] = [];
    let after: string | null = null;
    for (let page = 0; page < 2; page += 1) {
      const variables: Record<string, string> = { q: `is:pr archived:false author:${login} ${filter} sort:updated-desc` };
      if (after != null) variables.after = after;
      const data: ViewerPullsGraphql = await ghGraphql<ViewerPullsGraphql>(query, variables, `viewer ${scope} PRs page ${page + 1}`, { allowPartial: true, retryOnServerError: true });
      for (const node of data.search?.nodes ?? []) {
        const pr = toViewerPullRequest(node);
        if (pr != null) prs.push(pr);
      }
      if (data.search?.pageInfo?.hasNextPage !== true || data.search.pageInfo.endCursor == null) break;
      after = data.search.pageInfo.endCursor;
    }
    prs.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return prs;
  }

  async function fetchLatestActivity(urls: string[], login: string | null): Promise<Map<string, InboxLatestActivity>> {
    const unique = [...new Set(urls)];
    const entries = await mapWithConcurrency(unique, LATEST_ACTIVITY_CONCURRENCY, async (url) => {
      try {
        const raw = await ghApi<LatestCommentRest>(url);
        return [url, toLatestActivity(raw, url, login)] as const;
      } catch {
        return null;
      }
    });
    return new Map(entries.filter((entry): entry is readonly [string, InboxLatestActivity] => entry != null));
  }

  async function markNotificationDone(threadId: string): Promise<void> {
    await ghApiArgs<unknown>(["--method", "DELETE", `/notifications/threads/${encodeURIComponent(threadId)}`]);
  }

  async function unsubscribeNotification(threadId: string): Promise<void> {
    await ghApiArgs<unknown>(["--method", "DELETE", `/notifications/threads/${encodeURIComponent(threadId)}/subscription`]);
  }

  type SearchPage<N> = { issueCount?: number; pageInfo?: { hasNextPage?: boolean; endCursor?: string | null }; nodes?: N[] };

  /**
   * One search page. A GitHub-side timeout arrives as an HTTP 502 or as a "partial" GraphQL
   * response whose `search` is null; neither may pass as an empty queue, so retry once with a
   * smaller page and otherwise throw so callers keep their previous results.
   */
  async function searchWorkflowPage<N>(graphql: string, query: string, after: string | null, scope: string): Promise<SearchPage<N>> {
    let lastError: unknown = null;
    for (const first of [WORKFLOW_PAGE_SIZE, WORKFLOW_RETRY_PAGE_SIZE]) {
      if (lastError != null) await runtime.sleep(1500);
      try {
        const variables: Record<string, string | number> = { q: query, first };
        if (after != null) variables.after = after;
        const data = await ghGraphql<{ search?: SearchPage<N> | null }>(graphql, variables, scope, { allowPartial: true, retryOnServerError: true });
        if (data.search != null) return data.search;
        lastError = new Error("GitHub returned no search results (the query timed out on GitHub's side)");
      } catch (error) {
        if (!isRetryableSearchError(error)) throw error;
        lastError = error;
      }
    }
    throw lastError;
  }

  async function searchWorkflow<N, T>(nodeSelection: string, query: string, scope: string, convert: (node: N) => T | null): Promise<PytorchSearchResult<T>> {
    const graphql = `query($q: String!, $first: Int!, $after: String) { search(query: $q, type: ISSUE, first: $first, after: $after) { issueCount pageInfo { hasNextPage endCursor } nodes { ${nodeSelection} } } }`;
    const items: T[] = [];
    let total = 0;
    let after: string | null = null;
    while (items.length < WORKFLOW_SEARCH_LIMIT) {
      const page: SearchPage<N> = await searchWorkflowPage<N>(graphql, query, after, scope);
      total = page.issueCount ?? total;
      items.push(...(page.nodes ?? []).map(convert).filter((item): item is T => item != null));
      if (page.pageInfo?.hasNextPage !== true || page.pageInfo.endCursor == null) break;
      after = page.pageInfo.endCursor;
    }
    return { total: Math.max(total, items.length), items: items.slice(0, WORKFLOW_SEARCH_LIMIT) };
  }

  async function searchWorkflowPullRequests(query: string): Promise<PytorchSearchResult<PytorchPullSnapshot>> {
    if (!/\bis:pr\b/.test(query)) throw new Error("Workflow PR searches must include is:pr");
    return searchWorkflow<WorkflowPullGraphql, PytorchPullSnapshot>(`... on PullRequest { ${WORKFLOW_PULL_FIELDS} }`, query, "workflow PR search", toWorkflowPull);
  }

  async function searchWorkflowIssues(query: string): Promise<PytorchSearchResult<PytorchIssueSnapshot>> {
    if (!/\bis:issue\b/.test(query)) throw new Error("Workflow issue searches must include is:issue");
    return searchWorkflow<WorkflowIssueGraphql, PytorchIssueSnapshot>(`... on Issue { ${WORKFLOW_ISSUE_FIELDS} }`, query, "workflow issue search", toWorkflowIssue);
  }

  async function fetchWorkflowPullRequest(ref: PullRequestRef): Promise<PytorchPullSnapshot> {
    const query = `query($owner: String!, $repo: String!, $number: Int!) { repository(owner: $owner, name: $repo) { pullRequest(number: $number) { ${WORKFLOW_PULL_FIELDS} } } }`;
    const data = await ghGraphql<{ repository?: { pullRequest?: WorkflowPullGraphql | null } }>(query, { owner: ref.owner, repo: ref.repo, number: ref.number }, "workflow PR status");
    const pr = data.repository?.pullRequest == null ? null : toWorkflowPull(data.repository.pullRequest);
    if (pr == null) throw new Error(`GitHub pull request ${ref.owner}/${ref.repo}#${ref.number} was not found`);
    return pr;
  }

  /** `module: *` and `oncall: *` labels; the GraphQL label query is a substring match, so filter by prefix afterwards. */
  async function listModuleLabels(repo: string): Promise<string[]> {
    const [owner, name] = repo.split("/");
    const labels = new Set<string>();
    const query = `query($owner: String!, $name: String!, $q: String!, $after: String) { repository(owner: $owner, name: $name) { labels(first: 100, query: $q, after: $after) { nodes { name } pageInfo { hasNextPage endCursor } } } }`;
    type LabelPage = { repository?: { labels?: { nodes?: Array<{ name?: string }>; pageInfo?: { hasNextPage?: boolean; endCursor?: string | null } } } };
    for (const prefix of ["module:", "oncall:"]) {
      let after: string | null = null;
      for (let page = 0; page < 6; page += 1) {
        const variables: Record<string, string> = { owner, name, q: prefix };
        if (after != null) variables.after = after;
        const data: LabelPage = await ghGraphql<LabelPage>(query, variables, "list module labels");
        for (const label of data.repository?.labels?.nodes ?? []) if (label.name?.startsWith(prefix) === true) labels.add(label.name);
        if (data.repository?.labels?.pageInfo?.hasNextPage !== true || data.repository.labels.pageInfo.endCursor == null) break;
        after = data.repository.labels.pageInfo.endCursor;
      }
    }
    return [...labels].sort((a, b) => a.localeCompare(b));
  }

  function issuePath(ref: PullRequestRef): string {
    return `/repos/${ref.owner}/${ref.repo}/issues/${ref.number}`;
  }

  async function addReaction(ref: PullRequestRef, content: "+1"): Promise<void> {
    await ghApiPost(ref, `${issuePath(ref)}/reactions`, { content }, "add reaction");
  }

  async function addLabels(ref: PullRequestRef, labels: string[]): Promise<void> {
    await ghApiPost(ref, `${issuePath(ref)}/labels`, { labels }, "add labels");
  }

  async function closeIssue(ref: PullRequestRef): Promise<void> {
    await ghApiPatch(ref, issuePath(ref), { state: "closed" }, "close issue");
  }

  /** One GraphQL read plus one permission read; never writes. Bodies are trimmed so prompts stay bounded. */
  async function fetchPreReviewEvidence(ref: PullRequestRef): Promise<PytorchPreReviewEvidence> {
    type CommentNode = { author?: { login?: string } | null; createdAt?: string; submittedAt?: string; body?: string; state?: string };
    type IssueNode = { number?: number; title?: string; state?: string; body?: string; labels?: { nodes?: Array<{ name?: string }> }; comments?: { nodes?: CommentNode[] } };
    type EvidencePr = { title?: string; url?: string; body?: string; createdAt?: string; updatedAt?: string; additions?: number; deletions?: number; changedFiles?: number; author?: { login?: string } | null; labels?: { nodes?: Array<{ name?: string }> }; reviews?: { nodes?: CommentNode[] }; comments?: { nodes?: CommentNode[] }; closingIssuesReferences?: { nodes?: IssueNode[] } };
    const query = `query($owner: String!, $repo: String!, $number: Int!) { repository(owner: $owner, name: $repo) { pullRequest(number: $number) { title url body createdAt updatedAt additions deletions changedFiles author { login } labels(first: 40) { nodes { name } } reviews(last: 15) { nodes { author { login } state submittedAt body } } comments(last: 20) { nodes { author { login } createdAt body } } closingIssuesReferences(first: 3) { nodes { number title state body labels(first: 20) { nodes { name } } comments(last: 6) { nodes { author { login } createdAt body } } } } } } }`;
    const data = await ghGraphql<{ repository?: { pullRequest?: EvidencePr | null } }>(query, { owner: ref.owner, repo: ref.repo, number: ref.number }, "pre-review evidence", { allowPartial: true, retryOnServerError: true });
    const pr = data.repository?.pullRequest;
    if (pr == null) throw new Error(`GitHub pull request ${ref.owner}/${ref.repo}#${ref.number} was not found`);
    const trim = (text: string | undefined, max: number) => {
      const clean = (text ?? "").replace(/<!--[\s\S]*?-->/g, "").trim();
      return clean.length > max ? `${clean.slice(0, max - 1)}\u2026` : clean;
    };
    const comment = (node: CommentNode, max: number): PytorchEvidenceComment => ({ author: node.author?.login ?? null, at: node.submittedAt ?? node.createdAt ?? "", body: trim(node.body, max), ...(node.state == null ? {} : { state: node.state }) });
    const author = pr.author?.login ?? null;
    // Diff text comes from the files API; no checkout is involved in pre-review. One page (100 files)
    // on purpose: this is bounded prompt evidence for a triage verdict, not the review diff.
    const files = await ghApi<PullFile[]>(`${apiBase(ref)}/files?per_page=100`);
    let authorPermission: string | null = null;
    if (author != null) {
      authorPermission = await ghApi<{ permission?: string }>(`/repos/${ref.owner}/${ref.repo}/collaborators/${encodeURIComponent(author)}/permission`).then((result) => result.permission ?? null).catch(() => null);
    }
    return {
      number: ref.number,
      title: pr.title ?? "(untitled)",
      url: pr.url ?? "",
      author,
      authorPermission,
      body: trim(pr.body, 6000),
      labels: labelNames(pr),
      createdAt: pr.createdAt ?? "",
      updatedAt: pr.updatedAt ?? "",
      additions: pr.additions ?? 0,
      deletions: pr.deletions ?? 0,
      changedFiles: pr.changedFiles ?? 0,
      files: files.map((file) => ({ path: file.filename, additions: file.additions, deletions: file.deletions, ...(file.patch == null ? {} : { patch: file.patch }) })),
      reviews: (pr.reviews?.nodes ?? []).map((node) => comment(node, 700)),
      comments: (pr.comments?.nodes ?? []).map((node) => comment(node, 700)),
      linkedIssues: (pr.closingIssuesReferences?.nodes ?? []).flatMap((issue) => typeof issue.number === "number" ? [{ number: issue.number, title: issue.title ?? "", state: issue.state ?? "", labels: labelNames(issue), body: trim(issue.body, 2500), comments: (issue.comments?.nodes ?? []).map((node) => comment(node, 600)) }] : []),
    };
  }

  /** The viewer's submitted PR reviews from any client; GitHub caps the window at one year. */
  async function fetchViewerReviewContributions(fromIso: string, toIso: string): Promise<GithubReview[]> {
    type Page = { viewer?: { contributionsCollection?: { pullRequestReviewContributions?: { pageInfo?: { hasNextPage?: boolean; endCursor?: string | null }; nodes?: Array<{ occurredAt?: string; pullRequestReview?: { id?: string; state?: string } | null; pullRequest?: { number?: number; title?: string; url?: string; repository?: { nameWithOwner?: string } } | null }> } } } };
    const query = `query($from: DateTime!, $to: DateTime!, $after: String) { viewer { contributionsCollection(from: $from, to: $to) { pullRequestReviewContributions(first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { occurredAt pullRequestReview { id state } pullRequest { number title url repository { nameWithOwner } } } } } } }`;
    const reviews: GithubReview[] = [];
    let after: string | null = null;
    for (let page = 0; page < 30; page += 1) {
      const variables: Record<string, string> = { from: fromIso, to: toIso };
      if (after != null) variables.after = after;
      const data: Page = await ghGraphql<Page>(query, variables, `viewer review contributions page ${page + 1}`, { allowPartial: true, retryOnServerError: true });
      const connection = data.viewer?.contributionsCollection?.pullRequestReviewContributions;
      for (const node of connection?.nodes ?? []) {
        const state = node.pullRequestReview?.state;
        const repo = node.pullRequest?.repository?.nameWithOwner;
        if (typeof node.pullRequestReview?.id !== "string" || typeof repo !== "string" || typeof node.pullRequest?.number !== "number" || typeof node.occurredAt !== "string") continue;
        if (state !== "APPROVED" && state !== "CHANGES_REQUESTED" && state !== "COMMENTED" && state !== "DISMISSED") continue;
        reviews.push({ id: node.pullRequestReview.id, prKey: `github.com/${repo}#${node.pullRequest.number}`, title: node.pullRequest.title ?? "(untitled)", url: node.pullRequest.url ?? `https://github.com/${repo}/pull/${node.pullRequest.number}`, state, at: node.occurredAt });
      }
      if (connection?.pageInfo?.hasNextPage !== true || connection.pageInfo.endCursor == null) break;
      after = connection.pageInfo.endCursor;
    }
    return reviews;
  }

  /** State plus the merge bot's `Merged` label, keyed by prKey; batched like inbox snapshots. */
  async function fetchPullRequestStates(refs: PullRequestRef[]): Promise<Map<string, PrunePrState>> {
    const states = new Map<string, PrunePrState>();
    for (let index = 0; index < refs.length; index += SNAPSHOT_BATCH) {
      const batch = refs.slice(index, index + SNAPSHOT_BATCH);
      const aliases = batch.map((ref, position) => `s${position}: repository(owner: ${JSON.stringify(ref.owner)}, name: ${JSON.stringify(ref.repo)}) { pullRequest(number: ${ref.number}) { state merged labels(first: 30) { nodes { name } } } }`);
      const data = await ghGraphql<Record<string, { pullRequest?: { state?: string; merged?: boolean; labels?: { nodes?: Array<{ name?: string }> } } | null } | null>>(`query { ${aliases.join(" ")} }`, {}, "PR states for prune", { allowPartial: true, retryOnServerError: true });
      batch.forEach((ref, position) => {
        const pr = data[`s${position}`]?.pullRequest;
        if (pr == null) return;
        const state = pr.merged === true || pr.state === "MERGED" ? "MERGED" : pr.state === "CLOSED" ? "CLOSED" : "OPEN";
        states.set(prKey(ref), { state, landedLabel: (pr.labels?.nodes ?? []).some((label) => label.name?.trim().toLowerCase() === "merged") });
      });
    }
    return states;
  }

  /** True when GitHub still serves this exact commit for the repo (including force-pushed PR revisions). */
  async function commitExists(repo: string, sha: string): Promise<boolean> {
    if (!/^[0-9a-f]{40}$/.test(sha)) return false;
    try {
      const { stdout } = await runtime.execFile("gh", ["api", `repos/${repo}/commits/${sha}`, "--jq", ".sha"], { maxBuffer: 1024 * 1024 });
      return stdout.trim() === sha;
    } catch {
      return false;
    }
  }

  /** One query for every PR in a stack, including the viewer's latest submitted review per PR. */
  async function fetchStackMembers(repo: string, numbers: number[]): Promise<StackMemberState[]> {
    type Node = { number?: number; title?: string; url?: string; state?: string; merged?: boolean; isDraft?: boolean; reviewDecision?: StackMemberState["reviewDecision"]; headRefOid?: string; additions?: number; deletions?: number; labels?: { nodes?: Array<{ name?: string }> }; reviews?: { nodes?: Array<{ author?: { login?: string } | null; state?: string; submittedAt?: string | null; commit?: { oid?: string } | null }> } };
    const [owner, name] = repo.split("/");
    const [login, data] = await Promise.all([
      fetchViewerLogin(),
      ghGraphql<{ repository?: Record<string, Node | null> | null }>(`query { repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) { ${numbers.slice(0, 60).map((number, index) => `p${index}: pullRequest(number: ${number}) { number title url state merged isDraft reviewDecision headRefOid additions deletions labels(first: 20) { nodes { name } } reviews(last: 30) { nodes { author { login } state submittedAt commit { oid } } } }`).join(" ")} } }`, {}, "stack members", { allowPartial: true, retryOnServerError: true }),
    ]);
    return Object.values(data.repository ?? {}).flatMap((node) => {
      if (node == null || typeof node.number !== "number") return [];
      const mine = (node.reviews?.nodes ?? []).filter((review) => login != null && review.author?.login === login && review.state !== "PENDING" && review.submittedAt != null).sort((a, b) => String(b.submittedAt).localeCompare(String(a.submittedAt)))[0];
      return [{
        number: node.number,
        title: node.title ?? "(untitled)",
        url: node.url ?? `https://github.com/${repo}/pull/${node.number}`,
        state: node.merged === true || node.state === "MERGED" ? "MERGED" as const : node.state === "CLOSED" ? "CLOSED" as const : "OPEN" as const,
        landedLabel: (node.labels?.nodes ?? []).some((label) => label.name?.trim().toLowerCase() === "merged"),
        isDraft: node.isDraft === true,
        reviewDecision: node.reviewDecision ?? null,
        headSha: node.headRefOid ?? "",
        additions: node.additions ?? 0,
        deletions: node.deletions ?? 0,
        viewerReview: mine == null ? null : { state: mine.state ?? "COMMENTED", commitSha: mine.commit?.oid ?? null, submittedAt: mine.submittedAt ?? "" },
      }];
    });
  }

  async function fetchPullRequestBody(ref: PullRequestRef): Promise<string | null> {
    return (await ghApi<{ body?: string | null }>(apiBase(ref))).body ?? null;
  }

  async function convertPullRequestToDraft(ref: PullRequestRef): Promise<void> {
    const { id } = await fetchWorkflowPullRequest(ref);
    await ghGraphql(`mutation($id: ID!) { convertPullRequestToDraft(input: { pullRequestId: $id }) { pullRequest { isDraft } } }`, { id }, "convert PR to draft");
  }

  return { fetchPullRequestReviewData, fetchDiscussion, compareCommits, fetchCommitChecks, fetchFileText, fetchPendingPullRequestReview, createPendingPullRequestReview, addPendingPullRequestReviewThread, submitPullRequestReview, replyToReviewComment, addIssueComment, editReviewComment, editIssueComment, editReviewSummary, setReviewThreadResolved, fetchViewerLogin, fetchNotifications, fetchSubjectSnapshots, fetchViewerPullRequests, fetchLatestActivity, markNotificationDone, unsubscribeNotification, searchWorkflowPullRequests, searchWorkflowIssues, fetchWorkflowPullRequest, listModuleLabels, addReaction, addLabels, closeIssue, convertPullRequestToDraft, fetchPreReviewEvidence, fetchViewerReviewContributions, fetchPullRequestStates, commitExists, fetchStackMembers, fetchPullRequestBody };
}

const defaultClient = createGitHubClient();

/** Shared client for feature modules that take the GitHub surface as injected deps. */
export const defaultGitHubClient: GitHubClient = defaultClient;

export async function fetchPullRequestReviewData(ref: PullRequestRef): Promise<PullRequestReviewData> {
  return defaultClient.fetchPullRequestReviewData(ref);
}

export async function compareCommits(ref: PullRequestRef, baseSha: string, headSha: string): Promise<{ files: PullFile[]; totalCommits: number }> {
  return defaultClient.compareCommits(ref, baseSha, headSha);
}

export async function fetchCommitChecks(ref: PullRequestRef, sha: string): Promise<CommitChecks> {
  return defaultClient.fetchCommitChecks(ref, sha);
}

export async function fetchFileText(ref: PullRequestRef, path: string, sha: string): Promise<string> {
  return defaultClient.fetchFileText(ref, path, sha);
}

export async function fetchPendingPullRequestReview(ref: PullRequestRef): Promise<GitHubPendingReviewLookup> {
  return defaultClient.fetchPendingPullRequestReview(ref);
}

export async function createPendingPullRequestReview(ref: PullRequestRef, pullRequestId: string): Promise<string> {
  return defaultClient.createPendingPullRequestReview(ref, pullRequestId);
}

export async function addPendingPullRequestReviewThread(ref: PullRequestRef, reviewId: string, comment: GitHubDraftCommentInput): Promise<void> {
  await defaultClient.addPendingPullRequestReviewThread(ref, reviewId, comment);
}

export async function submitPullRequestReview(ref: PullRequestRef, payload: unknown): Promise<unknown> {
  return defaultClient.submitPullRequestReview(ref, payload);
}

export async function replyToReviewComment(ref: PullRequestRef, commentId: number, body: string): Promise<unknown> {
  return defaultClient.replyToReviewComment(ref, commentId, body);
}

export async function addIssueComment(ref: PullRequestRef, body: string): Promise<unknown> {
  return defaultClient.addIssueComment(ref, body);
}

export async function editReviewComment(ref: PullRequestRef, commentId: number, body: string): Promise<unknown> {
  return defaultClient.editReviewComment(ref, commentId, body);
}

export async function editIssueComment(ref: PullRequestRef, commentId: number, body: string): Promise<unknown> {
  return defaultClient.editIssueComment(ref, commentId, body);
}

/** Apply a user-requested resolution to an existing GitHub review thread. */
export async function setReviewThreadResolved(ref: PullRequestRef, threadId: string, resolved: boolean): Promise<{ id: string; isResolved: boolean }> {
  return defaultClient.setReviewThreadResolved(ref, threadId, resolved);
}

export async function editReviewSummary(ref: PullRequestRef, reviewId: number, body: string): Promise<unknown> {
  return defaultClient.editReviewSummary(ref, reviewId, body);
}

export async function fetchViewerLogin(): Promise<string | null> {
  return defaultClient.fetchViewerLogin();
}

export async function fetchNotifications(): Promise<GitHubNotification[]> {
  return defaultClient.fetchNotifications();
}

export async function fetchSubjectSnapshots(refs: InboxSubjectRef[]): Promise<InboxSubjectSnapshot[]> {
  return defaultClient.fetchSubjectSnapshots(refs);
}

export async function fetchViewerPullRequests(login: string, scope: ViewerPullRequestScope): Promise<ViewerPullRequest[]> {
  return defaultClient.fetchViewerPullRequests(login, scope);
}

export async function fetchLatestActivity(urls: string[], login: string | null): Promise<Map<string, InboxLatestActivity>> {
  return defaultClient.fetchLatestActivity(urls, login);
}

export async function markNotificationDone(threadId: string): Promise<void> {
  await defaultClient.markNotificationDone(threadId);
}

export async function unsubscribeNotification(threadId: string): Promise<void> {
  await defaultClient.unsubscribeNotification(threadId);
}
