import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";

import { createHerdrTerminals, herdrArgv, type RunCommand } from "../../src/herdr-terminals.js";
import type { HerdrPiLaunch, PiTerminalRequest } from "../../src/pi-terminal.js";

const run = promisify(execFile);
const pr = (number: number): PiTerminalRequest => ({ prKey: `github.com/org/repo#${number}`, session: "main", headSha: "abc1234" });

/** A Herdr with real labels and placement but no real terminals; locks use the real shell unless `locked`. */
async function fixture(t: TestContext, answers: Record<string, (args: Record<string, unknown>) => Record<string, unknown>> = {}) {
  const root = await mkdtemp(join(tmpdir(), "pi-review-herdr-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sessionsDir = (prKey: string) => join(root, prKey.replace(/\W+/g, "-"));
  const labels = new Map<string, string>();
  const commands: Array<[string, Record<string, unknown>]> = [];
  const argvs = new Map<string, unknown>();
  const state = { locked: false, status: "idle", probes: 0, duringProbe: async () => {} };
  const fakeRun: RunCommand = async (command, args) => {
    await new Promise((resolve) => setImmediate(resolve));
    if (command === "hc" && args[0] === "label") { const [label, value] = args[2].split("="); assert.equal(label, "pi-review.session"); labels.set(args[1], value); return "{}"; }
    if (command === "hc" && args[0] === "get") return JSON.stringify({ address: args[1], argv: argvs.get(args[1]), status: { state: state.status } });
    if (command === "hc" && args[0] === "kill") { commands.push(["kill", { terminal: args[1] }]); labels.delete(args[1]); state.locked = false; return "{}"; }
    if (command === "hc") return JSON.stringify({ terminals: [...labels].filter(([, value]) => args.at(-1) === `pi-review.session=${value}`).map(([address]) => ({ address, state: "live" })) });
    if (command === "/bin/sh") { state.probes++; await state.duringProbe(); if (state.locked) throw Object.assign(new Error("held"), { code: 75 }); return ""; }
    const [name, input] = args[0] === "status" ? ["status", {}] : [args[1], JSON.parse(args[2])];
    if (name !== "status") commands.push([name, input]);
    const reply = answers[name]?.(input) ?? (name === "status" ? { tab: "tb1" } : { pane: "p-new", terminal: `t${commands.length}` });
    if (reply.error != null) throw Object.assign(new Error("exit 1"), { code: 1, stdout: JSON.stringify(reply) });
    if (input.argv != null) argvs.set(String(reply.terminal), input.argv);
    return JSON.stringify(reply);
  };
  const launchSpec = async (request: PiTerminalRequest): Promise<HerdrPiLaunch> => {
    const sessionDir = join(sessionsDir(request.prKey), `herdr-${request.session}`);
    await mkdir(sessionDir, { recursive: true });
    return { cwd: root, sessionDir, command: "pi", args: ["--continue"], env: { PI_REVIEW_PR_KEY: request.prKey }, unset: ["PI_SESSION_ID"] };
  };
  const create = () => createHerdrTerminals({ launchSpec, sessionsDir, env: {}, run: fakeRun });
  return { argvs, commands, create, labels, launchSpec, root, sessionsDir, state };
}

test("Pi opens beside the page's pane, and again only focuses it, also after a server restart", async (t) => {
  const { commands, create } = await fixture(t);
  const terminals = create();
  assert.deepEqual(await Promise.all([terminals.open(pr(1), "p1"), terminals.open(pr(1), "p1")]), [{ terminal: "t1", action: "launched" }, { terminal: "t1", action: "focused" }], "a double click launches once");
  assert.deepEqual(await create().open(pr(1), "p1"), { terminal: "t1", action: "focused" });
  assert.deepEqual(commands.map(([name, { argv: _argv, ...args }]) => [name, args]), [
    ["pane.split", { direction: "right", pane: "p1" }],
    ["pane.focus", { terminal: "t1" }],
    ["pane.focus", { terminal: "t1" }],
  ]);
  const argv = commands[0][1].argv as string[];
  assert.deepEqual(argv.slice(-6), ["env", "-u", "PI_SESSION_ID", "PI_REVIEW_PR_KEY=github.com/org/repo#1", "pi", "--continue"]);
});

test("pull requests open at once each get their own terminal and session", async (t) => {
  const { create, labels } = await fixture(t);
  const terminals = create();
  const opened = await Promise.all([1, 2, 3].map((number) => terminals.open(pr(number), `p${number}`)));
  assert.equal(new Set(opened.map(({ terminal }) => terminal)).size, 3);
  assert.equal(new Set(labels.values()).size, 3);
  assert.deepEqual(await terminals.open(pr(2), "p2"), { terminal: opened[1].terminal, action: "focused" });
});

test("without its pane id, or once that pane is gone, the page opens Pi beside the focused pane", async (t) => {
  const { commands, create } = await fixture(t, { "pane.split": () => ({ error: 'no pane "p1"' }) });
  await create().open(pr(1));
  await create().open(pr(2), "p1");
  assert.deepEqual(commands.map(([name]) => name), ["terminal.open", "pane.split", "terminal.open"]);
});

test("a launch that may have happened is never repeated elsewhere", async (t) => {
  const { commands, create } = await fixture(t, { "pane.split": () => ({ error: "the window did not answer" }) });
  await assert.rejects(create().open(pr(1), "p1"), /did not answer/);
  assert.deepEqual(commands.map(([name]) => name), ["pane.split"]);
});

test("Pi running where Herdr cannot find it is not started again", async (t) => {
  const { commands, create, state } = await fixture(t);
  state.locked = true;
  await assert.rejects(create().open(pr(1), "p1"), /already has this conversation open/);
  assert.deepEqual(commands, []);
});

test("a space on another machine is refused, since the checkout is here", async (t) => {
  const { commands, create } = await fixture(t, { status: () => ({ tab: "gb200/tb1" }) });
  await assert.rejects(create().open(pr(1)), /on gb200/);
  await assert.rejects(create().open(pr(1), "gb200/p1"), /on gb200/);
  assert.deepEqual(commands, []);
});

test("a shell Herdr put where Pi crashed is not mistaken for Pi", async (t) => {
  const { argvs, create } = await fixture(t);
  await create().open(pr(1), "p1");
  argvs.set("t1", ["/bin/zsh", "-l"]);
  assert.deepEqual(await create().open(pr(1), "p1"), { terminal: "t2", action: "launched" });
  assert.deepEqual(await create().open(pr(1), "p1"), { terminal: "t2", action: "focused" });
});

test("a parked terminal gets a pane again", async (t) => {
  const { commands, create } = await fixture(t, { "pane.focus": () => ({ error: "no such pane" }) });
  await create().open(pr(1), "p1");
  assert.deepEqual(await create().open(pr(1), "p1"), { terminal: "t1", action: "focused" });
  assert.deepEqual(commands.at(-1), ["terminal.keep", { terminal: "t1", place: "right" }]);
});

test("a checkout is in use from the click until Pi exits, and an untouched PR runs nothing", async (t) => {
  const { create, state } = await fixture(t);
  const terminals = create();
  assert.equal(await terminals.inUse(pr(1).prKey), false);
  assert.equal(state.probes, 0);
  const opening = terminals.open(pr(1), "p1");
  assert.equal(await terminals.inUse(pr(1).prKey), true);
  assert.equal(await terminals.inUse(pr(2).prKey), false);
  await opening;
  state.locked = true;
  assert.equal(await terminals.inUse(pr(1).prKey), true);
  state.locked = false;
  assert.equal(await terminals.inUse(pr(1).prKey), false);
});

test("a click while the locks are being read still counts as in use", async (t) => {
  const { create, launchSpec, state } = await fixture(t);
  await launchSpec(pr(1));
  const terminals = create();
  state.duringProbe = async () => { state.duringProbe = async () => {}; void terminals.open(pr(1), "p1"); };
  assert.equal(await terminals.inUse(pr(1).prKey), true);
});

test("simultaneous checks do not take each other's probe for a running Pi", async (t) => {
  const { launchSpec, sessionsDir } = await fixture(t);
  await launchSpec(pr(1));
  const terminals = createHerdrTerminals({ launchSpec, sessionsDir });
  for (let round = 0; round < 10; round++) {
    assert.deepEqual(await Promise.all(Array.from({ length: 8 }, () => terminals.inUse(pr(1).prKey))), Array(8).fill(false));
  }
});

test("a Herdr that hangs or is missing is reported in plain words, and soon", async (t) => {
  const { launchSpec, root, sessionsDir } = await fixture(t);
  await writeFile(join(root, "hc"), "#!/bin/sh\nexec sleep 60\n", { mode: 0o755 });
  const openWith = (bin: string) => createHerdrTerminals({ launchSpec, sessionsDir, env: { PI_REVIEW_HERDR_BIN: bin } }).open(pr(1));
  const started = performance.now();
  await assert.rejects(openWith(root), /^Error: Herdr did not answer within 10 seconds \(hc ls\)\.$/);
  assert.ok(performance.now() - started < 30_000);
  await assert.rejects(openWith(join(root, "missing")), /Herdr is not installed on this computer/);
});

test("a server with a state file of its own reaches only a Herdr it was given", async (t) => {
  const { launchSpec, sessionsDir } = await fixture(t);
  const reached = async (env: NodeJS.ProcessEnv) => {
    const commands: string[] = [];
    const run: RunCommand = async (command) => { commands.push(command); throw new Error("stop here"); };
    await assert.rejects(createHerdrTerminals({ launchSpec, sessionsDir, env, run }).open(pr(1)));
    return commands;
  };
  assert.deepEqual(await reached({}), ["hc"]);
  assert.deepEqual(await reached({ PI_REVIEW_STATE_PATH: "/tmp/state.json" }), []);
  // Herdr sets variables of its own in its terminals; half an answer is not a window of the server's own.
  assert.deepEqual(await reached({ PI_REVIEW_STATE_PATH: "/tmp/state.json", HC_SESSION: "test" }), []);
  assert.deepEqual(await reached({ PI_REVIEW_STATE_PATH: "/tmp/state.json", HC_SESSION: "test", HERDR_APP_HOME: "/tmp/home" }), ["hc"]);
  assert.deepEqual(await reached({ PI_REVIEW_STATE_PATH: "/tmp/state.json", PI_REVIEW_HERDR_BIN: "/stand-ins" }), ["/stand-ins/hc"]);
});

test("closing ends only the terminal that runs the PR's Pi, and a working Pi only once that was said", async (t) => {
  const { argvs, commands, create, state } = await fixture(t);
  const terminals = create();
  const key = pr(1).prKey;
  await terminals.requireClosed(key);
  await terminals.close(key, false);
  await terminals.open(pr(1), "p1");
  await terminals.open(pr(2), "p2");
  commands.length = 0;
  state.locked = true;
  await assert.rejects(terminals.requireClosed(key), { code: "PI_OPEN_IN_HERDR" });
  state.status = "working";
  await assert.rejects(terminals.requireClosed(key), { code: "PI_WORKING_IN_HERDR", message: /working right now/ });
  await assert.rejects(terminals.close(key, false), { code: "PI_WORKING_IN_HERDR" }, "it started working after the page was told it was idle");
  const pi = argvs.get("t1");
  argvs.set("t1", ["/bin/zsh", "-l"]);
  await assert.rejects(terminals.close(key, true), /does not list the terminal/);
  assert.deepEqual(commands, []);
  argvs.set("t1", pi);
  await terminals.close(key, true);
  assert.deepEqual(commands, [["kill", { terminal: "t1" }]]);
  await terminals.requireClosed(key);
});

test("the kernel lets one Pi run per session, until it exits, even when it is killed", async (t) => {
  const { launchSpec, root, sessionsDir } = await fixture(t);
  const log = join(root, "ran");
  const spec: HerdrPiLaunch = { ...await launchSpec(pr(1)), command: "/bin/sh", args: ["-c", 'echo "$PI_REVIEW_PR_KEY" >> "$1"; echo up; exec sleep 30', "pi", log] };
  const terminals = createHerdrTerminals({ launchSpec, sessionsDir });
  const [command, ...args] = herdrArgv(spec);
  const first = spawn(command, args, { stdio: ["ignore", "pipe", "inherit"] });
  t.after(() => first.kill("SIGKILL"));
  await once(first.stdout, "data");
  assert.equal(await terminals.inUse(pr(1).prKey), true);
  await assert.rejects(run(command, args), (error: Error & { code?: unknown; stdout?: string }) => error.code === 75 && /already open/.test(error.stdout ?? ""));
  assert.equal(await readFile(log, "utf8"), "github.com/org/repo#1\n", "the second Pi never ran");
  first.kill("SIGKILL");
  await once(first, "exit");
  assert.equal(await terminals.inUse(pr(1).prKey), false);
});
