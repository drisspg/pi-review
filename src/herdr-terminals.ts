/** Open Pi in a terminal of the Herdr desktop app, for a Pi Review page shown inside Herdr. */

import { execFile } from "node:child_process";
import { readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { promisify } from "node:util";

import { HERDR_SESSION_PREFIX, type HerdrPiLaunch, type PiTerminalRequest } from "./pi-terminal.js";

const LOCK_FILE = "herdr.lock";
/** The label that finds a session's terminal again, also after this server restarts. */
const SESSION_LABEL = "pi-review.session";
const LOCK_HELD = 75;
/** Pi waits this long for its lock, so a momentary probe never refuses it. */
const LOCK_WAIT_SECONDS = 2;
const COMMAND_TIMEOUT_SECONDS = 10;

/** Lock descriptor 9 on file "$1" (flock(2); macOS ships lockf, Linux flock), waiting $2 seconds. */
const TAKE_LOCK = `exec 9>>"$1" || exit 1
if command -v flock >/dev/null 2>&1; then flock -E ${LOCK_HELD} -w "$2" 9; else lockf -s -t "$2" 9; fi`;

/**
 * Pi inherits the locked descriptor and holds it until it exits, however it exits. The kernel, not our
 * bookkeeping, is what keeps a second Pi off the session file.
 */
const RUN_LOCKED = `${TAKE_LOCK} || { echo "This Pi session is already open in another terminal."; exit ${LOCK_HELD}; }
shift 2
cd "$1" || exit 1
shift
exec "$@"`;

export function herdrArgv({ cwd, sessionDir, command, args, env, unset }: HerdrPiLaunch): string[] {
  return ["/bin/sh", "-c", RUN_LOCKED, "pi-review", join(sessionDir, LOCK_FILE), String(LOCK_WAIT_SECONDS), cwd,
    "env", ...unset.flatMap((name) => ["-u", name]), ...Object.entries(env).map(([name, value]) => `${name}=${value}`), command, ...args];
}

export type RunCommand = (command: string, args: string[]) => Promise<string>;
export type HerdrTerminalResult = { terminal: string; action: "launched" | "focused" };

export type HerdrTerminalsDeps = {
  launchSpec: (request: PiTerminalRequest) => Promise<HerdrPiLaunch>;
  /** The directory holding one directory per terminal session of the PR. */
  sessionsDir: (prKey: string) => string;
  env?: NodeJS.ProcessEnv;
  run?: RunCommand;
  logger?: { info: (scope: string, message: string, data?: Record<string, unknown>) => void };
};

/** The PR's checkout has to change while Pi is open on it in Herdr. The page offers to close that Pi. */
export class PiOpenInHerdrError extends Error {
  readonly code: "PI_OPEN_IN_HERDR" | "PI_WORKING_IN_HERDR";

  constructor(working: boolean) {
    super("Pi is open in a Herdr terminal on this pull request's checkout, which has to change. Close that Pi first: its conversation is saved, and the next Open Pi continues it."
      + (working ? " Pi is working right now, and closing it stops that work." : ""));
    this.code = working ? "PI_WORKING_IN_HERDR" : "PI_OPEN_IN_HERDR";
  }
}

export type HerdrTerminals = ReturnType<typeof createHerdrTerminals>;

const execFileAsync = promisify(execFile);
const runCommand: RunCommand = async (command, args) => (await execFileAsync(command, args, { timeout: COMMAND_TIMEOUT_SECONDS * 1_000, killSignal: "SIGKILL", maxBuffer: 16 * 1024 * 1024 })).stdout;

export function createHerdrTerminals(deps: HerdrTerminalsDeps) {
  const run = deps.run ?? runCommand;
  const env = deps.env ?? process.env;
  /** One open at a time per session, so a double click focuses what the first click launched. */
  const opening = new Map<string, Promise<unknown>>();

  /** PI_REVIEW_HERDR_BIN holds stand-ins. A test or trial server (custom state) without them needs a Herdr window of its own. */
  function program(name: "herdr-app" | "hc"): string {
    if (env.PI_REVIEW_HERDR_BIN) return resolve(env.PI_REVIEW_HERDR_BIN, name);
    if (env.PI_REVIEW_STATE_PATH == null || (env.HERDR_APP_HOME && env.HC_SESSION)) return name;
    throw new Error("This Pi Review server has a custom PI_REVIEW_STATE_PATH, so it does not touch your Herdr window. Set HERDR_APP_HOME and HC_SESSION to the window it may use.");
  }

  async function ask(name: "herdr-app" | "hc", args: string[]): Promise<string> {
    const path = program(name);
    try {
      return await run(path, args);
    } catch (error) {
      const { code, killed } = error as { code?: unknown; killed?: boolean };
      if (code === "ENOENT") throw new Error(`Herdr is not installed on this computer (the server cannot find ${path}).`, { cause: error });
      if (killed) throw new Error(`Herdr did not answer within ${COMMAND_TIMEOUT_SECONDS} seconds (${name} ${args[0]}).`, { cause: error });
      throw error;
    }
  }

  /** Herdr reports a refused command as {"error"} on stdout with a nonzero exit. */
  async function herdr(args: string[]): Promise<Record<string, unknown>> {
    let failure: (Error & { stdout?: string; stderr?: string }) | undefined;
    const stdout = await ask("herdr-app", args).catch((error) => { failure = error; return failure?.stdout ?? ""; });
    let reply: Record<string, unknown> | null = null;
    try { reply = JSON.parse(stdout); } catch { /* reported below */ }
    if (typeof reply?.error === "string") throw new Error(reply.error);
    if (failure != null || reply == null) throw new Error(failure?.stderr?.trim() || failure?.message || "Herdr gave no answer");
    return reply;
  }
  const command = (name: string, args: Record<string, unknown>) => herdr(["do", name, JSON.stringify(args)]);

  /** One probe at a time per session: a probe holds the lock for a moment, which a second one would take for Pi. */
  const probes = new Map<string, Promise<boolean>>();
  function lockHeld(sessionDir: string): Promise<boolean> {
    const probe = probes.get(sessionDir) ?? probeLock(sessionDir).finally(() => probes.delete(sessionDir));
    probes.set(sessionDir, probe);
    return probe;
  }

  async function probeLock(sessionDir: string): Promise<boolean> {
    try {
      await run("/bin/sh", ["-c", TAKE_LOCK, "pi-review", join(sessionDir, LOCK_FILE), "0"]);
      return false;
    } catch (error) {
      if ((error as { code?: unknown }).code === LOCK_HELD) return true;
      throw new Error(`Cannot tell whether Pi is open in Herdr: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  }

  async function liveTerminal(sessionDir: string): Promise<{ address: string; working: boolean } | undefined> {
    const { terminals } = JSON.parse(await ask("hc", ["ls", "--json", "--label", `${SESSION_LABEL}=${sessionDir}`])) as { terminals: Array<{ address: string; state: string }> };
    for (const { address, state } of terminals) {
      if (state !== "live") continue;
      // After a crash Herdr restarts a terminal as a plain shell with the same labels; that one no longer runs Pi.
      const { argv, status } = JSON.parse(await ask("hc", ["get", address, "--json"])) as { argv?: string[] | null; status?: { state: string } | null };
      if (argv?.includes(join(sessionDir, LOCK_FILE))) return { address, working: status?.state === "working" };
    }
    return undefined;
  }

  async function focus(terminal: string): Promise<void> {
    // Closing a pane ends its terminal, but a parked terminal runs without one: give it a pane again.
    await command("pane.focus", { terminal }).catch(() => command("terminal.keep", { terminal, place: "right" }));
  }

  /** Beside the page's own pane when it knows it, else beside the focused pane: the click came from that tab. */
  async function split(argv: string[], pane: string | undefined): Promise<string> {
    const local = (id: unknown) => {
      if (typeof id === "string" && id.includes("/")) throw new Error(`This Herdr space is on ${id.split("/")[0]}; Pi Review runs here. Open it in a space on this computer.`);
    };
    if (pane != null) {
      local(pane);
      try {
        return String((await command("pane.split", { direction: "right", pane, argv })).terminal);
      } catch (error) {
        // The page moved to another pane since it was given this id; anything else may have launched Pi.
        if (!(error instanceof Error) || !error.message.startsWith("no pane")) throw error;
      }
    }
    local((await herdr(["status"])).tab);
    return String((await command("terminal.open", { place: "right", argv })).terminal);
  }

  async function launchOrFocus(request: PiTerminalRequest, pane: string | undefined): Promise<HerdrTerminalResult> {
    const spec = await deps.launchSpec(request);
    const existing = await liveTerminal(spec.sessionDir);
    if (existing != null) {
      await focus(existing.address);
      return { terminal: existing.address, action: "focused" };
    }
    if (await lockHeld(spec.sessionDir)) throw new Error("Pi already has this conversation open in a terminal Herdr does not list. Close that terminal first.");
    const terminal = await split(herdrArgv(spec), pane);
    await ask("hc", ["label", terminal, `${SESSION_LABEL}=${spec.sessionDir}`]);
    deps.logger?.info("herdr", "terminal launched", { prKey: request.prKey, session: request.session, terminal });
    return { terminal, action: "launched" };
  }

  function open(request: PiTerminalRequest, pane?: string): Promise<HerdrTerminalResult> {
    const key = `${request.prKey}\0${request.session}`;
    const pending = (opening.get(key) ?? Promise.resolve()).catch(() => undefined).then(() => launchOrFocus(request, pane));
    opening.set(key, pending);
    void pending.finally(() => { if (opening.get(key) === pending) opening.delete(key); }).catch(() => undefined);
    return pending;
  }

  /** The PR's sessions that Pi has open in Herdr. Starts no process for a PR never opened there. */
  async function openSessions(prKey: string): Promise<string[]> {
    const root = deps.sessionsDir(prKey);
    const dirs = (await readdir(root).catch(() => [])).filter((name) => name.startsWith(HERDR_SESSION_PREFIX)).map((name) => join(root, name));
    const held = await Promise.all(dirs.map(lockHeld));
    return dirs.filter((_dir, index) => held[index]);
  }

  /** Whether Pi is (or is about to be) open in Herdr on this PR's checkout. */
  async function inUse(prKey: string): Promise<boolean> {
    const isOpening = () => [...opening.keys()].some((key) => key.startsWith(`${prKey}\0`));
    if (isOpening()) return true;
    const open = await openSessions(prKey);
    // A click may have started Pi while the locks were read.
    return open.length > 0 || isOpening();
  }

  async function requireClosed(prKey: string): Promise<void> {
    if (!await inUse(prKey)) return;
    // Only the wording depends on this, so a Herdr that does not answer still gives the refusal.
    const terminals = await Promise.all((await openSessions(prKey)).map(liveTerminal)).catch(() => []);
    throw new PiOpenInHerdrError(terminals.some((terminal) => terminal?.working));
  }

  /** End the PR's Pi in Herdr and wait until it is gone. `whileWorking`: the person was told that it is working. */
  async function close(prKey: string, whileWorking: boolean): Promise<void> {
    for (const sessionDir of await openSessions(prKey)) {
      const terminal = await liveTerminal(sessionDir);
      if (terminal == null) throw new Error("Herdr does not list the terminal this Pi runs in, so Pi Review cannot close it. Close it yourself, then open the pull request again.");
      if (terminal.working && !whileWorking) throw new PiOpenInHerdrError(true);
      await ask("hc", ["kill", terminal.address]);
      for (const deadline = Date.now() + COMMAND_TIMEOUT_SECONDS * 1_000; await lockHeld(sessionDir); await setTimeout(100)) {
        if (Date.now() > deadline) throw new Error("Pi's terminal was closed, but something it started still runs. Stop that, then open the pull request again.");
      }
      deps.logger?.info("herdr", "terminal closed", { prKey, terminal: terminal.address });
    }
  }

  return { close, inUse, open, requireClosed };
}
