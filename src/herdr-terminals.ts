/** Open Pi in a terminal of the Herdr desktop app, for a Pi Review page shown inside Herdr. */

import { execFile } from "node:child_process";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

import { HERDR_SESSION_PREFIX, type HerdrPiLaunch, type PiTerminalRequest } from "./pi-terminal.js";

const LOCK_FILE = "herdr.lock";
/** The label that finds a session's terminal again, also after this server restarts. */
const SESSION_LABEL = "pi-review.session";
const LOCK_HELD = 75;
/** Pi waits this long for its lock, so a momentary probe never refuses it. */
const LOCK_WAIT_SECONDS = 2;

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
  run?: RunCommand;
  logger?: { info: (scope: string, message: string, data?: Record<string, unknown>) => void };
};

export type HerdrTerminals = ReturnType<typeof createHerdrTerminals>;

const execFileAsync = promisify(execFile);
const runCommand: RunCommand = async (command, args) => (await execFileAsync(command, args, { timeout: 60_000, maxBuffer: 16 * 1024 * 1024 })).stdout;

export function createHerdrTerminals(deps: HerdrTerminalsDeps) {
  const run = deps.run ?? runCommand;
  /** One open at a time per session, so a double click focuses what the first click launched. */
  const opening = new Map<string, Promise<unknown>>();

  /** Herdr reports a refused command as {"error"} on stdout with a nonzero exit. */
  async function herdr(args: string[]): Promise<Record<string, unknown>> {
    let failure: (Error & { code?: unknown; stdout?: string; stderr?: string }) | undefined;
    const stdout = await run("herdr-app", args).catch((error) => { failure = error; return failure?.stdout ?? ""; });
    if (failure?.code === "ENOENT") throw new Error("Herdr is not installed on this computer (herdr-app is not on the server's PATH).");
    let reply: Record<string, unknown> | null = null;
    try { reply = JSON.parse(stdout); } catch { /* reported below */ }
    if (typeof reply?.error === "string") throw new Error(reply.error);
    if (failure != null || reply == null) throw new Error(failure?.stderr?.trim() || failure?.message || "Herdr gave no answer");
    return reply;
  }
  const command = (name: string, args: Record<string, unknown>) => herdr(["do", name, JSON.stringify(args)]);

  async function lockHeld(sessionDir: string): Promise<boolean> {
    try {
      await run("/bin/sh", ["-c", TAKE_LOCK, "pi-review", join(sessionDir, LOCK_FILE), "0"]);
      return false;
    } catch (error) {
      if ((error as { code?: unknown }).code === LOCK_HELD) return true;
      throw new Error(`Cannot tell whether Pi is open in Herdr: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  }

  async function liveTerminal(sessionDir: string): Promise<string | undefined> {
    const { terminals } = JSON.parse(await run("hc", ["ls", "--json", "--label", `${SESSION_LABEL}=${sessionDir}`])) as { terminals: Array<{ address: string; state: string }> };
    for (const { address, state } of terminals) {
      if (state !== "live") continue;
      // After a crash Herdr restarts a terminal as a plain shell with the same labels; that one no longer runs Pi.
      const { argv } = JSON.parse(await run("hc", ["get", address, "--json"])) as { argv?: string[] | null };
      if (argv?.includes(join(sessionDir, LOCK_FILE))) return address;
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
      await focus(existing);
      return { terminal: existing, action: "focused" };
    }
    if (await lockHeld(spec.sessionDir)) throw new Error("Pi already has this conversation open in a terminal Herdr does not list. Close that terminal first.");
    const terminal = await split(herdrArgv(spec), pane);
    await run("hc", ["label", terminal, `${SESSION_LABEL}=${spec.sessionDir}`]);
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

  /** Whether Pi is (or is about to be) open in Herdr on this PR's checkout. Starts no process for a PR never opened there. */
  async function inUse(prKey: string): Promise<boolean> {
    if ([...opening.keys()].some((key) => key.startsWith(`${prKey}\0`))) return true;
    const root = deps.sessionsDir(prKey);
    const names = await readdir(root).catch(() => []);
    const held = await Promise.all(names.filter((name) => name.startsWith(HERDR_SESSION_PREFIX)).map((name) => lockHeld(join(root, name))));
    return held.includes(true);
  }

  return { inUse, open };
}
