import type { ActivityApi } from "./activity-api.js";
import type { GithubReader, InboxAgentApi } from "./inbox-agent.js";
import type { AnalysisApi } from "./analysis-api.js";
import type { IncomingMessage, ServerResponse } from "node:http";

import { inputFromBody, isLocalOrigin, type JsonValue, MalformedJsonError, readBody, recordFromBody, sendJson } from "./http.js";
import type { AskStreamResponse } from "./ask-stream-api.js";
import type { BlameApi } from "./blame-api.js";
import type { CheckoutPruneApi } from "./checkout-prune-api.js";
import type { StackApi } from "./stack-api.js";
import type { DiscussionApi } from "./discussion-api.js";
import type { CommentApi } from "./comment-api.js";
import type { DraftReviewApi } from "./draft-review-api.js";
import type { FileApi } from "./file-api.js";
import type { GitHubDraftReviewApi } from "./github-draft-review-api.js";
import type { InboxApi } from "./inbox-api.js";
import type { PiApi } from "./pi-api.js";
import type { PiTerminalApi } from "./pi-terminal-api.js";
import type { PiTerminalDraftApi } from "./pi-terminal-draft-api.js";
import type { PrApi } from "./pr-api.js";
import type { PreReviewChat } from "./pre-review-chat.js";
import type { PytorchWorkflowApi } from "./pytorch-workflow-api.js";
import type { ReviewArchiveApi } from "./review-archive-api.js";
import type { ReviewMemoryApi } from "./review-memory-api.js";
import type { ReviewPromptApi } from "./review-prompt-api.js";
import type { ReviewSubmitRouteApi } from "./review-submit-route-api.js";
import type { SavedAnalysisApi } from "./saved-analysis-api.js";
import type { ShellApi } from "./shell-api.js";
import { CheckoutResetRequiredError } from "./worktrees.js";

export type ServerLogger = {
  error: (scope: string, message: string, data?: Record<string, unknown>) => void;
  info: (scope: string, message: string, data?: Record<string, unknown>) => void;
};

export type ServerRouteDeps = {
  activityApi: ActivityApi;
  analysisApi: AnalysisApi;
  askStreamApi: { stream: (res: AskStreamResponse, payload: Record<string, unknown>) => Promise<void> };
  blameApi: BlameApi;
  checkoutPruneApi: CheckoutPruneApi;
  stackApi: StackApi;
  discussionApi: DiscussionApi;
  commentApi: CommentApi;
  draftReviewApi: DraftReviewApi;
  fileApi: FileApi;
  githubDraftReviewApi: GitHubDraftReviewApi;
  gpuWorkspaceCreateResponse: (payload: Record<string, unknown>) => Promise<Record<string, unknown>>;
  gpuWorkspaceDeleteResponse: (payload: Record<string, unknown>) => Promise<Record<string, unknown>>;
  gpuWorkspaceExecResponse: (payload: Record<string, unknown>) => Promise<Record<string, unknown>>;
  gpuWorkspaceStatusResponse: (payload: Record<string, unknown>) => Promise<Record<string, unknown>>;
  inboxApi: InboxApi;
  inboxAgentApi: InboxAgentApi;
  githubReader: GithubReader;
  logger: ServerLogger;
  piApi: PiApi;
  piTerminalApi: PiTerminalApi;
  piTerminalDraftApi: PiTerminalDraftApi;
  prApi: PrApi;
  pytorchWorkflowApi: PytorchWorkflowApi;
  preReviewChat: PreReviewChat;
  reviewArchiveApi: ReviewArchiveApi;
  reviewMemoryApi: ReviewMemoryApi;
  reviewPromptApi: ReviewPromptApi;
  reviewSubmitRouteApi: ReviewSubmitRouteApi;
  savedAnalysisApi: SavedAnalysisApi;
  sendStatic: (res: ServerResponse, pathname: string, head?: boolean) => Promise<void>;
  serverConfig: () => { autoReviews: boolean; localFileText?: boolean };
  shellApi: ShellApi;
  usageApi: { recordClientEvents: (payload: Record<string, unknown>) => { recorded: number } };
};

export type ServerRoute = (req: IncomingMessage, res: ServerResponse) => Promise<void>;

type JsonPostHandler = (payload: Record<string, unknown>) => Promise<JsonValue>;

async function recordFromRequest(req: IncomingMessage): Promise<Record<string, unknown>> {
  return recordFromBody(await readBody(req));
}

async function inputFromRequest(req: IncomingMessage): Promise<string> {
  return inputFromBody(await readBody(req));
}

export function createServerRoute(deps: ServerRouteDeps): ServerRoute {
  const jsonPostHandlers: Record<string, JsonPostHandler> = {
    "/api/activity/heartbeat": (payload) => deps.activityApi.heartbeat(payload),
    "/api/activity/sync": () => deps.activityApi.sync({ force: true }),
    "/api/analysis/start": (payload) => deps.analysisApi.start(payload),
    "/api/analysis/status": (payload) => deps.analysisApi.status(payload),
    "/api/analysis/stop": (payload) => deps.analysisApi.stop(payload),
    "/api/focus-scan/progress": (payload) => deps.savedAnalysisApi.updateFocusScanProgress(payload),
    "/api/guide-review/progress": (payload) => deps.savedAnalysisApi.updateGuideReviewProgress(payload),
    "/api/ai-review/general": (payload) => deps.savedAnalysisApi.readGeneralReview(payload),
    "/api/ai-review/save": (payload) => deps.savedAnalysisApi.saveAiReview(payload),
    "/api/ask": (payload) => deps.piApi.ask(payload),
    "/api/comment/edit": (payload) => deps.commentApi.edit(payload),
    "/api/comment/resolve": (payload) => deps.commentApi.resolve(payload),
    "/api/comment/reply": (payload) => deps.commentApi.reply(payload),
    "/api/draft-review/discard": (payload) => deps.draftReviewApi.discard(payload),
    "/api/draft-review/get": (payload) => deps.draftReviewApi.get(payload),
    "/api/file/blame": (payload) => deps.blameApi.blame(payload),
    "/api/file/open": (payload) => deps.fileApi.open(payload),
    "/api/file/text": (payload) => deps.fileApi.text(payload),
    "/api/focus-scan/save": (payload) => deps.savedAnalysisApi.saveFocusScan(payload),
    "/api/gpu/workspaces/status": (payload) => deps.gpuWorkspaceStatusResponse(payload),
    "/api/inbox/done": (payload) => deps.inboxApi.done(payload),
    "/api/inbox/digest": (payload) => deps.inboxAgentApi.digest(payload),
    "/api/inbox/github-read": (payload) => deps.githubReader.read(payload),
    "/api/inbox/mute": (payload) => deps.inboxApi.mute(payload),
    "/api/guide-review/save": (payload) => deps.savedAnalysisApi.saveGuideReview(payload),
    "/api/overview/save": (payload) => deps.savedAnalysisApi.saveOverview(payload),
    "/api/pi/diagnostics": (payload) => deps.piApi.diagnostics(payload),
    "/api/pi/transcript": (payload) => deps.piApi.transcript(payload),
    "/api/pi/draft-comment": (payload) => deps.piTerminalDraftApi.add(payload),
    "/api/pi/draft-comment/list": (payload) => deps.piTerminalDraftApi.list(payload),
    "/api/pi/draft-comment/edit": (payload) => deps.piTerminalDraftApi.edit(payload),
    "/api/pi/draft-comment/delete": (payload) => deps.piTerminalDraftApi.remove(payload),
    "/api/pi/model": (payload) => deps.piApi.setModel(payload),
    "/api/pi/prompt": (payload) => deps.reviewPromptApi.build(payload),
    "/api/pi/terminal/delete": (payload) => deps.piTerminalApi.remove(payload),
    "/api/pr/checks": (payload) => deps.prApi.checks(payload),
    "/api/pr/interdiff": (payload) => deps.prApi.interdiff(payload),
    "/api/pytorch/modules": (payload) => deps.pytorchWorkflowApi.setModules(payload),
    "/api/pytorch/pr-status": (payload) => deps.pytorchWorkflowApi.prStatus(payload),
    "/api/pytorch/pre-review/accept": (payload) => deps.pytorchWorkflowApi.acceptPreReview(payload),
    "/api/pytorch/pre-review/decline": (payload) => deps.pytorchWorkflowApi.declinePreReview(payload),
    "/api/pytorch/pre-review/assessment": (payload) => deps.pytorchWorkflowApi.saveAssessment(payload),
    "/api/pytorch/pre-review/assess": (payload) => deps.pytorchWorkflowApi.requestAssessment(payload),
    "/api/pytorch/queue/hide": (payload) => deps.pytorchWorkflowApi.hidePr(payload),
    "/api/pr/checkout/prune/preview": () => deps.checkoutPruneApi.preview(),
    "/api/pr/checkout/prune": (payload) => deps.checkoutPruneApi.prune(payload),
    "/api/pr/discussion": (payload) => deps.discussionApi.read(payload),
    "/api/pr/stack": (payload) => deps.stackApi.stack(payload),
    "/api/pytorch/chat": (payload) => deps.preReviewChat.ask(payload),
    "/api/pytorch/chat/thread": (payload) => deps.preReviewChat.thread(payload),
    "/api/pytorch/chat/clear": (payload) => deps.preReviewChat.clear(payload),
    "/api/pytorch/issue/triage": (payload) => deps.pytorchWorkflowApi.triageIssue(payload),
    "/api/pytorch/pr/send-back": (payload) => deps.pytorchWorkflowApi.sendBackToInProgress(payload),
    "/api/review/archive/history": (payload) => deps.reviewArchiveApi.history(payload),
    "/api/review/archive": (payload) => deps.reviewArchiveApi.archive(payload),
    "/api/usage": async (payload) => deps.usageApi.recordClientEvents(payload),
  };

  return async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!isLocalOrigin(req.headers.origin)) {
      sendJson(res, 403, { error: "Cross-origin requests are not allowed" });
      return;
    }

    if (req.method === "OPTIONS") {
      sendJson(res, 204, null);
      return;
    }

    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);

    if (req.method === "GET" && url.pathname === "/api/health") {
      sendJson(res, 200, deps.shellApi.health());
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/config") {
      sendJson(res, 200, deps.serverConfig());
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/prs") {
      sendJson(res, 200, await deps.shellApi.prs());
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/inbox") {
      sendJson(res, 200, await deps.inboxApi.inbox({ refresh: url.searchParams.get("refresh") === "1" }));
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/activity/summary") {
      sendJson(res, 200, await deps.activityApi.summary(url.searchParams.get("range")));
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/pytorch/queues") {
      sendJson(res, 200, await deps.pytorchWorkflowApi.queues({ refresh: url.searchParams.get("refresh") === "1" }));
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/pytorch/module-labels") {
      sendJson(res, 200, await deps.pytorchWorkflowApi.moduleLabels());
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/logs") {
      sendJson(res, 200, deps.shellApi.logs());
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/review-memory") {
      sendJson(res, 200, await deps.reviewMemoryApi.status(url.searchParams.get("limit")));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/review-memory/distill") {
      deps.logger.info("api", "review memory distillation requested");
      sendJson(res, 200, await deps.reviewMemoryApi.distill());
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/review-memory/capture") {
      const payload = await recordFromRequest(req);
      const response = await deps.reviewMemoryApi.capture(payload);
      deps.logger.info("api", "review memory captured", { prKey: payload.prKey, comments: response.memory.comments.length, event: payload.event });
      sendJson(res, 200, response);
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/pr/parse") {
      const input = await inputFromRequest(req);
      deps.logger.info("api", "parse PR input", { input });
      sendJson(res, 200, deps.prApi.parse(input));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/pr/checkout/delete") {
      const response = await deps.prApi.deleteCheckout(await inputFromRequest(req));
      deps.logger.info("api", "checkout deletion complete", { prKey: response.prKey, worktreeDir: response.worktreeDir });
      sendJson(res, 200, response);
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/pr/cleanup") {
      const input = await inputFromRequest(req);
      deps.logger.info("api", "cleanup PR requested", { input });
      const response = await deps.prApi.cleanup(input);
      deps.logger.info("api", "cleanup PR complete", { prKey: response.prKey, worktreeDir: response.worktreeDir });
      sendJson(res, 200, response);
      return;
    }

    if (req.method === "POST" && (url.pathname === "/api/pr/activity" || url.pathname === "/api/pr/refresh")) {
      const input = await inputFromRequest(req);
      deps.logger.info("api", "refresh PR activity requested", { input });
      const response = await (url.pathname === "/api/pr/refresh" ? deps.prApi.refresh(input) : deps.prApi.activity(input));
      deps.logger.info("api", "refresh PR activity complete", { key: response.pr.key, existingCommentCount: response.pr.existingCommentCount });
      sendJson(res, 200, response);
      return;
    }

    if (req.method === "POST") {
      const handler = jsonPostHandlers[url.pathname];
      if (handler != null) {
        sendJson(res, 200, await handler(await recordFromRequest(req)));
        return;
      }
    }

    if (req.method === "POST" && url.pathname === "/api/draft-review/save") {
      const payload = await recordFromRequest(req);
      const response = await deps.draftReviewApi.save(payload);
      deps.logger.info("api", "draft review saved", { prKey: response.draftReview.prKey, comments: response.draftReview.comments.length });
      sendJson(res, 200, response);
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/github-draft-review/pull") {
      const payload = await recordFromRequest(req);
      const response = await deps.githubDraftReviewApi.pull(payload);
      deps.logger.info("api", "private GitHub review pulled", { comments: response.review?.comments.length ?? 0 });
      sendJson(res, 200, response);
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/github-draft-review/comment") {
      const payload = await recordFromRequest(req);
      const response = await deps.githubDraftReviewApi.addComment(payload);
      deps.logger.info("api", "private GitHub comment saved", { comments: response.review.comments.length });
      sendJson(res, 200, response);
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/github-draft-review/comments") {
      const payload = await recordFromRequest(req);
      const response = await deps.githubDraftReviewApi.addComments(payload);
      deps.logger.info("api", "private GitHub comments saved", { comments: response.review.comments.length });
      sendJson(res, 200, response);
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/file/viewed") {
      const payload = await recordFromRequest(req);
      deps.logger.info("api", "set file viewed", payload);
      sendJson(res, 200, await deps.fileApi.viewed(payload));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/ask/stream") {
      await deps.askStreamApi.stream(res, await recordFromRequest(req));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/gpu/workspaces") {
      const payload = await recordFromRequest(req);
      deps.logger.info("api", "gpu workspace requested", { prUrl: payload.prUrl, gpuType: payload.gpuType });
      const response = await deps.gpuWorkspaceCreateResponse(payload);
      const workspace = response.workspace as { gpuType?: unknown; id?: unknown; uri?: unknown } | undefined;
      deps.logger.info("api", "gpu workspace ready", { gpuType: workspace?.gpuType, id: workspace?.id, uri: workspace?.uri, reused: response.reused });
      sendJson(res, 200, response);
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/gpu/workspaces/delete") {
      const payload = await recordFromRequest(req);
      deps.logger.info("api", "gpu workspace delete requested", { id: payload.id });
      const response = await deps.gpuWorkspaceDeleteResponse(payload);
      const result = response.result as { id?: unknown } | undefined;
      deps.logger.info("api", "gpu workspace deleted", { id: result?.id });
      sendJson(res, 200, response);
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/gpu/workspaces/exec") {
      const payload = await recordFromRequest(req);
      deps.logger.info("api", "gpu workspace exec requested", { id: payload.id, command: payload.command });
      const response = await deps.gpuWorkspaceExecResponse(payload);
      const result = response.result as { id?: unknown; exitCode?: unknown; signal?: unknown } | undefined;
      deps.logger.info("api", "gpu workspace exec complete", { id: result?.id, exitCode: result?.exitCode, signal: result?.signal });
      sendJson(res, 200, response);
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/review/submit") {
      const payload = await recordFromRequest(req);
      deps.logger.info("api", "submit review requested", { prUrl: payload.prUrl, comments: Array.isArray(payload.comments) ? payload.comments.length : 0, event: payload.event });
      sendJson(res, 200, await deps.reviewSubmitRouteApi.submit(payload));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/pr/open") {
      const input = await inputFromRequest(req);
      deps.logger.info("api", "open PR requested", { input });
      const response = await deps.prApi.open(input);
      deps.logger.info("api", "open PR complete", { key: response.pr.key, filesChanged: response.pr.filesChanged, existingCommentCount: response.pr.existingCommentCount, worktreeDir: response.worktreeDir });
      sendJson(res, 200, response);
      return;
    }

    if (req.method === "GET" || req.method === "HEAD") {
      await deps.sendStatic(res, url.pathname, req.method === "HEAD");
      return;
    }

    sendJson(res, 404, { error: `No route for ${req.method ?? "GET"} ${url.pathname}` });
  };
}

/** High-frequency polling/infra routes that would drown the usage log without adding signal. */
const usageIgnoredApiPaths = new Set(["/api/health", "/api/logs", "/api/config", "/api/usage", "/api/analysis/status", "/api/activity/heartbeat"]);

export function createRequestListener(route: ServerRoute, logger: ServerLogger, recordUsage?: (name: string, data: Record<string, unknown>) => void, assetsVersion?: () => string, serverStale?: () => boolean): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) => {
    const startedAt = performance.now();
    const method = req.method ?? "GET";
    const url = req.url ?? "/";
    // Lets the web client notice when dist-web was rebuilt underneath its tab.
    if (assetsVersion != null) res.setHeader("x-pi-review-assets", assetsVersion());
    // Server code on disk is newer than this process: new UI features may call routes it lacks.
    if (serverStale?.() === true) res.setHeader("x-pi-review-server-stale", "1");
    const pathname = url.split("?")[0];
    const statusPoll = method === "POST" && pathname === "/api/analysis/status";
    const shouldLogRequest = method !== "GET" && !statusPoll;
    if (shouldLogRequest) logger.info("http", "request start", { method, url });
    res.on("finish", () => {
      const ms = Math.round(performance.now() - startedAt);
      if (shouldLogRequest || (statusPoll && res.statusCode >= 400)) logger.info("http", "request finish", { method, url, status: res.statusCode, ms });
      if (recordUsage != null && method !== "OPTIONS" && pathname.startsWith("/api/") && !usageIgnoredApiPaths.has(pathname)) {
        recordUsage(pathname, { method, status: res.statusCode, ms });
      }
    });
    route(req, res).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      const status = error instanceof CheckoutResetRequiredError ? 409 : error instanceof MalformedJsonError ? 400 : 500;
      logger.error("http", "request failed", { method, url, error: message });
      sendJson(res, status, { error: message, ...(error instanceof CheckoutResetRequiredError ? { code: error.code } : {}) });
    });
  };
}
