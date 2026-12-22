import assert from "node:assert/strict";
import { SettingsManager } from "@earendil-works/pi-coding-agent";
import { access, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test, { type TestContext } from "node:test";

import { createPiTerminalManager, parsePiTerminalClientMessage, parsePiTerminalRequest, resolvePiTerminalCommand, terminalModePreamble, trackTerminalModes, type PiTerminalPeer, type PiTerminalServerMessage } from "../../src/pi-terminal.js";
import type { DraftReview } from "../../src/types.js";
import { terminalWebSocketUrl } from "../../web/src/lib/terminal-url.js";

// Keep the developer's machine-local launcher/model overrides out of these hermetic tests.
process.env.PI_REVIEW_LOCAL_CONFIG = "/nonexistent/.pi-review.local.json";

class FakeProcess {
  pid = 42;
  writes: string[] = [];
  resizes: Array<[number, number]> = [];
  killed = false;
  killSignals: Array<string | undefined> = [];
  pauses = 0;
  resumes = 0;
  dataListener: (data: string) => void = () => undefined;
  exitListener: (event: { exitCode: number; signal?: number }) => void = () => undefined;

  write(data: string) { this.writes.push(data); }
  resize(cols: number, rows: number) { this.resizes.push([cols, rows]); }
  pause() { this.pauses += 1; }
  resume() { this.resumes += 1; }
  kill(signal?: string) { this.killSignals.push(signal); this.killed = true; this.exitListener({ exitCode: 0 }); }
  onData(listener: (data: string) => void) { this.dataListener = listener; return { dispose() {} }; }
  onExit(listener: (event: { exitCode: number; signal?: number }) => void) { this.exitListener = listener; return { dispose() {} }; }
}

class FakePeer implements PiTerminalPeer {
  messages: PiTerminalServerMessage[] = [];
  closed: [number | undefined, string | undefined] | null = null;
  messageListener: (message: string) => void = () => undefined;
  closeListener: () => void = () => undefined;

  send(message: PiTerminalServerMessage) { this.messages.push(message); }
  close(code?: number, reason?: string) { this.closed = [code, reason]; }
  onMessage(listener: (message: string) => void) { this.messageListener = listener; }
  onClose(listener: () => void) { this.closeListener = listener; }
}

async function failingSignalFixture(t: TestContext, options: { idleTimeoutMs?: number; maxSessions?: number; processExitTimeoutMs?: number } = {}) {
  t.mock.method(SettingsManager, "create", () => SettingsManager.inMemory({ defaultProvider: "openai", defaultModel: "gpt-6-astra" }));
  const root = await mkdtemp(join(tmpdir(), "pi-review-signal-failure-"));
  const fake = new FakeProcess();
  const processes = new Map<number, FakeProcess>();
  const control = { gone: false, denyTerm: false, denyKill: false, denyProbe: false, linger: false };
  const signals: Array<{ pgid: number; signal: NodeJS.Signals | 0 }> = [];
  const errors: Array<{ message: string; data?: Record<string, unknown> }> = [];
  let spawns = 0;
  const manager = createPiTerminalManager({
    cwdForPr: () => "/tmp/pr-worktree", piCommand: "/usr/local/bin/pi", sessionRoot: root,
    processExitTimeoutMs: 30, ...options,
    logger: { info() {}, error(_scope, message, data) { errors.push({ message, data }); } },
    spawn: () => {
      const process = spawns === 0 ? fake : new FakeProcess();
      process.pid = 42 + spawns++;
      processes.set(process.pid, process);
      control.gone = false;
      return process;
    },
    signalProcessGroup(pgid, signal) {
      signals.push({ pgid, signal });
      if (signal === 0) {
        if (control.gone) throw Object.assign(new Error("group gone"), { code: "ESRCH" });
        if (control.denyProbe) throw Object.assign(new Error("probe EPERM"), { code: "EPERM" });
        return;
      }
      if ((signal === "SIGTERM" && control.denyTerm) || (signal === "SIGKILL" && control.denyKill)) throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
      if (signal === "SIGTERM") {
        if (!control.linger) control.gone = true;
        processes.get(pgid)!.exitListener({ exitCode: 0, signal: 15 });
      }
      if (signal === "SIGKILL" && !control.linger) control.gone = true;
    },
  });
  t.after(async () => {
    control.denyTerm = control.denyKill = control.denyProbe = control.linger = false;
    control.gone = true;
    for (const process of processes.values()) process.exitListener({ exitCode: 0 });
    await new Promise((done) => setImmediate(done));
    await manager.dispose();
    await rm(root, { recursive: true, force: true });
  });
  const request = { prKey: "github.com/org/repo#1", session: "main" };
  const peer = new FakePeer();
  await manager.attach(peer, request);
  return { root, fake, control, signals, errors, manager, request, peer, spawns: () => spawns };
}

test("exit-callback probe EPERM is contained and blocks replacement until group absence is verified", async (t) => {
  const f = await failingSignalFixture(t);
  f.control.denyKill = f.control.denyProbe = true;
  assert.doesNotThrow(() => f.fake.exitListener({ exitCode: 0, signal: 15 }));
  assert.equal(f.peer.messages.some((message) => message.type === "error"), false, "do not alarm on a possibly transient exit probe");
  await assert.rejects(f.manager.disposePr(f.request.prKey), /EPERM/);
  assert.equal(f.errors[0].data?.pid, 42);
  assert.equal(f.errors[0].data?.pgid, 42);
  assert.equal(f.errors[0].data?.signal, "0");
  await new Promise((done) => setImmediate(done));
  await assert.rejects(f.manager.disposePr(f.request.prKey), /EPERM/);
  const blocked = new FakePeer();
  await f.manager.attach(blocked, f.request);
  assert.equal(blocked.messages.some((message) => message.type === "ready"), false);
  assert.equal(f.spawns(), 1);
  assert.doesNotThrow(() => f.fake.exitListener({ exitCode: 0 }));
  assert.equal(f.signals.filter(({ signal }) => signal !== 0).length, 0, "never signal an exited leader's possibly reused PGID");
  f.control.gone = true;
  await new Promise((done) => setImmediate(done));
  await f.manager.disposePr(f.request.prKey);
});

test("exit callbacks only probe gone groups and never issue SIGKILL or a spurious error", async (t) => {
  const f = await failingSignalFixture(t);
  f.control.denyKill = true;
  f.control.gone = true;
  assert.doesNotThrow(() => f.fake.exitListener({ exitCode: 0 }));
  await f.manager.disposePr(f.request.prKey);
  assert.ok(f.signals.length > 0 && f.signals.every(({ signal }) => signal === 0));
  assert.deepEqual(f.errors, []);
  assert.equal(f.peer.messages.some((message) => message.type === "error"), false);
});

test("leader exit alone does not permit replacement while the group still exists", async (t) => {
  const f = await failingSignalFixture(t);
  f.control.linger = true;
  await assert.rejects(f.manager.disposePr(f.request.prKey), /has not exited/);
  await new Promise((done) => setImmediate(done));
  f.control.gone = true;
  await f.manager.disposePr(f.request.prKey);
  assert.equal(f.signals.filter(({ signal }) => signal === "SIGTERM").length, 1);
  assert.equal(f.signals.filter(({ signal }) => signal === "SIGKILL").length, 0);
});

for (const origin of ["peer", "idle timer"] as const) {
  test(`SIGTERM EPERM from ${origin} is contained and preserves session history`, async (t) => {
    const f = await failingSignalFixture(t, { idleTimeoutMs: 5 });
    const history = join(f.root, "github.com-org-repo-1", "main", "history.jsonl");
    await writeFile(history, "keep history");
    f.control.denyTerm = true;
    if (origin === "peer") {
      assert.doesNotThrow(() => f.peer.messageListener(JSON.stringify({ type: "stop" })));
      assert.ok(f.peer.messages.some((message) => message.type === "error" && /EPERM/.test(message.message)));
      assert.equal(f.peer.closed?.[0], 1011);
    } else { f.peer.closeListener(); await new Promise((done) => setTimeout(done, 20)); }
    await assert.rejects(f.manager.disposePr(f.request.prKey), /EPERM/);
    await assert.rejects(f.manager.deleteSession(f.request.prKey, f.request.session), /EPERM/);
    assert.equal(await readFile(history, "utf8"), "keep history");
    assert.ok(f.errors.some(({ data }) => data?.signal === "SIGTERM"));
  });
}

test("a denied SIGTERM can be retried while the leader has not exited", async (t) => {
  const f = await failingSignalFixture(t);
  f.control.denyTerm = true;
  await assert.rejects(f.manager.disposePr(f.request.prKey), /EPERM/);
  f.control.denyTerm = false;
  await f.manager.disposePr(f.request.prKey);
  assert.equal(f.signals.filter(({ signal }) => signal === "SIGTERM").length, 2);
  assert.equal(f.control.gone, true);
});

test("a named terminal cannot reconnect while its deletion is waiting for group exit", async (t) => {
  const f = await failingSignalFixture(t, { processExitTimeoutMs: 1_000 });
  f.control.linger = true;
  const deletion = f.manager.deleteSession(f.request.prKey, f.request.session);
  await new Promise((done) => setImmediate(done));
  const blocked = new FakePeer();
  await f.manager.attach(blocked, f.request);
  assert.ok(blocked.messages.some((message) => message.type === "error" && /being deleted/.test(message.message)));
  assert.equal(f.spawns(), 1);
  f.control.gone = true;
  await deletion;
  await assert.rejects(access(join(f.root, "github.com-org-repo-1", "main")));
});

test("session-cap cleanup failures prevent an extra PTY from being spawned", async (t) => {
  const f = await failingSignalFixture(t, { maxSessions: 1 });
  f.control.denyTerm = true;
  f.peer.closeListener();
  const blocked = new FakePeer();
  await f.manager.attach(blocked, { ...f.request, session: "second" });
  assert.equal(f.spawns(), 1);
  assert.ok(blocked.messages.some((message) => message.type === "error" && /EPERM/.test(message.message)));
});

test("unverified groups still count toward the terminal cap after their leader exits", async (t) => {
  const f = await failingSignalFixture(t, { maxSessions: 1 });
  f.fake.exitListener({ exitCode: 0 });
  await new Promise((done) => setImmediate(done));
  const blocked = new FakePeer();
  await f.manager.attach(blocked, { prKey: "github.com/org/other#2", session: "main" });
  assert.equal(f.spawns(), 1);
  assert.ok(blocked.messages.some((message) => message.type === "error" && /has not exited/.test(message.message)));
});

test("group signaling uses the captured positive PID, not the mutable PTY getter", async (t) => {
  const f = await failingSignalFixture(t);
  f.fake.pid = 1;
  f.control.gone = true;
  assert.doesNotThrow(() => f.fake.exitListener({ exitCode: 0 }));
  assert.ok(f.signals.every(({ pgid }) => pgid === 42));
  await f.manager.disposePr(f.request.prKey);
});

test("native PTY stop verifies its process group without a post-exit force kill", { timeout: 15_000, skip: process.platform === "win32" }, async (t) => {
  t.mock.method(SettingsManager, "create", () => SettingsManager.inMemory({ defaultProvider: "openai", defaultModel: "gpt-6-astra" }));
  const root = await mkdtemp(join(tmpdir(), "pi-review-native-stop-"));
  const command = join(root, "fake-pi");
  await writeFile(command, "#!/bin/sh\ntrap 'exit 0' TERM INT HUP\nprintf 'fixture ready\\n'\nsleep 2\n");
  await chmod(command, 0o755);
  const manager = createPiTerminalManager({ cwdForPr: () => root, piCommand: command, sessionRoot: join(root, "sessions") });
  t.after(async () => { await manager.dispose(); await rm(root, { recursive: true, force: true }); });
  const peer = new FakePeer();
  await manager.attach(peer, { prKey: "github.com/fixture/repo#1", session: "main" });
  const deadline = Date.now() + 3_000;
  while (!peer.messages.some((message) => message.type === "output" && message.data.includes("fixture ready")) && Date.now() < deadline) await new Promise((done) => setTimeout(done, 10));
  assert.ok(peer.messages.some((message) => message.type === "output" && message.data.includes("fixture ready")));
  await manager.disposePr("github.com/fixture/repo#1");
  assert.equal(peer.messages.some((message) => message.type === "error"), false);
});

test("long focus findings still open a terminal from the browser URL", () => {
  const findings = {
    ascii: `Focus finding:\n${"assert (out - ref).abs().max() < 5e-2\n".repeat(400)}`,
    punctuation: `Focus finding:\n${'\`x[i] = {"a": (b|c)}\`; '.repeat(600)}`,
    unicode: `Focus finding:\n${"split 5 → wait_eq(5) — hangs ≤ 1s ".repeat(400)}`,
  };
  for (const [name, finding] of Object.entries(findings)) {
    const url = terminalWebSocketUrl("http://127.0.0.1:43133/#/review", "github.com/org/repo#1", "focus", "abcdef1234567", finding);
    // Node rejects upgrade requests whose headers exceed 16 KiB.
    assert.ok(url.length < 16_000, `${name}: URL is ${url.length} bytes`);
    const context = parsePiTerminalRequest(new URL(url).pathname + new URL(url).search)?.context;
    assert.ok(context?.startsWith("Focus finding:"), `${name}: server rejected the context`);
    assert.match(context, /Context truncated/);
  }
});

test("validates Pi terminal connection URLs", () => {
  assert.deepEqual(parsePiTerminalRequest("/api/pi/terminal?prKey=github.com%2Forg%2Frepo%231&session=main&context=Review+line+7"), { prKey: "github.com/org/repo#1", session: "main", context: "Review line 7" });
  assert.deepEqual(parsePiTerminalRequest("/api/pi/terminal?prKey=github.com%2Forg%2Frepo%231&session=line&headSha=abcdef1234567&path=src%2Fa.ts&line=9&startLine=8&side=RIGHT"), { prKey: "github.com/org/repo#1", session: "line", headSha: "abcdef1234567", target: { path: "src/a.ts", line: 9, startLine: 8, side: "RIGHT" } });
  assert.equal(parsePiTerminalRequest("/api/pi/terminal?prKey=github.com%2Forg%2Frepo%231&path=src%2Fa.ts&line=9"), null);
  assert.equal(parsePiTerminalRequest("/api/pi/terminal?session=main"), null);
  assert.equal(parsePiTerminalRequest("/api/pi/terminal?prKey=../../etc&session=main"), null);
  assert.equal(parsePiTerminalRequest("/api/other?prKey=github.com/org/repo%231"), null);
});

test("bounds terminal resize and input messages", () => {
  assert.deepEqual(parsePiTerminalClientMessage(JSON.stringify({ type: "resize", cols: 0, rows: 900 })), { type: "resize", cols: 2, rows: 500 });
  assert.deepEqual(parsePiTerminalClientMessage(JSON.stringify({ type: "input", data: "hello" })), { type: "input", data: "hello" });
  assert.deepEqual(parsePiTerminalClientMessage(JSON.stringify({ type: "stop" })), { type: "stop" });
  assert.deepEqual(parsePiTerminalClientMessage(JSON.stringify({ type: "ack", chars: 32_768 })), { type: "ack", chars: 32_768 });
  assert.equal(parsePiTerminalClientMessage(JSON.stringify({ type: "ack", chars: -5 })), null);
  assert.equal(parsePiTerminalClientMessage(JSON.stringify({ type: "ack", chars: 1.5 })), null);
  assert.equal(parsePiTerminalClientMessage("not-json"), null);
  assert.equal(parsePiTerminalClientMessage(JSON.stringify({ type: "input", data: "x".repeat(64_001) })), null);
});

test("resolves Pi outside npm-injected project binaries", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-review-command-"));
  const projectBin = join(root, "project", "node_modules", ".bin");
  const userBin = join(root, "user-bin");
  const executable = process.platform === "win32" ? "pi.cmd" : "pi";
  try {
    await Promise.all([mkdir(projectBin, { recursive: true }), mkdir(userBin, { recursive: true })]);
    await Promise.all([
      writeFile(join(projectBin, executable), "#!/bin/sh\n"),
      writeFile(join(userBin, executable), "#!/bin/sh\n"),
    ]);
    await Promise.all([chmod(join(projectBin, executable), 0o755), chmod(join(userBin, executable), 0o755)]);
    assert.equal(resolvePiTerminalCommand([projectBin, userBin].join(delimiter)), join(userBin, executable));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("attaches a peer to one persistent Pi PTY", async (t) => {
  t.mock.method(SettingsManager, "create", () => SettingsManager.inMemory({ defaultProvider: "openai", defaultModel: "gpt-6-astra" }));
  const process = new FakeProcess();
  const spawns: Array<{ command: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv }> = [];
  const manager = createPiTerminalManager({
    apiUrl: "http://127.0.0.1:43133",
    cwdForPr: () => "/tmp/pr-worktree",
    extensionPath: "/tmp/pi-review-extension.ts",
    piCommand: "/usr/local/bin/pi",
    sessionRoot: "/tmp/pi-review-terminal-test",
    spawn: (command, args, options) => {
      spawns.push({ command, args, cwd: options.cwd, env: options.env });
      return process as never;
    },
  });
  const first = new FakePeer();
  await manager.attach(first, { prKey: "github.com/org/repo#1", session: "main", headSha: "abcdef1234567", target: { path: "src/a.ts", line: 9, side: "RIGHT" }, context: "Review line 7" });
  assert.deepEqual(first.messages, [{ type: "ready", pid: 42 }]);
  assert.equal(spawns.length, 1);
  assert.equal(spawns[0].command, "/usr/local/bin/pi");
  assert.equal(spawns[0].cwd, "/tmp/pr-worktree");
  assert.deepEqual(spawns[0].args.slice(0, -1), ["--session-dir", "/tmp/pi-review-terminal-test/github.com-org-repo-1/main", "--continue", "--name", "Pi Review · main", "--approve", "--provider", "openai", "--model", "gpt-6-astra", "--extension", "/tmp/pi-review-extension.ts", "--append-system-prompt"]);
  assert.match(spawns[0].args.at(-1) ?? "", /gh pr view <number-or-url>.*gh pr diff <number-or-url>/);
  assert.match(spawns[0].args.at(-1) ?? "", /Review line 7$/);
  assert.equal(spawns[0].env.PI_REVIEW_API_URL, "http://127.0.0.1:43133");
  assert.equal(spawns[0].env.PI_REVIEW_PR_KEY, "github.com/org/repo#1");
  assert.equal(spawns[0].env.PI_IMAGE_PROTOCOL, "iterm2");
  assert.equal(spawns[0].env.PI_REVIEW_HEAD_SHA, "abcdef1234567");
  assert.equal(spawns[0].env.PI_REVIEW_TARGET, JSON.stringify({ path: "src/a.ts", line: 9, side: "RIGHT" }));
  assert.deepEqual(JSON.parse(spawns[0].env.PI_REVIEW_WORKSPACE_CONTEXT!), { prKey: "github.com/org/repo#1", root: "/tmp/pr-worktree", headSha: "abcdef1234567", scope: "main", target: { path: "src/a.ts", line: 9, side: "RIGHT" } });

  process.dataListener("native output");
  assert.deepEqual(first.messages.at(-1), { type: "output", data: "native output" });
  first.messageListener(JSON.stringify({ type: "input", data: "question\r" }));
  first.messageListener(JSON.stringify({ type: "resize", cols: 120, rows: 40 }));
  assert.deepEqual(process.writes, ["question\r"]);
  assert.deepEqual(process.resizes, [[120, 40]]);

  const second = new FakePeer();
  await manager.attach(second, { prKey: "github.com/org/repo#1", session: "main" });
  assert.equal(spawns.length, 1);
  assert.deepEqual(second.messages, [{ type: "ready", pid: 42 }, { type: "output", data: "native output" }]);


  const draftReview = { prKey: "github.com/org/repo#1", headSha: "abcdef1234567", event: "COMMENT" as const, body: "", comments: [], updatedAt: "now" };
  await manager.broadcastDraftReview("github.com/org/repo#1", draftReview);
  assert.deepEqual(first.messages.at(-1), { type: "draftReview", draftReview });
  assert.deepEqual(second.messages.at(-1), { type: "draftReview", draftReview });

  // One pty, several views: the view being used owns the size, so none draws a layout for another
  // view's grid (clipped columns, dead rows, an unreachable "jump to latest" bar).
  second.messageListener(JSON.stringify({ type: "resize", cols: 80, rows: 20 }));
  first.messageListener(JSON.stringify({ type: "input", data: "\x1b[<65;10;5M" }));
  assert.deepEqual(process.resizes, [[120, 40], [80, 20], [120, 40]], "wheel input in the first view restores its size");
  first.messageListener(JSON.stringify({ type: "input", data: "x" }));
  assert.equal(process.resizes.length, 3, "an unchanged size is not re-applied on every keystroke");
  const third = new FakePeer();
  await manager.attach(third, { prKey: "github.com/org/repo#1", session: "main" });
  third.messageListener(JSON.stringify({ type: "resize", cols: 60, rows: 10 }));
  third.closeListener();
  assert.deepEqual(process.resizes.slice(3), [[60, 10], [120, 40]], "closing a view hands the size to the most recently active remaining one");

  await manager.disposePr("github.com/org/repo#1");
  assert.equal(process.killed, true);
  assert.deepEqual(process.killSignals, ["SIGTERM"]);
  assert.deepEqual(first.closed, [1001, "Pull request closed"]);
});

test("a view attaching after the replay buffer was trimmed still gets Pi's alternate screen and mouse reporting", async () => {
  const process = new FakeProcess();
  const manager = createPiTerminalManager({ cwdForPr: () => "/tmp/pr-worktree", piCommand: "/usr/local/bin/pi", sessionRoot: "/tmp/pi-review-terminal-test", spawn: () => process });
  const first = new FakePeer();
  await manager.attach(first, { prKey: "github.com/org/repo#1", session: "main" });
  // Pi's startup output, then enough full-screen redraws to push it out of the 1M-char replay.
  process.dataListener("\x1b[?1049h\x1b[?7l\x1b[?1000h\x1b[?1002h\x1b[?1003h\x1b[?1004h\x1b[?1006h\x1b[?2004h\x1b[?25l\x1b[?1002l");
  const frame = `\x1b[H${"transcript line\r\n".repeat(2_000)}`;
  for (let index = 0; index < 40; index += 1) process.dataListener(frame);

  const late = new FakePeer();
  await manager.attach(late, { prKey: "github.com/org/repo#1", session: "main" });
  const replay = late.messages.find((message) => message.type === "output");
  assert.ok(replay?.type === "output");
  assert.ok(replay.data.length <= 1_000_000 + 200, "the replay stays bounded");
  const preamble = replay.data.slice(0, replay.data.indexOf("\x1b[H"));
  assert.ok(preamble.startsWith("\x1b[?1049h"), "the alternate screen is entered before the replayed frames");
  for (const mode of ["1000h", "1003h", "1006h", "1004h", "2004h", "7l", "25l", "1002l"]) assert.ok(preamble.includes(`\x1b[?${mode}`), `restores ?${mode}`);
  await manager.disposePr("github.com/org/repo#1");
});

test("a replay buffer trimmed inside an inline image drops the image instead of replaying its payload as text", async () => {
  const process = new FakeProcess();
  const manager = createPiTerminalManager({ cwdForPr: () => "/tmp/pr-worktree", piCommand: "/usr/local/bin/pi", sessionRoot: "/tmp/pi-review-terminal-test", spawn: () => process });
  await manager.attach(new FakePeer(), { prKey: "github.com/org/repo#1", session: "main" });
  async function replayed(): Promise<string> {
    const late = new FakePeer();
    await manager.attach(late, { prKey: "github.com/org/repo#1", session: "main" });
    const replay = late.messages.find((message) => message.type === "output");
    assert.ok(replay?.type === "output");
    return replay.data;
  }

  // The 1M-char trim lands in the image's base64, with the image's end already buffered.
  process.dataListener(`before\r\n\x1b]1337;File=inline=1;width=40;height=auto:${"A".repeat(300_000)}\x07`);
  process.dataListener("transcript line\r\n".repeat(50_000));
  assert.ok((await replayed()).startsWith("transcript line\r\n"), "the replay starts after the image");

  // An image longer than the whole buffer, still arriving when the trim reaches it.
  process.dataListener(`\x1b]1337;File=inline=1:${"B".repeat(300_000)}`);
  for (let index = 0; index < 4; index += 1) process.dataListener("B".repeat(300_000));
  process.dataListener("\x07after the image\r\n");
  assert.equal(await replayed(), "after the image\r\n");
  await manager.disposePr("github.com/org/repo#1");
});

test("mode tracking follows the last setting, including combined parameters, and ignores unrelated modes", () => {
  const modes = new Map<number, boolean>();
  trackTerminalModes(modes, "\x1b[?1049h\x1b[?1000;1006h\x1b[?2026h\x1b[?1000l");
  assert.deepEqual(Object.fromEntries(modes), { 1049: true, 1000: false, 1006: true });
  assert.equal(terminalModePreamble(new Map([[1006, true], [1049, true]])), "\x1b[?1049h\x1b[?1006h");
});

test("stops an explicitly closed terminal and resumes it from the persisted session", async () => {
  const processes: FakeProcess[] = [];
  const manager = createPiTerminalManager({
    cwdForPr: () => "/tmp/pr-worktree",
    piCommand: "/usr/local/bin/pi",
    sessionRoot: "/tmp/pi-review-terminal-test",
    spawn: () => {
      const process = new FakeProcess();
      processes.push(process);
      return process as never;
    },
  });
  const first = new FakePeer();
  await manager.attach(first, { prKey: "github.com/org/repo#1", session: "line-1" });
  first.messageListener(JSON.stringify({ type: "stop" }));
  assert.equal(processes[0].killed, true);
  assert.deepEqual(first.closed, [1001, "Terminal stopped"]);

  await manager.attach(new FakePeer(), { prKey: "github.com/org/repo#1", session: "line-1" });
  assert.equal(processes.length, 2);
  processes[0].exitListener({ exitCode: 0 });
  await manager.attach(new FakePeer(), { prKey: "github.com/org/repo#1", session: "line-1" });
  assert.equal(processes.length, 2);
  await manager.dispose();
});

test("deletes active terminals and their persisted session state", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-review-terminal-delete-"));
  const process = new FakeProcess();
  const manager = createPiTerminalManager({
    cwdForPr: () => "/tmp/pr-worktree",
    piCommand: "/usr/local/bin/pi",
    sessionRoot: root,
    spawn: () => process as never,
  });
  const peer = new FakePeer();
  try {
    await manager.attach(peer, { prKey: "github.com/org/repo#1", session: "inline-1" });
    const sessionDir = join(root, "github.com-org-repo-1", "inline-1");
    await writeFile(join(sessionDir, "state.json"), "{}");

    await manager.deleteSession("github.com/org/repo#1", "inline-1");
    assert.equal(process.killed, true);
    assert.deepEqual(peer.closed, [1001, "Terminal deleted"]);
    await assert.rejects(() => access(sessionDir));
  } finally {
    await manager.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

test("stops detached terminals after the idle timeout", async () => {
  const process = new FakeProcess();
  const manager = createPiTerminalManager({
    cwdForPr: () => "/tmp/pr-worktree",
    idleTimeoutMs: 5,
    piCommand: "/usr/local/bin/pi",
    sessionRoot: "/tmp/pi-review-terminal-test",
    spawn: () => process as never,
  });
  const peer = new FakePeer();
  await manager.attach(peer, { prKey: "github.com/org/repo#1", session: "line-1" });
  peer.closeListener();
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(process.killed, true);
});

test("evicts the oldest detached terminal at the session cap", async () => {
  const processes: FakeProcess[] = [];
  const manager = createPiTerminalManager({
    cwdForPr: () => "/tmp/pr-worktree",
    idleTimeoutMs: 60_000,
    maxSessions: 2,
    piCommand: "/usr/local/bin/pi",
    sessionRoot: "/tmp/pi-review-terminal-test",
    spawn: () => {
      const process = new FakeProcess();
      processes.push(process);
      return process as never;
    },
  });
  const first = new FakePeer();
  const second = new FakePeer();
  await manager.attach(first, { prKey: "github.com/org/repo#1", session: "line-1" });
  first.closeListener();
  await manager.attach(second, { prKey: "github.com/org/repo#1", session: "line-2" });
  second.closeListener();
  await manager.attach(new FakePeer(), { prKey: "github.com/org/repo#1", session: "line-3" });
  assert.equal(processes.length, 3);
  assert.equal(processes[0].killed, true);
  await manager.dispose();
});

test("reports a missing PR checkout without spawning", async () => {
  const peer = new FakePeer();
  const manager = createPiTerminalManager({ cwdForPr: () => null, sessionRoot: "/tmp/pi-review-terminal-test" });
  await manager.attach(peer, { prKey: "github.com/org/repo#1", session: "main" });
  assert.deepEqual(peer.messages, [{ type: "error", message: "Open this pull request before starting its terminal." }]);
  assert.deepEqual(peer.closed, [1011, "Terminal startup failed"]);
});

test("pauses the pty when a peer falls behind and resumes on acks", async () => {
  const fake = new FakeProcess();
  const manager = createPiTerminalManager({ cwdForPr: () => "/tmp/pr-worktree", piCommand: "pi", sessionRoot: "/tmp/pi-review-terminal-test", spawn: () => fake });
  const peer = new FakePeer();
  await manager.attach(peer, { prKey: "github.com/org/repo#1", session: "flow" });

  fake.dataListener("x".repeat(400_000));
  assert.equal(fake.pauses, 0);
  fake.dataListener("y".repeat(200_000));
  assert.equal(fake.pauses, 1);

  peer.messageListener(JSON.stringify({ type: "ack", chars: 400_000 }));
  assert.equal(fake.resumes, 0);
  peer.messageListener(JSON.stringify({ type: "ack", chars: 100_000 }));
  assert.equal(fake.resumes, 1);
  await manager.dispose();
});

test("a disconnecting slow peer releases flow control", async () => {
  const fake = new FakeProcess();
  const manager = createPiTerminalManager({ cwdForPr: () => "/tmp/pr-worktree", piCommand: "pi", sessionRoot: "/tmp/pi-review-terminal-test", spawn: () => fake });
  const peer = new FakePeer();
  await manager.attach(peer, { prKey: "github.com/org/repo#1", session: "flow-close" });

  fake.dataListener("x".repeat(600_000));
  assert.equal(fake.pauses, 1);

  peer.closeListener();
  assert.equal(fake.resumes, 1);
  await manager.dispose();
});

test("concurrent attaches share one PTY and disposal invalidates pending startup", async () => {
  let spawns = 0;
  const manager = createPiTerminalManager({
    cwdForPr: () => "/tmp/pr-worktree",
    sessionRoot: "/tmp/pi-review-terminal-lifecycle-test",
    spawn: () => { spawns += 1; return new FakeProcess() as never; },
  });
  const request = { prKey: "github.com/org/repo#1", session: "main" };
  await Promise.all([manager.attach(new FakePeer(), request), manager.attach(new FakePeer(), request)]);
  assert.equal(spawns, 1);
  await manager.disposePr(request.prKey);
  const peer = new FakePeer();
  const attaching = manager.attach(peer, request);
  await manager.disposePr(request.prKey);
  await attaching;
  assert.equal(spawns, 1);
  assert.equal(peer.messages.some((message) => message.type === "ready"), false);
  await manager.dispose();
});

test("PTY reuse checks revision and rejects a stale browser revision", async () => {
  const processes: FakeProcess[] = [];
  const manager = createPiTerminalManager({
    cwdForPr: () => "/tmp/pr-worktree",
    sessionRoot: "/tmp/pi-review-terminal-revision-test",
    spawn: () => { const process = new FakeProcess(); processes.push(process); return process as never; },
  });
  const request = { prKey: "github.com/org/repo#1", session: "main" };
  await manager.attach(new FakePeer(), { ...request, headSha: "aaaaaaa" });
  await manager.attach(new FakePeer(), { ...request, headSha: "bbbbbbb" });
  assert.equal(processes.length, 2);
  assert.equal(processes[0].killed, true);
  await manager.dispose();
  const validated = createPiTerminalManager({ cwdForPr: () => "/tmp/pr-worktree", headShaForPr: () => "bbbbbbb", spawn: () => { throw new Error("must not spawn"); } });
  const stale = new FakePeer();
  await validated.attach(stale, { ...request, headSha: "aaaaaaa" });
  assert.ok(stale.messages.some((message) => message.type === "error" && /stale/.test(message.message)));
  await validated.dispose();
});

test("a terminal that exits after a shutdown timeout releases the transition barrier", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const process = new FakeProcess();
  process.kill = () => { process.killed = true; };
  const manager = createPiTerminalManager({ cwdForPr: () => "/tmp/pr-worktree", sessionRoot: "/tmp/pi-review-terminal-late-exit-test", spawn: () => process as never });
  const request = { prKey: "github.com/org/repo#1", session: "main" };
  await manager.attach(new FakePeer(), request);
  const disposal = manager.disposePr(request.prKey);
  const rejected = assert.rejects(disposal, /did not exit/);
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(5000);
  await rejected;
  const blocked = new FakePeer();
  await manager.attach(blocked, request);
  assert.equal(blocked.messages.some((message) => message.type === "ready"), false);
  process.exitListener({ exitCode: 0 });
  await new Promise((resolve) => setImmediate(resolve));
  await manager.disposePr(request.prKey);
  await manager.dispose();
});

test("PR disposal waits for PTY exit before permitting checkout replacement", async () => {
  const process = new FakeProcess();
  process.kill = () => { process.killed = true; };
  const manager = createPiTerminalManager({
    cwdForPr: () => "/tmp/pr-worktree",
    sessionRoot: "/tmp/pi-review-terminal-exit-test",
    spawn: () => process as never,
  });
  const request = { prKey: "github.com/org/repo#1", session: "main" };
  await manager.attach(new FakePeer(), request);
  let disposed = false;
  const disposing = manager.disposePr(request.prKey).then(() => { disposed = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(process.killed, true);
  assert.equal(disposed, false);
  const reconnect = new FakePeer();
  await manager.attach(reconnect, request);
  assert.equal(reconnect.messages.some((message) => message.type === "ready"), false);
  process.exitListener({ exitCode: 0 });
  await disposing;
  assert.equal(disposed, true);
  await manager.dispose();
});

test("a profiled key runs its own terminal: own cwd, extension and prompt, no PR workspace", async (t) => {
  t.mock.method(SettingsManager, "create", () => SettingsManager.inMemory({ defaultProvider: "openai", defaultModel: "gpt-6-astra" }));
  const spawns: Array<{ args: string[]; cwd: string; env: NodeJS.ProcessEnv }> = [];
  const manager = createPiTerminalManager({
    apiUrl: "http://127.0.0.1:43133",
    cwdForPr: () => null,
    profileFor: (key) => key === "pi-review:inbox" ? { cwd: "/tmp/pi-review-inbox-agent-test", extensionPath: "/tmp/inbox-extension.ts", systemPrompt: "You are Jarvis.", args: ["--tools", "read_inbox", "--no-mcp"] } : undefined,
    extensionPath: "/tmp/pi-review-extension.ts",
    sessionRoot: "/tmp/pi-review-terminal-test",
    spawn: (_command, args, options) => {
      spawns.push({ args, cwd: options.cwd, env: options.env });
      return new FakeProcess() as never;
    },
  });
  const peer = new FakePeer();
  await manager.attach(peer, { prKey: "pi-review:inbox", session: "jarvis" });
  assert.deepEqual(peer.messages, [{ type: "ready", pid: 42 }]);
  assert.equal(spawns[0].cwd, "/tmp/pi-review-inbox-agent-test");
  assert.equal(spawns[0].args[spawns[0].args.indexOf("--extension") + 1], "/tmp/inbox-extension.ts");
  assert.equal(spawns[0].args.at(-1), "You are Jarvis.");
  assert.deepEqual(spawns[0].args.slice(spawns[0].args.indexOf("--tools"), spawns[0].args.indexOf("--tools") + 3), ["--tools", "read_inbox", "--no-mcp"]);
  assert.equal(spawns[0].env.PI_REVIEW_WORKSPACE_CONTEXT, undefined);
  assert.equal(spawns[0].env.PI_REVIEW_API_URL, "http://127.0.0.1:43133");
  // Without a profile the key is still a PR, and an unopened PR has no terminal.
  const other = new FakePeer();
  await manager.attach(other, { prKey: "github.com/org/repo#2", session: "main" });
  assert.equal(spawns.length, 1);
  await manager.dispose();
});

test("a terminal with a fork source starts as a fork of it, then continues its own session", async (t) => {
  t.mock.method(SettingsManager, "create", () => SettingsManager.inMemory({ defaultProvider: "openai", defaultModel: "gpt-6-astra" }));
  const sessionRoot = await mkdtemp(join(tmpdir(), "pi-review-terminal-fork-"));
  t.after(() => rm(sessionRoot, { recursive: true, force: true }));
  const spawns: string[][] = [];
  const deps: Parameters<typeof createPiTerminalManager>[0] = {
    cwdForPr: () => "/tmp",
    forkSourceFor: (_key, session) => {
      if (session === "pass-gone") throw new Error("This review pass's saved session is no longer available.");
      return session === "pass-main-review-pass-2" ? "/saved/pass-2.jsonl" : null;
    },
    keepsSessionModel: (_key, session) => session.startsWith("pass-"),
    sessionRoot,
    spawn: (_command, args) => { spawns.push(args); return new FakeProcess() as never; },
  };
  const manager = createPiTerminalManager(deps);
  const prKey = "github.com/org/repo#1";
  await manager.attach(new FakePeer(), { prKey, session: "pass-main-review-pass-2" });
  await manager.attach(new FakePeer(), { prKey, session: "main" });
  assert.deepEqual(spawns[0].slice(2, 4), ["--fork", "/saved/pass-2.jsonl"], "an empty pass session forks the pass's saved session");
  assert.equal(spawns[0].includes("--continue"), false);
  assert.equal(spawns[1][2], "--continue", "other sessions are unaffected");
  assert.equal(spawns[0].includes("--model"), false, "a fork keeps the model its session recorded");
  assert.equal(spawns[1].includes("--model"), true, "other sessions pin Pi Review's model");
  // Once the fork exists in the terminal's own directory, a later process (e.g. after a server restart)
  // continues it instead of forking again.
  await manager.dispose();
  const forkDir = spawns[0][1];
  await writeFile(join(forkDir, "2026-01-01T00-00-00-000Z_fork.jsonl"), "{}\n");
  const restarted = createPiTerminalManager({ ...deps, spawn: (_command, args) => { spawns.push(args); return new FakeProcess() as never; } });
  await restarted.attach(new FakePeer(), { prKey, session: "pass-main-review-pass-2" });
  assert.equal(spawns.length, 3, "the reopen spawned its own process");
  assert.equal(spawns.at(-1)![2], "--continue");
  assert.equal(spawns.at(-1)!.includes("--model"), false, "reopening the fork still keeps its own model");
  // A fork whose source is gone is refused, not opened as a blank conversation.
  const refused = new FakePeer();
  const before = spawns.length;
  await restarted.attach(refused, { prKey, session: "pass-gone" });
  assert.equal(spawns.length, before);
  assert.match(JSON.stringify(refused.messages), /no longer available/);
  await restarted.dispose();
});

test("Herdr runs the same Pi as the browser terminal on a session the browser terminal can never open", async (t) => {
  t.mock.method(SettingsManager, "create", () => SettingsManager.inMemory({ defaultProvider: "openai", defaultModel: "gpt-6-astra" }));
  const sessionRoot = await mkdtemp(join(tmpdir(), "pi-review-herdr-launch-"));
  t.after(() => rm(sessionRoot, { recursive: true, force: true }));
  const spawns: Array<{ args: string[]; env: NodeJS.ProcessEnv }> = [];
  const manager = createPiTerminalManager({
    cwdForPr: (key) => key.endsWith("#1") ? "/tmp" : null, headShaForPr: () => "abc1234", apiUrl: "http://127.0.0.1:1", extensionPath: "/ext.ts", piCommand: "/usr/local/bin/pi", sessionRoot,
    spawn: (_command, args, { env }) => { spawns.push({ args, env }); return new FakeProcess() as never; },
  });
  const request = { prKey: "github.com/org/repo#1", session: "main" };
  await manager.attach(new FakePeer(), request);
  const launch = await manager.herdrLaunch(request);
  const [{ args, env }] = spawns;
  assert.equal(launch.command, "/usr/local/bin/pi");
  assert.notEqual(launch.args[1], args[1], "both can run at once, on different session files");
  assert.equal(launch.args[1], launch.sessionDir);
  assert.deepEqual([launch.args[0], ...launch.args.slice(2)], [args[0], ...args.slice(2)]);
  for (const [name, value] of Object.entries(launch.env)) assert.equal(env[name], value);
  assert.deepEqual(launch.unset, ["PI_SESSION_FILE", "PI_SESSION_ID", "PI_REVIEW_TARGET"]);
  assert.equal("TERM" in launch.env || "PI_IMAGE_PROTOCOL" in launch.env, false, "Herdr's terminal describes itself");

  for (const session of ["herdr-main", "HERDR-main", "-herdr-main"]) {
    const peer = new FakePeer();
    await manager.attach(peer, { ...request, session });
    assert.match(JSON.stringify(peer.messages), /belongs to a Herdr terminal/);
    await assert.rejects(manager.deleteSession(request.prKey, session), /belongs to a Herdr terminal/);
  }
  assert.equal(spawns.length, 1);
  await access(launch.sessionDir);
  await assert.rejects(manager.herdrLaunch({ ...request, headSha: "def5678" }), /revision is stale/);
  await assert.rejects(manager.herdrLaunch({ ...request, prKey: "github.com/org/repo#2" }), /Open this pull request/);
  await manager.dispose();
});

test("a page without a terminal here gets its PR's drafts: the current ones, then every change", async () => {
  const review = (prKey: string, body: string): DraftReview => ({ prKey, headSha: "abc", event: "COMMENT", body, comments: [], updatedAt: "now" });
  const manager = createPiTerminalManager({ cwdForPr: () => null, getDraftReview: async (prKey) => prKey === "pr1" ? review("pr1", "saved") : null });
  const [first, second] = [new FakePeer(), new FakePeer()];
  await manager.watchDrafts(first, "pr1");
  await manager.watchDrafts(second, "pr2");
  await manager.broadcastDraftReview("pr1", review("pr1", "new"));
  first.closeListener();
  await manager.broadcastDraftReview("pr1", review("pr1", "after close"));
  assert.deepEqual(first.messages, ["saved", "new"].map((body) => ({ type: "draftReview", draftReview: review("pr1", body) })));
  // A page that slept through its drafts being submitted elsewhere must drop them, not save them back.
  assert.deepEqual(second.messages.map((message) => message.type === "draftReview" && [message.draftReview.prKey, message.draftReview.comments]), [["pr2", []]]);
});
