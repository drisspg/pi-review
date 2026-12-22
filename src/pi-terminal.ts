/** Own interactive Pi processes behind a bounded browser-terminal protocol. */

import { mkdir, readdir, rm } from "node:fs/promises";
import { resolve } from "node:path";

import type { IPty } from "node-pty";

import { noDrafts } from "./draft-review-api.js";
import { ghstackWorkspaceInstructions } from "./ghstack-guidance.js";
import { MAX_TERMINAL_CONTEXT_CHARS } from "./pi-terminal-context.js";
import { reviewSessionRoot } from "./storage-paths.js";
import { piLaunch, piModelArgs, readPiReviewLocalConfig } from "./pi-launch.js";
import { reviewWorkspaceEnvironment } from "./pi-review-workspace.js";
export { resolvePiTerminalCommand } from "./pi-launch.js";
import type { DraftReview, DraftReviewUpdate } from "./types.js";

const DEFAULT_COLS = 100;
const DEFAULT_ROWS = 30;
const MAX_BUFFER_CHARS = 1_000_000;
const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_MAX_SESSIONS = 15;
const PROCESS_EXIT_TIMEOUT_MS = 5_000;
// Ack-based flow control (the xterm.js-recommended pattern): pause the pty when
// the slowest attached browser falls too far behind, so a burst (e.g. catting a
// large file) cannot flood the WebSocket or xterm's parse queue.
const FLOW_PAUSE_CHARS = 512_000;
const FLOW_RESUME_CHARS = 128_000;

// DEC private modes a fullscreen TUI sets once at startup and a late-attaching xterm must inherit:
// alternate screen, mouse reporting (without it the wheel scrolls xterm's own scrollback and never
// reaches Pi), focus events, application cursor keys, cursor visibility, autowrap, bracketed paste.
const ALT_SCREEN_MODES = [47, 1047, 1049];
const REPLAYED_MODES = new Set([...ALT_SCREEN_MODES, 1, 7, 25, 1000, 1002, 1003, 1004, 1005, 1006, 1015, 2004]);
const PRIVATE_MODE_PATTERN = /\x1b\[\?([\d;]+)([hl])/g;

/** Apply every tracked `CSI ? Pm h/l` in `text` to `modes` (mode -> enabled). */
export function trackTerminalModes(modes: Map<number, boolean>, text: string): void {
  for (const [, params, action] of text.matchAll(PRIVATE_MODE_PATTERN)) {
    for (const param of params.split(";")) {
      const mode = Number(param);
      if (REPLAYED_MODES.has(mode)) modes.set(mode, action === "h");
    }
  }
}

/** Escape sequences that put a fresh xterm into `modes`; the alternate screen goes first so the replay draws into it. */
export function terminalModePreamble(modes: Map<number, boolean>): string {
  const ordered = [...modes.entries()].sort(([a], [b]) => Number(!ALT_SCREEN_MODES.includes(a)) - Number(!ALT_SCREEN_MODES.includes(b)));
  return ordered.map(([mode, enabled]) => `\x1b[?${mode}${enabled ? "h" : "l"}`).join("");
}

const OSC_END = /[\x07\x1b]/g;

/**
 * Index just past the OSC string whose payload continues at `from`, or -1 while it is still
 * arriving. BEL ends it; so does any ESC (ST is `ESC \`), which is left for the text after it.
 */
function oscEnd(text: string, from: number): number {
  OSC_END.lastIndex = from;
  const end = OSC_END.exec(text);
  return end == null ? -1 : end.index + Number(end[0] === "\x07");
}

/**
 * Index at which to trim a replay buffer so it keeps at most `max` chars without splitting an
 * escape sequence (a split one would be lost from the mode state and replayed as stray text).
 * An OSC string the trim lands in goes whole: an inline image is one, and its tail would replay
 * as up to the whole base64 payload. One still arriving takes the whole buffer (`buffer.length`).
 */
function replayCut(buffer: string, max: number): number {
  let cut = buffer.length - max;
  const osc = buffer.lastIndexOf("\x1b]", cut - 1);
  if (osc >= 0) {
    const end = oscEnd(buffer, osc + 2);
    if (end < 0) return buffer.length;
    cut = Math.max(cut, end);
  }
  const escape = buffer.lastIndexOf("\x1b", cut - 1);
  if (escape >= 0 && escape >= cut - 64) {
    const end = /^\x1b\[[0-?]*[ -/]*[@-~]/.exec(buffer.slice(escape, escape + 96));
    if (end != null && escape + end[0].length > cut) cut = escape + end[0].length;
  }
  return cut;
}

export type PiTerminalServerMessage =
  | { type: "ready"; pid: number }
  | { type: "output"; data: string }
  | { type: "draftReview"; draftReview: DraftReviewUpdate }
  | { type: "exit"; exitCode: number; signal: number }
  | { type: "error"; message: string };

export type PiTerminalClientMessage =
  | { type: "input"; data: string }
  | { type: "resize"; cols: number; rows: number }
  | { type: "ack"; chars: number }
  | { type: "stop" };

export type PiTerminalTarget = {
  path: string;
  line: number;
  startLine?: number;
  side: "RIGHT" | "LEFT";
};

export type PiTerminalRequest = {
  prKey: string;
  session: string;
  context?: string;
  headSha?: string;
  target?: PiTerminalTarget;
};

export type PiTerminalPeer = {
  send: (message: PiTerminalServerMessage) => void;
  close: (code?: number, reason?: string) => void;
  onMessage: (listener: (message: string) => void) => void;
  onClose: (listener: () => void) => void;
};

type TerminalProcess = Pick<IPty, "kill" | "pause" | "pid" | "resize" | "resume" | "write"> & {
  onData: IPty["onData"];
  onExit: IPty["onExit"];
};

type TerminalSession = {
  key: string;
  pid: number;
  exitObserved: boolean;
  signalGroup?: (signal: NodeJS.Signals | 0) => void;
  headSha?: string;
  stopped: boolean;
  exited: Promise<void>;
  process: TerminalProcess;
  peers: Set<PiTerminalPeer>;
  buffer: string;
  idleTimer: NodeJS.Timeout | null;
  lastActivityAt: number;
  paused: boolean;
  unackedChars: Map<PiTerminalPeer, number>;
  /**
   * Each attached view's last reported size, least to most recently active. One pty has one size,
   * so the view being used must own it: otherwise a view that resized last (another tab, or one
   * since closed) leaves this one drawing Pi's layout for the wrong grid, clipped or with dead rows.
   */
  peerSizes: Map<PiTerminalPeer, TerminalSize>;
  size: TerminalSize;
  /** Terminal modes in effect at the start of `buffer`, i.e. set by output already trimmed from it. */
  bufferModes: Map<number, boolean>;
  /** The trim dropped the start of an OSC string that is still arriving: `buffer` skips the rest of it. */
  bufferInOsc: boolean;
};

type TerminalSize = { cols: number; rows: number };

/**
 * A terminal that is not about a pull request (e.g. the inbox assistant): its own working directory,
 * extension and system prompt, and none of the PR review workspace environment or guidance.
 */
export type PiTerminalProfile = { cwd: string; extensionPath?: string; systemPrompt: string; args?: string[] };

export type PiTerminalManagerDeps = {
  cwdForPr: (prKey: string) => string | null;
  /** A non-PR terminal for this key, if it names one; otherwise the key is a PR (`cwdForPr`). */
  profileFor?: (prKey: string) => PiTerminalProfile | undefined;
  headShaForPr?: (prKey: string) => string | null;
  getDraftReview?: (prKey: string) => Promise<DraftReview | null>;
  /**
   * A saved Pi session file a new (empty) terminal session starts as a fork of, e.g. a review pass;
   * the source is never written. Throwing refuses the session.
   */
  forkSourceFor?: (prKey: string, session: string) => string | null;
  /** Sessions that keep the model and thinking level recorded in their session (forks of a pass). */
  keepsSessionModel?: (prKey: string, session: string) => boolean;
  logger?: {
    error: (scope: string, message: string, data?: Record<string, unknown>) => void;
    info: (scope: string, message: string, data?: Record<string, unknown>) => void;
  };
  apiUrl?: string;
  extensionPath?: string;
  piCommand?: string;
  sessionRoot?: string;
  idleTimeoutMs?: number;
  maxSessions?: number;
  processExitTimeoutMs?: number;
  signalProcessGroup?: (pgid: number, signal: NodeJS.Signals | 0) => void;
  spawn?: (command: string, args: string[], options: { cols: number; cwd: string; env: NodeJS.ProcessEnv; name: string; rows: number }) => TerminalProcess;
};

function safe(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "unknown";
}

/** Where a PR's terminal sessions are stored under the terminal session root. */
export function terminalSessionsDirFor(sessionRoot: string, prKey: string): string {
  return resolve(sessionRoot, safe(prKey));
}

/**
 * Terminal sessions that run in Herdr are stored apart from the browser's, under this prefix, and the
 * browser terminal refuses it: a pty here and a Herdr terminal can never resume the same session file.
 */
export const HERDR_SESSION_PREFIX = "herdr-";
const isHerdrSession = (session: string): boolean => safe(session).startsWith(HERDR_SESSION_PREFIX);

/** A terminal session's Pi command line; `env` and `unset` are its changes to the environment it starts in. */
type PiTerminalLaunch = { cwd: string; sessionDir: string; args: string[]; env: Record<string, string>; unset: string[] };
export type HerdrPiLaunch = PiTerminalLaunch & { command: string };

export const defaultTerminalSessionRoot = (): string => resolve(reviewSessionRoot(), "terminal-sessions");

function boundedDimension(value: unknown, fallback: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(2, Math.min(max, Math.round(value)));
}

/** Parse and validate a browser terminal connection URL. */
export function parsePiTerminalRequest(url: string, host = "127.0.0.1"): PiTerminalRequest | null {
  const parsed = new URL(url, `http://${host}`);
  if (parsed.pathname !== "/api/pi/terminal") return null;
  const prKey = parsed.searchParams.get("prKey")?.trim() ?? "";
  const session = parsed.searchParams.get("session")?.trim() || "main";
  const context = parsed.searchParams.get("context")?.trim() || undefined;
  const headSha = parsed.searchParams.get("headSha")?.trim() || undefined;
  const path = parsed.searchParams.get("path")?.trim() || undefined;
  const line = Number.parseInt(parsed.searchParams.get("line") ?? "", 10);
  const startLine = Number.parseInt(parsed.searchParams.get("startLine") ?? "", 10);
  const side = parsed.searchParams.get("side");
  if (prKey.length === 0 || prKey.length > 300 || !/^[a-zA-Z0-9._:/#-]+$/.test(prKey) || prKey.split(/[/:#]/).includes("..")) return null;
  if (session.length > 160 || !/^[a-zA-Z0-9._:-]+$/.test(session)) return null;
  if (context != null && (context.length > MAX_TERMINAL_CONTEXT_CHARS || context.includes("\0"))) return null;
  if (headSha != null && !/^[a-fA-F0-9]{7,64}$/.test(headSha)) return null;
  if (path != null && (path.length > 1_000 || path.includes("\0"))) return null;
  if (path != null && (!Number.isInteger(line) || line < 1 || (side !== "RIGHT" && side !== "LEFT"))) return null;
  if (path == null && (Number.isInteger(line) || Number.isInteger(startLine) || side != null)) return null;
  if (Number.isInteger(startLine) && (startLine < 1 || startLine > line)) return null;
  const target = path == null ? undefined : { path, line, ...(Number.isInteger(startLine) ? { startLine } : {}), side: side as "RIGHT" | "LEFT" };
  return { prKey, session, ...(context == null ? {} : { context }), ...(headSha == null ? {} : { headSha }), ...(target == null ? {} : { target }) };
}

/** Decode a bounded terminal input or resize message. */
export function parsePiTerminalClientMessage(raw: string): PiTerminalClientMessage | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed == null || !("type" in parsed)) return null;
  if (parsed.type === "input" && "data" in parsed && typeof parsed.data === "string") {
    return parsed.data.length <= 64_000 ? { type: "input", data: parsed.data } : null;
  }
  if (parsed.type === "resize" && "cols" in parsed && "rows" in parsed) {
    return {
      type: "resize",
      cols: boundedDimension(parsed.cols, DEFAULT_COLS, 1_000),
      rows: boundedDimension(parsed.rows, DEFAULT_ROWS, 500),
    };
  }
  if (parsed.type === "ack" && "chars" in parsed && typeof parsed.chars === "number" && Number.isInteger(parsed.chars) && parsed.chars > 0) {
    return { type: "ack", chars: Math.min(parsed.chars, 1_000_000_000) };
  }
  return parsed.type === "stop" ? { type: "stop" } : null;
}

/** Own persistent interactive Pi processes and attach browser terminal peers. */
export function createPiTerminalManager(deps: PiTerminalManagerDeps) {
  const sessions = new Map<string, Promise<TerminalSession>>();
  const generations = new Map<string, number>();
  const disposals = new Map<string, Promise<void>>();
  const deletions = new Map<string, Promise<void>>();
  // Keep failed cleanup independent of session/disposal promise eviction. A retry must never
  // forget an unverified process group merely because the PTY leader already exited.
  const terminationFailures = new Map<string, { session: TerminalSession; error: Error; signal?: string; reported?: boolean }>();
  /** Open pages of each PR, with or without a terminal here: they need the drafts Pi and other pages write. */
  const draftWatchers = new Map<PiTerminalPeer, string>();
  const sessionRoot = deps.sessionRoot ?? defaultTerminalSessionRoot();
  const idleTimeoutMs = deps.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  const maxSessions = deps.maxSessions ?? DEFAULT_MAX_SESSIONS;
  const processExitTimeoutMs = deps.processExitTimeoutMs ?? PROCESS_EXIT_TIMEOUT_MS;

  /** Pause the pty while the slowest attached browser is too far behind; resume once it catches up. */
  function updateFlowControl(session: TerminalSession): void {
    const maxUnacked = Math.max(0, ...session.unackedChars.values());
    if (!session.paused && maxUnacked > FLOW_PAUSE_CHARS) {
      session.paused = true;
      session.process.pause();
    } else if (session.paused && maxUnacked < FLOW_RESUME_CHARS) {
      session.paused = false;
      session.process.resume();
    }
  }

  function clearFailure(session: TerminalSession): void {
    if (terminationFailures.get(session.key)?.session === session) terminationFailures.delete(session.key);
  }

  function recordSignalFailure(session: TerminalSession, signal: string, cause: unknown): void {
    const detail = cause instanceof Error ? cause.message : String(cause);
    const error = new Error(`Pi terminal ${session.pid} cleanup failed (${signal}: ${detail}); checkout replacement is unsafe until its exit is verified.`, { cause });
    terminationFailures.set(session.key, { session, error, signal, reported: true });
    const [prKey, name] = session.key.split("\0");
    deps.logger?.error("pi-terminal", "terminal signal failed", { prKey, session: name, pid: session.pid, pgid: session.signalGroup == null ? undefined : session.pid, signal, error: detail });
    for (const peer of session.peers) peer.send({ type: "error", message: error.message });
  }

  function groupExitFailure(session: TerminalSession): Error | undefined {
    if (!session.exitObserved) return new Error(`Pi terminal ${session.pid} has not exited; checkout replacement is unsafe.`);
    if (session.signalGroup == null) return undefined;
    try { session.signalGroup(0); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return undefined;
      return new Error(`Cannot verify exit of Pi terminal process group ${session.pid}: ${error instanceof Error ? error.message : String(error)}; checkout replacement is unsafe.`, { cause: error });
    }
    return new Error(`Pi terminal process group ${session.pid} has not exited; checkout replacement is unsafe.`);
  }

  function cleanupFailure(session: TerminalSession): Error | undefined {
    const failure = terminationFailures.get(session.key);
    if (failure?.session !== session) return undefined;
    if (groupExitFailure(session) == null) { clearFailure(session); return undefined; }
    return failure.error;
  }

  function stopSession(session: TerminalSession, reason: string): void {
    const previousFailure = terminationFailures.get(session.key);
    const retryDeniedStop = !session.exitObserved && previousFailure?.session === session && previousFailure.signal === "SIGTERM";
    if (session.stopped && !retryDeniedStop) return;
    session.stopped = true;
    if (retryDeniedStop) clearFailure(session);
    if (session.idleTimer != null) clearTimeout(session.idleTimer);
    const peers = [...session.peers];
    // Auth launchers may ignore SIGHUP; SIGTERM lets them forward shutdown to Pi.
    try { session.process.kill("SIGTERM"); } catch (error) { recordSignalFailure(session, "SIGTERM", error); }
    const failed = terminationFailures.get(session.key)?.session === session;
    for (const peer of peers) peer.close(failed ? 1011 : 1001, failed ? "Terminal cleanup failed" : reason);
    session.peers.clear();
  }

  function scheduleIdleStop(session: TerminalSession): void {
    if (session.idleTimer != null) clearTimeout(session.idleTimer);
    if (session.stopped || session.peers.size > 0) return;
    session.idleTimer = setTimeout(() => stopSession(session, "Terminal stopped after being inactive"), idleTimeoutMs);
  }

  async function enforceSessionLimit(startingKey: string): Promise<void> {
    const others = new Map([...sessions.entries()].filter(([key]) => key !== startingKey));
    for (const [key, failure] of terminationFailures) {
      if (key !== startingKey && !others.has(key)) others.set(key, Promise.resolve(failure.session));
    }
    if (others.size < maxSessions) return;
    const settled = await Promise.all([...others].map(async ([key, session]) => [key, await session] as const));
    const candidate = settled.filter(([, session]) => session.peers.size === 0).sort((a, b) => a[1].lastActivityAt - b[1].lastActivityAt)[0];
    if (candidate == null) throw new Error(`Pi Review already has ${maxSessions} active terminals. Collapse or stop one before opening another.`);
    await stopSessions([Promise.resolve(candidate[1])], "Terminal stopped to enforce the session limit");
  }

  function cwdFor(prKey: string): string | null {
    return deps.profileFor?.(prKey)?.cwd ?? deps.cwdForPr(prKey);
  }

  async function launchFor(request: PiTerminalRequest, storedAs = request.session): Promise<PiTerminalLaunch> {
    const profile = deps.profileFor?.(request.prKey);
    const cwd = cwdFor(request.prKey);
    if (cwd == null) throw new Error("Open this pull request before starting its terminal.");
    const sessionDir = resolve(terminalSessionsDirFor(sessionRoot, request.prKey), safe(storedAs));
    await mkdir(sessionDir, { recursive: true });
    if (profile) await mkdir(cwd, { recursive: true });
    const env: Record<string, string> = {
      ...(profile ? {} : reviewWorkspaceEnvironment({ prKey: request.prKey, root: cwd, headSha: request.headSha, scope: request.session, target: request.target })),
      ...(deps.apiUrl == null ? {} : { PI_REVIEW_API_URL: deps.apiUrl }),
      PI_REVIEW_PR_KEY: request.prKey,
      ...(request.headSha == null ? {} : { PI_REVIEW_HEAD_SHA: request.headSha }),
      ...(request.target == null ? {} : { PI_REVIEW_TARGET: JSON.stringify(request.target) }),
    };
    // Another Pi's session, or a stale head or target, may be inherited from the starting environment.
    const unset = ["PI_SESSION_FILE", "PI_SESSION_ID", "PI_REVIEW_HEAD_SHA", "PI_REVIEW_TARGET"].filter((name) => !(name in env));
    // Fork only into an empty terminal session; afterwards the terminal continues its own fork.
    const started = (await readdir(sessionDir)).some(name => name.endsWith(".jsonl"));
    const forkSource = started ? null : deps.forkSourceFor?.(request.prKey, request.session) ?? null;
    const resume = forkSource != null ? ["--fork", forkSource] : ["--continue"];
    // A forked conversation keeps the model and thinking level its session recorded (e.g. the pass's
    // own model); every other terminal pins Pi Review's configured ones.
    const ownModel = deps.keepsSessionModel?.(request.prKey, request.session) === true;
    // --approve: opening a PR's terminal is the reviewer's trust decision, so the checkout's
    // project-local .pi resources load without Pi stopping at its trust prompt (or warning).
    const args = ["--session-dir", sessionDir, ...resume, "--name", `Pi Review · ${request.session}`, "--approve", ...(ownModel ? [] : piModelArgs(cwd))];
    const thinkingLevel = readPiReviewLocalConfig().thinkingLevel;
    if (thinkingLevel && !ownModel) args.push("--thinking", thinkingLevel);
    const extensionPath = profile ? profile.extensionPath : deps.extensionPath;
    if (extensionPath != null) args.push("--extension", extensionPath);
    if (profile?.args) args.push(...profile.args);
    args.push("--append-system-prompt", [profile ? profile.systemPrompt : ghstackWorkspaceInstructions(request.prKey), request.context].filter(Boolean).join("\n\n"));
    return { cwd, sessionDir, args, env, unset };
  }

  async function createSession(request: PiTerminalRequest, generation: number): Promise<TerminalSession> {
    const key = `${request.prKey}\0${request.session}`;
    const { cwd, args, env: added, unset } = await launchFor(request);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...added,
      TERM: "xterm-256color",
      COLORTERM: "truecolor",
      // The view is xterm.js, whose image addon draws iTerm2 inline images; without this Pi picks a
      // protocol from the server's own terminal (TERM_PROGRAM and friends) and sends images xterm drops.
      PI_IMAGE_PROTOCOL: "iterm2",
    };
    for (const name of unset) delete env[name];
    const launch = piLaunch(args, { ...env, ...(deps.piCommand == null ? {} : { PI_REVIEW_PI_COMMAND: deps.piCommand }) });
    const options = { cwd, cols: DEFAULT_COLS, rows: DEFAULT_ROWS, env: launch.env, name: "xterm-256color" };
    const spawn = deps.spawn ?? (await import("node-pty")).spawn;
    if ((generations.get(request.prKey) ?? 0) !== generation || cwdFor(request.prKey) !== cwd || deletions.has(key)) throw new Error("Pull request terminal invalidated.");
    const processHandle = spawn(launch.command, launch.args, options);
    const signalProcessGroup = deps.signalProcessGroup ?? (deps.spawn == null && process.platform !== "win32" ? (pgid: number, signal: NodeJS.Signals | 0) => { process.kill(-pgid, signal); } : undefined);
    const pgid = processHandle.pid;
    const signalGroup = signalProcessGroup == null ? undefined : (signal: NodeJS.Signals | 0) => {
      if (!Number.isInteger(pgid) || pgid <= 1) throw new Error(`Invalid terminal process group ${pgid}`);
      signalProcessGroup(pgid, signal);
    };
    let resolveExit!: () => void;
    const exited = new Promise<void>((resolve) => { resolveExit = resolve; });
    const terminalSession: TerminalSession = { key, pid: pgid, exitObserved: false, signalGroup, exited, headSha: request.headSha, stopped: false, process: processHandle, peers: new Set(), buffer: "", idleTimer: null, lastActivityAt: Date.now(), paused: false, unackedChars: new Map(), peerSizes: new Map(), size: { cols: DEFAULT_COLS, rows: DEFAULT_ROWS }, bufferModes: new Map(), bufferInOsc: false };
    if (signalGroup != null) {
      processHandle.kill = (signal = "SIGTERM") => {
        // After reaping, the numeric PGID can be reused. Only read-only probes are safe then.
        if (terminalSession.exitObserved) return;
        try { signalGroup(signal as NodeJS.Signals); } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
        }
      };
    }
    processHandle.onData((data) => {
      terminalSession.lastActivityAt = Date.now();
      // The replay buffer skips the rest of an OSC string whose start it already dropped.
      const from = terminalSession.bufferInOsc ? oscEnd(data, 0) : 0;
      terminalSession.bufferInOsc = from < 0;
      if (from >= 0) terminalSession.buffer = `${terminalSession.buffer}${data.slice(from)}`;
      if (terminalSession.buffer.length > MAX_BUFFER_CHARS) {
        const cut = replayCut(terminalSession.buffer, MAX_BUFFER_CHARS);
        terminalSession.bufferInOsc = cut === terminalSession.buffer.length;
        trackTerminalModes(terminalSession.bufferModes, terminalSession.buffer.slice(0, cut));
        terminalSession.buffer = terminalSession.buffer.slice(cut);
      }
      for (const peer of terminalSession.peers) {
        peer.send({ type: "output", data });
        terminalSession.unackedChars.set(peer, (terminalSession.unackedChars.get(peer) ?? 0) + data.length);
      }
      updateFlowControl(terminalSession);
    });
    processHandle.onExit(({ exitCode, signal }) => {
      if (terminalSession.exitObserved) return;
      terminalSession.stopped = true;
      terminalSession.exitObserved = true;
      const failure = groupExitFailure(terminalSession);
      if (failure == null) clearFailure(terminalSession);
      else if (terminationFailures.get(key)?.session !== terminalSession) terminationFailures.set(key, { session: terminalSession, error: failure, signal: "0" });
      resolveExit();
      for (const peer of terminalSession.peers) peer.send({ type: "exit", exitCode, signal: signal ?? 0 });
      terminalSession.peers.clear();
      if (terminalSession.idleTimer != null) clearTimeout(terminalSession.idleTimer);
      const sessionPromise = sessions.get(key);
      if (sessionPromise != null) void sessionPromise.then((current) => {
        if (current === terminalSession && sessions.get(key) === sessionPromise) sessions.delete(key);
      }).catch(() => undefined);
      deps.logger?.info("pi-terminal", "process exited", { prKey: request.prKey, session: request.session, pid: pgid, exitCode, signal, cleanupVerified: terminationFailures.get(key)?.session !== terminalSession });
    });
    deps.logger?.info("pi-terminal", "process started", { prKey: request.prKey, session: request.session, cwd, command: launch.command, pid: processHandle.pid });
    return terminalSession;
  }

  /** The request at the PR's registered head; refuses a page that still shows another revision. */
  function atCurrentHead(request: PiTerminalRequest): PiTerminalRequest {
    const headSha = deps.headShaForPr?.(request.prKey);
    if (cwdFor(request.prKey) == null) throw new Error("Open this pull request before starting its terminal.");
    if (headSha != null && request.headSha != null && headSha !== request.headSha) throw new Error("Pull request terminal revision is stale.");
    return { ...request, headSha: headSha ?? request.headSha };
  }

  /** The same Pi, on its own session, for a terminal Herdr runs instead of this server. */
  async function herdrLaunch(request: PiTerminalRequest): Promise<HerdrPiLaunch> {
    if (disposals.has(request.prKey)) throw new Error("Pull request terminal is being disposed.");
    const generation = generations.get(request.prKey) ?? 0;
    const spec = await launchFor(atCurrentHead(request), `${HERDR_SESSION_PREFIX}${request.session}`);
    if ((generations.get(request.prKey) ?? 0) !== generation) throw new Error("Pull request terminal invalidated.");
    const { command, args } = piLaunch(spec.args, { ...process.env, ...(deps.piCommand == null ? {} : { PI_REVIEW_PI_COMMAND: deps.piCommand }) });
    return { ...spec, command, args };
  }

  async function getSession(request: PiTerminalRequest): Promise<TerminalSession> {
    if (isHerdrSession(request.session)) throw new Error("This session belongs to a Herdr terminal.");
    if (disposals.has(request.prKey)) throw new Error("Pull request terminal is being disposed.");
    const key = `${request.prKey}\0${request.session}`;
    if (deletions.has(key)) throw new Error("Pull request terminal is being deleted.");
    const generation = generations.get(request.prKey) ?? 0;
    request = atCurrentHead(request);
    const failed = [...terminationFailures.values()].filter(({ session }) => session.key.startsWith(`${request.prKey}\0`));
    if (failed.length > 0) await stopSessions(failed.map(({ session }) => Promise.resolve(session)), "Previous terminal cleanup");
    if ((generations.get(request.prKey) ?? 0) !== generation || disposals.has(request.prKey) || deletions.has(key)) throw new Error("Pull request terminal invalidated.");
    const existing = sessions.get(key);
    const created = (async () => {
      if (existing != null) {
        const session = await existing;
        if (!session.stopped && (request.headSha == null || session.headSha === request.headSha)) return session;
        await stopSessions([existing], "Pull request revision changed");
      } else {
        // The startup promise already occupies a slot; exclude it from limit enforcement.
        await enforceSessionLimit(key);
      }
      if ((generations.get(request.prKey) ?? 0) !== generation) throw new Error("Pull request terminal invalidated.");
      return createSession(request, generation);
    })();
    sessions.set(key, created);
    try {
      return await created;
    } catch (error) {
      if (sessions.get(key) === created) sessions.delete(key);
      throw error;
    }
  }

  function applySize(session: TerminalSession, size: TerminalSize): void {
    if (session.size.cols === size.cols && session.size.rows === size.rows) return;
    session.size = size;
    session.process.resize(size.cols, size.rows);
  }

  /** Record `peer` as the most recently active view and size the pty to it. */
  function markActive(session: TerminalSession, peer: PiTerminalPeer, size: TerminalSize): void {
    session.peerSizes.delete(peer);
    session.peerSizes.set(peer, size);
    applySize(session, size);
  }

  async function attach(peer: PiTerminalPeer, request: PiTerminalRequest): Promise<void> {
    const generation = generations.get(request.prKey) ?? 0;
    let attachedSession: TerminalSession | null = null;
    let closed = false;
    peer.onClose(() => {
      closed = true;
      if (attachedSession == null) return;
      attachedSession.peers.delete(peer);
      attachedSession.unackedChars.delete(peer);
      attachedSession.peerSizes.delete(peer);
      const remaining = [...attachedSession.peerSizes.values()].at(-1);
      if (remaining != null && !attachedSession.stopped) applySize(attachedSession, remaining);
      updateFlowControl(attachedSession);
      attachedSession.lastActivityAt = Date.now();
      scheduleIdleStop(attachedSession);
    });
    try {
      const session = await getSession(request);
      if (session.stopped || (generations.get(request.prKey) ?? 0) !== generation) throw new Error("Pull request terminal invalidated.");
      if (closed) {
        scheduleIdleStop(session);
        return;
      }
      attachedSession = session;
      session.peers.add(peer);
      session.lastActivityAt = Date.now();
      if (session.idleTimer != null) clearTimeout(session.idleTimer);
      session.idleTimer = null;
      peer.send({ type: "ready", pid: session.process.pid });
      if (session.buffer.length > 0) {
        // Pi enables the alternate screen and mouse reporting once, at startup; once that output is
        // trimmed, replaying the tail alone leaves a new view with a dead wheel and a stuck "jump to latest".
        const replay = `${terminalModePreamble(session.bufferModes)}${session.buffer}`;
        peer.send({ type: "output", data: replay });
        session.unackedChars.set(peer, replay.length);
        updateFlowControl(session);
      }
      peer.onMessage((raw) => {
        if (session.stopped) return;
        const message = parsePiTerminalClientMessage(raw);
        if (message == null) return;
        session.lastActivityAt = Date.now();
        if (message.type === "input") {
          // Keystrokes, wheel, and clicks come from the view in use: give it the pty size first.
          const size = session.peerSizes.get(peer);
          if (size != null) markActive(session, peer, size);
          session.process.write(message.data);
        } else if (message.type === "resize") markActive(session, peer, { cols: message.cols, rows: message.rows });
        else if (message.type === "ack") {
          session.unackedChars.set(peer, Math.max(0, (session.unackedChars.get(peer) ?? 0) - message.chars));
          updateFlowControl(session);
        } else stopSession(session, "Terminal stopped");
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      deps.logger?.error("pi-terminal", "connection failed", { prKey: request.prKey, session: request.session, error: message });
      peer.send({ type: "error", message });
      peer.close(1011, "Terminal startup failed");
    }
  }

  async function stopSessions(sessionPromises: Promise<TerminalSession>[], reason: string): Promise<void> {
    const settled = await Promise.allSettled(sessionPromises);
    await Promise.all(settled.map(async (result) => {
      if (result.status !== "fulfilled") return;
      const session = result.value;
      stopSession(session, reason);
      const initialFailure = cleanupFailure(session);
      if (initialFailure != null && !session.exitObserved) throw initialFailure;
      // A leader exit or successful signal is not proof that its process group is gone.
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([session.exited, new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`Pi terminal ${session.pid} did not exit; checkout replacement is unsafe.`)), processExitTimeoutMs);
        })]);
        clearTimeout(timer);
        const deadline = performance.now() + processExitTimeoutMs;
        let failure: Error | undefined;
        while ((failure = cleanupFailure(session)) != null) {
          if (performance.now() >= deadline) throw failure;
          // After the leader exits, only probe; never re-signal a possibly reused PGID.
          await new Promise((resolve) => setTimeout(resolve, Math.min(25, Math.max(1, deadline - performance.now()))));
        }
      } catch (error) {
        let failure = terminationFailures.get(session.key);
        if (failure == null || failure.session !== session) {
          failure = { session, error: error instanceof Error ? error : new Error(String(error)) };
          terminationFailures.set(session.key, failure);
        }
        if (!failure.reported) {
          failure.reported = true;
          const [prKey, name] = session.key.split("\0");
          deps.logger?.error("pi-terminal", "terminal cleanup unverified", { prKey, session: name, pid: session.pid, pgid: session.signalGroup == null ? undefined : session.pid, signal: failure.signal, error: failure.error.message });
        }
        throw error;
      } finally {
        clearTimeout(timer);
      }
    }));
  }

  /** Send `peer` the PR's drafts, first as they are now so a reconnecting page catches up, then on every change. */
  async function watchDrafts(peer: PiTerminalPeer, prKey: string): Promise<void> {
    let closed = false;
    peer.onClose(() => { closed = true; draftWatchers.delete(peer); });
    try {
      const draftReview = await deps.getDraftReview?.(prKey);
      if (closed) return;
      draftWatchers.set(peer, prKey);
      peer.send({ type: "draftReview", draftReview: draftReview ?? noDrafts(prKey) });
    } catch (error) {
      deps.logger?.error("pi-terminal", "draft watch failed", { prKey, error: error instanceof Error ? error.message : String(error) });
      peer.close(1011, "Could not read drafts");
    }
  }

  /** Tell the PR's open pages. */
  async function announceDraftReview(prKey: string, draftReview: DraftReviewUpdate): Promise<void> {
    for (const [peer, watched] of draftWatchers) if (watched === prKey) peer.send({ type: "draftReview", draftReview });
  }

  async function broadcastDraftReview(prKey: string, draftReview: DraftReview): Promise<void> {
    await announceDraftReview(prKey, draftReview);
    const matching = [...sessions.entries()].filter(([key]) => key.startsWith(`${prKey}\0`));
    const settled = await Promise.allSettled(matching.map(([, session]) => session));
    for (const result of settled) {
      if (result.status !== "fulfilled") continue;
      for (const peer of result.value.peers) peer.send({ type: "draftReview", draftReview });
    }
  }

  function deleteSession(prKey: string, sessionName: string): Promise<void> {
    if (isHerdrSession(sessionName)) return Promise.reject(new Error("This session belongs to a Herdr terminal; close it there."));
    const key = `${prKey}\0${sessionName}`;
    const existing = deletions.get(key);
    if (existing != null) return existing;
    const failed = terminationFailures.get(key)?.session;
    const pending = sessions.get(key) ?? (failed == null ? undefined : Promise.resolve(failed));
    const deletion = (async () => {
      if (pending != null) await stopSessions([pending], "Terminal deleted");
      if (sessions.get(key) === pending) sessions.delete(key);
      await rm(resolve(terminalSessionsDirFor(sessionRoot, prKey), safe(sessionName)), { recursive: true, force: true });
    })();
    deletions.set(key, deletion);
    void deletion.finally(() => { if (deletions.get(key) === deletion) deletions.delete(key); }).catch(() => undefined);
    return deletion;
  }

  function disposePr(prKey: string): Promise<void> {
    generations.set(prKey, (generations.get(prKey) ?? 0) + 1);
    const existing = disposals.get(prKey);
    if (existing != null) return existing;
    const matching = new Map([...sessions.entries()].filter(([key]) => key.startsWith(`${prKey}\0`)));
    for (const [key, failure] of terminationFailures) {
      if (key.startsWith(`${prKey}\0`) && !matching.has(key)) matching.set(key, Promise.resolve(failure.session));
    }
    for (const key of matching.keys()) sessions.delete(key);
    const disposal = stopSessions([...matching.values()], "Pull request closed");
    disposals.set(prKey, disposal);
    // Only the in-flight request ends here. Unsafe sessions remain in terminationFailures,
    // including live leaders whose denied SIGTERM may be retried by a later request.
    const release = () => { if (disposals.get(prKey) === disposal) disposals.delete(prKey); };
    void disposal.then(release, release);
    return disposal;
  }

  async function dispose(): Promise<void> {
    const keys = new Set([...disposals.keys(), ...[...sessions.keys(), ...terminationFailures.keys(), ...deletions.keys()].map((key) => key.split("\0")[0])]);
    await Promise.all([...keys].map(disposePr));
    await Promise.all(deletions.values());
  }

  function hasLiveSession(prKey: string): boolean {
    return [...sessions.keys()].some((key) => key.startsWith(`${prKey}\0`));
  }

  return { announceDraftReview, attach, broadcastDraftReview, deleteSession, dispose, disposePr, hasLiveSession, herdrLaunch, watchDrafts };
}

export type PiTerminalManager = ReturnType<typeof createPiTerminalManager>;
