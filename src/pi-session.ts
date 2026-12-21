import type { AgentSessionEvent, RpcSessionState } from "@earendil-works/pi-coding-agent";
import { readdirSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";

import { parsePassTerminalSession, parseReviewPassPurpose } from "./analysis-types.js";
import { createGpuWorkspaceTool } from "./gpu-workspace-tool.js";
import { logger } from "./logger.js";
import { reviewSessionRoot } from "./storage-paths.js";
import { PiAgentProcess, PiAgentStartupError, type ResumablePiSession } from "./pi-agent-process.js";
import { createReviewDraftTool, type ReviewDraftToolContext } from "./review-draft-tool.js";
import { createReviewSuggestionTool } from "./review-suggestion-tool.js";
import type { PiPromptEvent } from "./types.js";

type TextPart = {
  text?: string;
  type?: string;
};

type MessageLike = {
  content?: unknown;
  errorMessage?: string;
  role?: string;
  stopReason?: string;
};

type ThinkingLevel = RpcSessionState["thinkingLevel"];

const DEFAULT_PI_THINKING_LEVEL: ThinkingLevel = "high";
const PI_THINKING_LEVEL_BY_PURPOSE: Record<string, ThinkingLevel> = {
  "chat": "medium",
  "explain": "medium",
  "flow-dag": "medium",
  "guide-review": "medium",
  "focus-chat": "medium",
  "focus-review": "medium",
  "gpu-workspace": "medium",
  "inline-chat": "low",
  "main-review": "medium",
  "review-memory-distill": "low",
  "review-distill": "low",
  "test-pr": "medium",
};

const REVIEW_TOOLS = ["read", "grep", "find", "bash"];
const CHAT_TOOLS = ["read", "grep", "find", "bash", "web_search"];
const DRAFT_TOOL_PURPOSES = new Set(["chat", "inline-chat", "focus-chat"]);

const PI_TOOLS_BY_PURPOSE: Record<string, string[]> = {
  "chat": CHAT_TOOLS,
  "explain": REVIEW_TOOLS,
  "flow-dag": REVIEW_TOOLS,
  "guide-review": REVIEW_TOOLS,
  "focus-chat": CHAT_TOOLS,
  "focus-review": REVIEW_TOOLS,
  "inline-chat": CHAT_TOOLS,
  "main-review": REVIEW_TOOLS,
  "review-memory-distill": CHAT_TOOLS,
  // An editor of finished findings, not an investigator: nothing to read or run.
  "review-distill": [],
  "test-pr": REVIEW_TOOLS,
};

const generationByPr = new Map<string, number>();
type SessionDisposal = { promise: Promise<void>; failed: boolean; retry: () => Promise<void> };
const disposalsByPr = new Map<string, SessionDisposal>();
const sessions = new Map<string, Promise<PiAgentProcess>>();
/**
 * Sessions whose processes were stopped for being idle, until a replacement has resumed them. Read
 * these before `sessions`, whose entry may be a replacement still starting or be gone if that failed.
 */
const releasedByPr = new Map<string, ResumablePiSession>();
/** Epoch ms when each session was last handed out or finished a prompt. */
const lastUsedByPr = new Map<string, number>();
const cwdByPr = new Map<string, string>();
const reviewContextByPr = new Map<string, ReviewDraftToolContext>();
const lastPromptByPr = new Map<string, { chars: number; preview: string; startedAt: string }>();
const promptQueueByPr = new Map<string, Promise<void>>();
/** Per session: the last prompt number issued, and the highest one an abort covers (pending prompts at abort time). */
const promptSeqByPr = new Map<string, number>();
const abortThroughByPr = new Map<string, number>();
type PromptState = { status: "queued" | "running" | "complete" | "failed"; purpose: string; chars: number; queuedAt: string; startedAt?: string; finishedAt?: string; answerChars?: number; error?: string; lastActivityAt?: string; detail?: string };

export type PiActivity = {
  purpose: string;
  status: "queued" | "running" | "complete" | "failed" | "idle";
  label: string;
  elapsedMs: number;
  idleMs: number | null;
  chars: number;
  answerChars: number;
  activeTools: string[];
  isStreaming: boolean | null;
  queued: boolean;
  startedAt?: string;
  lastActivityAt?: string;
  error?: string;
  detail?: string;
};

const promptStateByPr = new Map<string, PromptState>();

function safe(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "unknown";
}

function sessionPrefixForPr(prKey: string): string {
  return `${safe(prKey)}--`;
}

function sessionKeyForPr(prKey: string, purpose = "chat"): string {
  return `${sessionPrefixForPr(prKey)}${safe(purpose)}`;
}

function sessionEntriesForPr(prKey: string): Array<[string, Promise<PiAgentProcess>]> {
  const prefix = sessionPrefixForPr(prKey);
  return [...sessions.entries()].filter(([key]) => key.startsWith(prefix));
}

async function settledSession(sessionPromise: Promise<PiAgentProcess> | undefined): Promise<PiAgentProcess | null> {
  if (sessionPromise == null) return null;
  return Promise.race([sessionPromise, new Promise<null>((resolveCreating) => setTimeout(() => resolveCreating(null), 0))]);
}

function deleteEntriesWithPrefix<T>(map: Map<string, T>, prefix: string): void {
  for (const key of map.keys()) if (key.startsWith(prefix)) map.delete(key);
}

function sessionDirForPr(prKey: string, purpose = "chat"): string {
  return resolve(reviewSessionRoot(), "pi-sessions", sessionKeyForPr(prKey, purpose));
}

/**
 * The saved session file of the exact review pass a `passTerminalSession` name points at; null for
 * any other terminal session. A pass session whose file is gone is refused rather than opened blank.
 */
export function passSessionFile(prKey: string, terminalSession: string): string | null {
  const pass = parsePassTerminalSession(terminalSession);
  if (pass == null) return null;
  const dir = sessionDirForPr(prKey, pass.purpose);
  let files: string[] = [];
  try { files = readdirSync(dir); } catch { /* reported below */ }
  // Pi names session files `<timestamp>_<session id>.jsonl`.
  const file = files.find(name => name.endsWith(`_${pass.sessionId}.jsonl`));
  if (file == null) throw new Error("This review pass's saved session is no longer available.");
  return resolve(dir, file);
}

/** The Pi session id of a purpose's existing session; never starts one. */
export async function piSessionId(prKey: string, purpose: string): Promise<string | null> {
  const sessionKey = sessionKeyForPr(prKey, purpose);
  return (releasedByPr.get(sessionKey) ?? await settledSession(sessions.get(sessionKey)))?.sessionId ?? null;
}

/** Only registered checkouts may host PR work; persisted directories may be stale. */
export function piSessionCwd(prKey: string): string | null {
  return cwdByPr.get(prKey) ?? null;
}

/** Invalidate queued and running callers synchronously before asynchronous teardown. */
function invalidatePiSession(prKey: string): void {
  generationByPr.set(prKey, (generationByPr.get(prKey) ?? 0) + 1);
  cwdByPr.delete(prKey);
  reviewContextByPr.delete(prKey);
}

/** Reject continuations captured before a checkout transition. */
function assertGeneration(prKey: string, generation: number): void {
  if ((generationByPr.get(prKey) ?? 0) !== generation) throw new Error("Pi session invalidated by a pull request transition.");
}

/** Return the current diff contract used by PR-scoped review tools. */
export function piSessionReviewContext(prKey: string): ReviewDraftToolContext | null {
  return reviewContextByPr.get(prKey) ?? null;
}

/** Register the checkout and current diff used by PR-scoped conversational tools. */
export async function registerPiSessionContext(prKey: string, cwd: string, context: ReviewDraftToolContext): Promise<void> {
  await disposalsByPr.get(prKey)?.promise;
  const existingCwd = cwdByPr.get(prKey);
  const existingContext = reviewContextByPr.get(prKey);
  if (existingCwd != null && (existingCwd !== cwd || existingContext?.headSha !== context.headSha)) await disposePiSession(prKey);
  cwdByPr.set(prKey, cwd);
  reviewContextByPr.set(prKey, context);
}

async function createSession(prKey: string, purpose = "chat"): Promise<PiAgentProcess> {
  // Profile distillation is deliberately global and has no PR checkout.
  const cwd = cwdByPr.get(prKey) ?? (prKey === "review-memory" && purpose === "review-memory-distill" ? process.cwd() : null);
  if (cwd == null) throw new Error("Open this pull request before starting Pi work.");
  const sessionDir = sessionDirForPr(prKey, purpose);
  await mkdir(sessionDir, { recursive: true });
  const startedAt = performance.now();
  logger.info("pi", "create session", { prKey, purpose, cwd, sessionDir });
  // An extra discovery pass runs with its kind's policy in its own process.
  const policy = parseReviewPassPurpose(purpose).base;
  const thinkingLevel = PI_THINKING_LEVEL_BY_PURPOSE[policy] ?? DEFAULT_PI_THINKING_LEVEL;
  const scopedTools = PI_TOOLS_BY_PURPOSE[policy];
  const reviewContext = reviewContextByPr.get(prKey);
  const draftTool = reviewContext == null || !DRAFT_TOOL_PURPOSES.has(purpose) ? null : createReviewDraftTool(prKey, reviewContext);
  const customTools = draftTool == null ? [] : [draftTool, createReviewSuggestionTool(draftTool)];
  const sessionKey = sessionKeyForPr(prKey, purpose);
  const resume = releasedByPr.get(sessionKey);
  const session = await PiAgentProcess.create({
    cwd,
    sessionDir,
    thinkingLevel,
    purpose,
    ...(resume == null ? {} : { resume }),
    ...(reviewContext == null ? {} : { workspace: { prKey, root: cwd, headSha: reviewContext.headSha, scope: purpose, changedFiles: reviewContext.files.map((file) => file.filename) } }),
    ...(scopedTools == null
      ? { customTools: [createGpuWorkspaceTool(prKey), ...customTools] }
      : { tools: [...scopedTools, ...customTools.map((tool) => tool.name)], customTools }),
  });
  releasedByPr.delete(sessionKey); // Kept until now so a failed start can still be retried.
  logger.info("pi", "create session complete", { prKey, purpose, resumed: resume != null, model: modelLabel(session.model), thinkingLevel, ms: Math.round(performance.now() - startedAt) });
  return session;
}

function getSession(prKey: string, purpose = "chat"): Promise<PiAgentProcess> {
  if (disposalsByPr.has(prKey)) return Promise.reject(new Error("Pi session is being disposed."));
  if (!generationByPr.has(prKey)) generationByPr.set(prKey, 0);
  const sessionKey = sessionKeyForPr(prKey, purpose);
  lastUsedByPr.set(sessionKey, Date.now());
  const existing = sessions.get(sessionKey);
  if (existing != null) return existing.then(async (session) => {
    if (!session.closed) return session;
    await session.dispose();
    if (sessions.get(sessionKey) === existing) sessions.delete(sessionKey);
    return getSession(prKey, purpose);
  });
  const created = createSession(prKey, purpose).catch((error) => {
    if (sessions.get(sessionKey) === created) {
      if (error instanceof PiAgentStartupError) sessions.set(sessionKey, Promise.resolve(error.session));
      else sessions.delete(sessionKey);
    }
    throw error;
  });
  sessions.set(sessionKey, created);
  return created;
}

/**
 * Stop the processes of every session unused for `idleMs`; the next getSession resumes its saved
 * conversation, first waiting for a stop still in flight. Calling again retries a stop that failed.
 */
export async function releaseIdlePiSessions(idleMs: number): Promise<void> {
  await Promise.all([...sessions].map(async ([sessionKey, pending]) => {
    try {
      const session = await settledSession(pending);
      // From this check until dispose() marks the session closed nothing awaits, so no caller can slip in between.
      const inUse = session == null || sessions.get(sessionKey) !== pending || promptQueueByPr.has(sessionKey) || session.isStreaming;
      if (inUse || Date.now() - (lastUsedByPr.get(sessionKey) ?? 0) < idleMs) return;
      if (!session.closed) {
        const { sessionId, sessionFile, model, thinkingLevel, messages } = session;
        releasedByPr.set(sessionKey, { sessionId, sessionFile, model, thinkingLevel, messages });
        logger.info("pi", "release idle session", { session: sessionKey });
      }
      await session.dispose();
    } catch (error) {
      logger.warn("pi", "could not release idle session", { session: sessionKey, error: error instanceof Error ? error.message : String(error) });
    }
  }));
}

export function prewarmPiSession(prKey: string, purposes = ["chat"]): void {
  for (const purpose of purposes) {
    void getSession(prKey, purpose).catch((error: unknown) => logger.error("pi", "prewarm failed", { prKey, purpose, error: error instanceof Error ? error.message : String(error) }));
  }
}

function isThinkingLevel(value: string): value is ThinkingLevel {
  return ["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(value);
}

function modelLabel(model: RpcSessionState["model"]): string | null {
  if (model == null) return null;
  if (model.provider != null && model.id != null) return `${model.provider}/${model.id}`;
  return model.id ?? ([model.provider, model.name].filter(Boolean).join("/") || null);
}

function elapsedMsSince(iso: string | undefined, now = Date.now()): number {
  if (iso == null) return 0;
  const then = Date.parse(iso);
  return Number.isFinite(then) ? Math.max(0, now - then) : 0;
}

function activityLabel(state: PromptState | null, activeTools: string[], isStreaming: boolean | null): string {
  if (state == null) return "idle";
  if (state.status === "queued") return "queued";
  if (state.status === "failed") return "failed";
  if (state.status === "complete") return "complete";
  if (activeTools.length > 0) return `using ${activeTools.join(", ")}`;
  if (isStreaming === true) return "streaming response";
  return "thinking";
}

export async function piActivity(prKey: string, purpose = "chat"): Promise<PiActivity> {
  const key = sessionKeyForPr(prKey, purpose);
  const state = promptStateByPr.get(key) ?? null;
  const session = await settledSession(sessions.get(key));
  const activeTools = session?.getActiveToolNames() ?? [];
  const isStreaming = session?.isStreaming ?? null;
  const now = Date.now();
  const startedAt = state?.startedAt ?? state?.queuedAt;
  const lastActivityAt = state?.lastActivityAt ?? startedAt;
  return {
    purpose,
    status: state?.status ?? "idle",
    label: activityLabel(state, activeTools, isStreaming),
    elapsedMs: elapsedMsSince(startedAt, now),
    idleMs: state?.status === "running" || state?.status === "queued" ? elapsedMsSince(lastActivityAt, now) : null,
    chars: state?.chars ?? 0,
    answerChars: state?.answerChars ?? 0,
    activeTools,
    isStreaming,
    queued: promptQueueByPr.has(key) || state?.status === "queued",
    startedAt,
    lastActivityAt,
    error: state?.error,
    detail: state?.status === "running" ? state?.detail : undefined,
  };
}

export type PiTranscriptStep =
  | { kind: "text"; text: string }
  | { kind: "tool"; detail: string }
  | { kind: "result"; tool: string; text: string; isError: boolean };

const TRANSCRIPT_STEPS = 120;
const TRANSCRIPT_TEXT_CHARS = 4000;
const TRANSCRIPT_RESULT_CHARS = 600;

/** A readable view of one turn's messages: assistant text, each tool call, and a clipped look at each result. */
export function piTranscriptSteps(messages: readonly unknown[]): PiTranscriptStep[] {
  const clip = (text: string, max: number) => text.length > max ? `${text.slice(0, max)}…` : text;
  const steps = messages.flatMap((message): PiTranscriptStep[] => {
    if (typeof message !== "object" || message == null) return [];
    const { role, content } = message as MessageLike;
    const parts = typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? content as Array<{ type?: string; text?: string; name?: string; arguments?: unknown }> : [];
    if (role === "toolResult") {
      const { toolName, isError } = message as { toolName?: string; isError?: boolean };
      return [{ kind: "result", tool: toolName ?? "tool", text: clip(parts.map(part => part.type === "text" ? part.text ?? "" : "").join("").trim(), TRANSCRIPT_RESULT_CHARS), isError: isError === true }];
    }
    if (role !== "assistant") return [];
    return parts.flatMap((part): PiTranscriptStep[] => part.type === "text" && part.text?.trim() ? [{ kind: "text", text: clip(part.text.trim(), TRANSCRIPT_TEXT_CHARS) }]
      : part.type === "toolCall" && typeof part.name === "string" ? [{ kind: "tool", detail: summarizeToolArgs(part.name, part.arguments) }] : []);
  });
  return steps.slice(-TRANSCRIPT_STEPS);
}

/** The latest turn of an existing session; never starts one. */
export async function piTranscript(prKey: string, purpose: string): Promise<{ purpose: string; steps: PiTranscriptStep[]; truncated: boolean }> {
  const sessionKey = sessionKeyForPr(prKey, purpose);
  const session = releasedByPr.get(sessionKey) ?? await settledSession(sessions.get(sessionKey));
  const messages = session?.messages ?? [];
  const steps = piTranscriptSteps(messages);
  return { purpose, steps, truncated: steps.length === TRANSCRIPT_STEPS };
}

export async function piDiagnostics(prKey: string): Promise<Record<string, unknown>> {
  const session = await getSession(prKey);
  const prPrefix = sessionPrefixForPr(prKey);
  const sessionSummaries = await Promise.all(sessionEntriesForPr(prKey).map(async ([key, sessionPromise]) => {
    const purpose = key.slice(prPrefix.length);
    const state = promptStateByPr.get(key) ?? null;
    const readySession = await settledSession(sessionPromise);
    return {
      purpose,
      ready: readySession != null,
      sessionFile: readySession?.sessionFile ?? null,
      sessionId: readySession?.sessionId ?? null,
      isStreaming: readySession?.isStreaming ?? null,
      activeTools: readySession?.getActiveToolNames() ?? [],
      lastPrompt: lastPromptByPr.get(key) ?? null,
      promptState: state == null ? null : { ...state, elapsedMs: Math.round(Date.parse(state.finishedAt ?? new Date().toISOString()) - Date.parse(state.startedAt ?? state.queuedAt)) },
      queued: promptQueueByPr.has(key),
    };
  }));
  return {
    prKey,
    cwd: cwdByPr.get(prKey) ?? process.cwd(),
    sessionDir: sessionDirForPr(prKey),
    sessionFile: session.sessionFile ?? null,
    sessionId: session.sessionId ?? null,
    sessionName: session.sessionName ?? null,
    model: modelLabel(session.model),
    thinkingLevel: session.thinkingLevel ?? null,
    availableModels: (await session.getAvailableModels()).map((model) => ({ provider: model.provider, id: model.id, name: model.name })),
    availableThinkingLevels: await session.getAvailableThinkingLevels(),
    activeTools: session.getActiveToolNames(),
    tools: session.getAllTools().map(({ name, sourceInfo }) => ({ name, source: sourceInfo })),
    lastPrompt: lastPromptByPr.get(sessionKeyForPr(prKey)) ?? null,
    sessions: sessionSummaries,
  };
}

export async function setPiModel(prKey: string, provider: string, modelId: string, thinkingLevel?: string): Promise<Record<string, unknown>> {
  if (thinkingLevel != null && thinkingLevel.length > 0 && !isThinkingLevel(thinkingLevel)) throw new Error(`Unknown thinking level ${thinkingLevel}`);
  const prefix = sessionPrefixForPr(prKey);
  const awakePurposes = () => sessionEntriesForPr(prKey).filter(([key]) => !releasedByPr.has(key)).map(([key]) => key.slice(prefix.length));
  async function select(purpose: string): Promise<PiAgentProcess> {
    const session = await getSession(prKey, purpose);
    await session.setModel(provider, modelId);
    if (thinkingLevel != null && thinkingLevel.length > 0) await session.setThinkingLevel(thinkingLevel);
    return session;
  }
  // One running session validates the selection; released ones take it when they resume.
  const first = awakePurposes()[0] ?? "chat";
  const selected = await select(first);
  for (const [key, released] of releasedByPr) if (key.startsWith(prefix)) releasedByPr.set(key, { ...released, model: selected.model, thinkingLevel: thinkingLevel ? selected.thinkingLevel : released.thinkingLevel });
  // A resume already under way read the old selection, so wait for it and select on it directly.
  await Promise.allSettled(sessionEntriesForPr(prKey).map(([, sessionPromise]) => sessionPromise));
  for (const purpose of awakePurposes()) if (purpose !== first) await select(purpose);
  return piDiagnostics(prKey);
}

/**
 * Abort every prompt pending on a session now (e.g. discovery passes past their deadline): the
 * running one stops, and queued or still-starting ones reject instead of starting. Prompts asked
 * later are unaffected, and an idle session is left alone; never creates a session.
 */
export async function abortPiPrompt(prKey: string, purpose: string): Promise<void> {
  const sessionKey = sessionKeyForPr(prKey, purpose);
  if (!promptQueueByPr.has(sessionKey)) return;
  abortThroughByPr.set(sessionKey, promptSeqByPr.get(sessionKey) ?? 0);
  const session = await settledSession(sessions.get(sessionKey)).catch(() => null);
  if (session != null && !session.closed) await session.abort();
}

export function disposePiSession(prKey: string): Promise<void> {
  invalidatePiSession(prKey);
  const prefix = sessionPrefixForPr(prKey);
  deleteEntriesWithPrefix(lastPromptByPr, prefix);
  deleteEntriesWithPrefix(promptQueueByPr, prefix);
  deleteEntriesWithPrefix(promptStateByPr, prefix);
  deleteEntriesWithPrefix(promptSeqByPr, prefix);
  deleteEntriesWithPrefix(abortThroughByPr, prefix);
  deleteEntriesWithPrefix(releasedByPr, prefix);
  deleteEntriesWithPrefix(lastUsedByPr, prefix);
  const existingDisposal = disposalsByPr.get(prKey);
  if (existingDisposal != null) return existingDisposal.failed ? existingDisposal.retry() : existingDisposal.promise;
  const sessionEntries = sessionEntriesForPr(prKey);
  for (const [sessionKey] of sessionEntries) sessions.delete(sessionKey);
  function runDisposal(): Promise<void> {
    const promise = (async () => {
      const settled = await Promise.allSettled(sessionEntries.map(([, pending]) => pending));
      await Promise.all(settled.map(async (result) => {
        const session = result.status === "fulfilled" ? result.value : result.reason instanceof PiAgentStartupError ? result.reason.session : null;
        if (session == null) return;
        try {
          await session.abort();
        } finally {
          await session.dispose();
        }
      }));
    })();
    const disposal: SessionDisposal = { promise, failed: false, retry: runDisposal };
    disposalsByPr.set(prKey, disposal);
    // Keep the captured sessions and failed barrier until an explicit retry verifies cleanup.
    void promise.then(() => {
      if (disposalsByPr.get(prKey) === disposal) disposalsByPr.delete(prKey);
    }, () => { disposal.failed = true; });
    return promise;
  }
  return runDisposal();
}

export async function disposePiSessions(): Promise<void> {
  const keys = new Set([...generationByPr.keys(), ...cwdByPr.keys()]);
  await Promise.all([...keys].map(disposePiSession));
}

function sessionEventFromUnknown(event: unknown): AgentSessionEvent | null {
  if (typeof event !== "object" || event == null || !("type" in event) || typeof event.type !== "string") return null;
  return event as AgentSessionEvent;
}

/** Extract bounded text from a streaming or final SDK tool result. */
function resultText(result: unknown, maxChars = 12_000): string {
  if (typeof result !== "object" || result == null || !("content" in result) || !Array.isArray(result.content)) return "";
  const text = result.content.map((part) => {
    if (typeof part !== "object" || part == null || !("text" in part) || typeof part.text !== "string") return "";
    return part.text;
  }).join("\n").trim();
  return text.length <= maxChars ? text : `${text.slice(0, maxChars)}\n… truncated ${text.length - maxChars} chars …`;
}

function promptEventFromSessionEvent(sessionEvent: AgentSessionEvent): PiPromptEvent | null {
  if (sessionEvent.type === "message_update") {
    const delta = sessionEvent.assistantMessageEvent?.type === "thinking_delta" ? sessionEvent.assistantMessageEvent.delta : undefined;
    return typeof delta === "string" && delta.length > 0 ? { type: "thinking", delta } : null;
  }
  if (sessionEvent.type !== "tool_execution_start" && sessionEvent.type !== "tool_execution_update" && sessionEvent.type !== "tool_execution_end") return null;
  if (typeof sessionEvent.toolCallId !== "string" || typeof sessionEvent.toolName !== "string") return null;
  let phase: "start" | "update" | "end";
  if (sessionEvent.type === "tool_execution_start") phase = "start";
  else if (sessionEvent.type === "tool_execution_update") phase = "update";
  else phase = "end";
  let output = "";
  if (sessionEvent.type === "tool_execution_update") output = resultText(sessionEvent.partialResult);
  if (sessionEvent.type === "tool_execution_end") output = resultText(sessionEvent.result);
  return {
    type: "tool",
    phase,
    toolCallId: sessionEvent.toolCallId,
    toolName: sessionEvent.toolName,
    detail: summarizeToolArgs(sessionEvent.toolName, "args" in sessionEvent ? sessionEvent.args : undefined),
    ...(output.length === 0 ? {} : { output }),
    ...(sessionEvent.type === "tool_execution_end" ? { isError: sessionEvent.isError === true } : {}),
  };
}

/** Normalize SDK thinking and tool lifecycle events for web session transcripts. */
export function piPromptEventFromSessionEvent(event: unknown): PiPromptEvent | null {
  const sessionEvent = sessionEventFromUnknown(event);
  return sessionEvent == null ? null : promptEventFromSessionEvent(sessionEvent);
}

function textDeltaFromSessionEvent(sessionEvent: AgentSessionEvent): string {
  if (sessionEvent.type !== "message_update" || sessionEvent.assistantMessageEvent?.type !== "text_delta") return "";
  const delta = sessionEvent.assistantMessageEvent as { delta?: string; text?: string };
  return delta.delta ?? delta.text ?? "";
}

function compactLine(text: string, maxChars = 80): string {
  const compact = text.replace(/\s+/g, " ").trim();
  return compact.length > maxChars ? `${compact.slice(0, Math.max(0, maxChars - 1))}…` : compact;
}

function summarizeToolArgs(name: string, args: unknown): string {
  if (args == null || typeof args !== "object") return name;
  const values = args as Record<string, unknown>;
  for (const key of ["command", "path", "file_path", "pattern", "query", "url", "prompt"] as const) {
    const value = values[key];
    if (typeof value === "string" && value.trim().length > 0) return `${name}: ${compactLine(value)}`;
  }
  return name;
}

function toolCallDetailFromMessage(message: unknown): string | null {
  if (typeof message !== "object" || message == null) return null;
  const { content, role } = message as MessageLike;
  if (role != null && role !== "assistant") return null;
  if (!Array.isArray(content)) return null;
  let detail: string | null = null;
  for (const part of content) {
    if (typeof part !== "object" || part == null) continue;
    const item = part as { type?: string; name?: string; arguments?: unknown };
    if (item.type === "toolCall" && typeof item.name === "string") detail = summarizeToolArgs(item.name, item.arguments);
  }
  return detail;
}

export function toolCallDetailFromEvent(event: unknown): string | null {
  const sessionEvent = sessionEventFromUnknown(event);
  return sessionEvent == null ? null : toolCallDetailFromMessage(messageFromSessionEvent(sessionEvent));
}

function textFromMessage(message: unknown): string {
  if (typeof message !== "object" || message == null) return "";
  const { content, role } = message as MessageLike;
  if (role != null && role !== "assistant") return "";
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => {
    if (typeof part !== "object" || part == null) return "";
    const textPart = part as TextPart;
    return textPart.type === "text" && typeof textPart.text === "string" ? textPart.text : "";
  }).join("");
}

function messageFromSessionEvent(sessionEvent: AgentSessionEvent): unknown {
  return sessionEvent.type === "message_update" || sessionEvent.type === "message_end" || sessionEvent.type === "turn_end" ? sessionEvent.message : null;
}

function errorFromMessage(message: unknown): string | null {
  if (typeof message !== "object" || message == null) return null;
  const { errorMessage, role, stopReason } = message as MessageLike;
  if (role !== "assistant" || stopReason !== "error") return null;
  return errorMessage ?? "Assistant stopped with an error.";
}

function throwIfAborted(aborted: () => boolean): void {
  if (aborted()) throw new Error("Pi prompt aborted.");
}

async function runPiPrompt(prKey: string, prompt: string, generation: number, purpose: string, freshConversation: boolean, aborted: () => boolean, onDelta?: (delta: string) => void, onEvent?: (event: PiPromptEvent) => void): Promise<string> {
  const startedAt = performance.now();
  const sessionKey = sessionKeyForPr(prKey, purpose);
  const session = await getSession(prKey, purpose);
  let answer = "";
  assertGeneration(prKey, generation);
  if (freshConversation) {
    await session.startFreshConversation();
    assertGeneration(prKey, generation);
  }
  const previousMessages = new Set(session.messages);
  const unsubscribe = session.subscribe((event) => {
    if ((generationByPr.get(prKey) ?? 0) !== generation) return;
    const now = new Date().toISOString();
    const message = messageFromSessionEvent(event);
    const toolDetail = toolCallDetailFromMessage(message);
    const promptEvent = promptEventFromSessionEvent(event);
    if (promptEvent != null) onEvent?.(promptEvent);
    const previousState = promptStateByPr.get(sessionKey);
    if (previousState != null) promptStateByPr.set(sessionKey, { ...previousState, lastActivityAt: now, ...(toolDetail != null ? { detail: toolDetail } : {}) });
    const delta = textDeltaFromSessionEvent(event);
    if (delta.length === 0) return;
    answer += delta;
    const state = promptStateByPr.get(sessionKey);
    if (state != null) promptStateByPr.set(sessionKey, { ...state, answerChars: answer.length, lastActivityAt: now });
    onDelta?.(delta);
  });
  lastPromptByPr.set(sessionKey, { chars: prompt.length, preview: prompt.slice(0, 1600), startedAt: new Date().toISOString() });
  logger.info("pi", "prompt start", { prKey, purpose, chars: prompt.length });
  try {
    // An abort that arrived while this prompt was queued or its session was starting still applies.
    throwIfAborted(aborted);
    await session.prompt(prompt);
    assertGeneration(prKey, generation);
    const finalAnswer = piFinalAssistantAnswer(session.messages.filter((message) => !previousMessages.has(message)));
    logger.info("pi", "prompt complete", { prKey, purpose, ms: Math.round(performance.now() - startedAt), answerChars: finalAnswer.length, streamedAnswerChars: answer.length });
    return finalAnswer;
  } finally {
    unsubscribe();
  }
}

export async function askPi(prKey: string, prompt: string, purpose = "chat", onDelta?: (delta: string) => void, onEvent?: (event: PiPromptEvent) => void, freshConversation = false): Promise<string> {
  const generation = generationByPr.get(prKey) ?? 0;
  generationByPr.set(prKey, generation);
  const sessionKey = sessionKeyForPr(prKey, purpose);
  const previous = promptQueueByPr.get(sessionKey) ?? Promise.resolve();
  const queuedAt = new Date().toISOString();
  promptStateByPr.set(sessionKey, { status: "queued", purpose, chars: prompt.length, queuedAt, lastActivityAt: queuedAt });
  let releaseQueue: () => void = () => undefined;
  const ready = previous.catch(() => undefined);
  const queued = ready.then(() => new Promise<void>((resolveQueue) => {
    releaseQueue = resolveQueue;
  }));
  promptQueueByPr.set(sessionKey, queued);
  const seq = (promptSeqByPr.get(sessionKey) ?? 0) + 1;
  promptSeqByPr.set(sessionKey, seq);
  const aborted = () => seq <= (abortThroughByPr.get(sessionKey) ?? 0);
  await ready;
  try {
    assertGeneration(prKey, generation);
  } catch (error) {
    releaseQueue();
    throw error;
  }
  const startedAt = new Date().toISOString();
  promptStateByPr.set(sessionKey, { status: "running", purpose, chars: prompt.length, queuedAt: promptStateByPr.get(sessionKey)?.queuedAt ?? startedAt, startedAt, lastActivityAt: startedAt });
  try {
    throwIfAborted(aborted);
    const answer = await runPiPrompt(prKey, prompt, generation, purpose, freshConversation, aborted, onDelta, onEvent);
    assertGeneration(prKey, generation);
    promptStateByPr.set(sessionKey, { ...promptStateByPr.get(sessionKey)!, status: "complete", finishedAt: new Date().toISOString(), answerChars: answer.length });
    return answer;
  } catch (error) {
    if ((generationByPr.get(prKey) ?? 0) === generation) promptStateByPr.set(sessionKey, { ...promptStateByPr.get(sessionKey)!, status: "failed", finishedAt: new Date().toISOString(), error: error instanceof Error ? error.message : String(error) });
    throw error;
  } finally {
    releaseQueue();
    if (promptQueueByPr.get(sessionKey) === queued) {
      promptQueueByPr.delete(sessionKey);
      lastUsedByPr.set(sessionKey, Date.now());
    }
  }
}

/** Select the settled final assistant artifact, not commentary or a failed retry attempt. */
export function piFinalAssistantAnswer(messages: readonly unknown[]): string {
  const finalMessage = [...messages].reverse().find((message) => typeof message === "object" && message != null && (message as MessageLike).role === "assistant") as MessageLike | undefined;
  const error = errorFromMessage(finalMessage);
  if (error != null) throw new Error(`Pi model error: ${error}`);
  if (finalMessage?.stopReason === "aborted") throw new Error("Pi prompt aborted.");
  const answer = textFromMessage(finalMessage).trim();
  if (answer.length === 0) throw new Error("Pi completed without assistant text.");
  return answer;
}

/** Capture the actual session policy for persisted analysis provenance; a released session is not restarted for it. */
export async function piRunModel(prKey: string, purpose: string): Promise<{ model: string; thinkingLevel: string }> {
  const generation = generationByPr.get(prKey) ?? 0;
  const session = releasedByPr.get(sessionKeyForPr(prKey, purpose)) ?? await getSession(prKey, purpose);
  assertGeneration(prKey, generation);
  return { model: modelLabel(session.model) ?? "unknown", thinkingLevel: session.thinkingLevel };
}
