import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PiAgentProcess, PiAgentStartupError } from "../../src/pi-agent-process.js";

import { passTerminalSession } from "../../src/analysis-types.js";
import { abortPiPrompt, askPi, passSessionFile, disposePiSession, disposePiSessions, piActivity, piDiagnostics, piFinalAssistantAnswer, piRunModel, piSessionId, piTranscript, piTranscriptSteps, piSessionCwd, prewarmPiSession, registerPiSessionContext, releaseIdlePiSessions, setPiModel } from "../../src/pi-session.js";

const key = "github.com/org/repo#123";

/** Model messages are the settled contract, unlike streamed commentary. */
function assistant(text: string, stopReason = "stop", errorMessage?: string) {
  return { role: "assistant", content: [{ type: "text", text }], stopReason, errorMessage };
}

test("final assistant result excludes commentary and recovers from earlier model errors", () => {
  assert.equal(piFinalAssistantAnswer([
    assistant("Investigating", "toolUse"),
    assistant("", "error", "rate limited"),
    { role: "toolResult", content: "result" },
    assistant("Final artifact"),
  ]), "Final artifact");
  assert.throws(() => piFinalAssistantAnswer([assistant("earlier"), assistant("", "error", "failed")]), /Pi model error: failed/);
  assert.throws(() => piFinalAssistantAnswer([assistant("partial", "aborted")]), /aborted/);
  assert.throws(() => piFinalAssistantAnswer([assistant("earlier"), assistant("")]), /without assistant text/);
  assert.throws(() => piFinalAssistantAnswer([]), /without assistant text/);
});

test("a transcript shows a turn's text, tool calls and clipped results, nothing else", () => {
  const steps = piTranscriptSteps([
    { role: "user", content: "the prompt is not shown" },
    { role: "assistant", content: [{ type: "thinking", thinking: "hidden" }, { type: "text", text: " Checking the kernel. " }, { type: "toolCall", name: "read", arguments: { path: "src/split_k.py" } }] },
    { role: "toolResult", toolName: "read", isError: false, content: [{ type: "text", text: "x".repeat(700) }] },
    { role: "toolResult", toolName: "bash", isError: true, content: [{ type: "text", text: "boom" }] },
    { role: "assistant", content: "Done." },
  ]);
  assert.deepEqual(steps.map(step => step.kind === "text" ? step.text : step.kind === "tool" ? step.detail : `${step.tool}${step.isError ? "!" : ""}:${step.text.length}`), ["Checking the kernel.", "read: src/split_k.py", "read:601", "bash!:4", "Done."]);
});

test("a fresh discovery waits for prior turns, then retains only the new pair's evidence", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "pi-review-pair-history-"));
  const env = { PI_REVIEW_PI_COMMAND: fileURLToPath(new URL("../fixtures/pi-rpc.mjs", import.meta.url)), PI_REVIEW_STATE_PATH: resolve(root, "state.json"), PI_REVIEW_LOCAL_CONFIG: resolve(root, "config.json") };
  const previous = new Map(Object.keys(env).map((name) => [name, process.env[name]]));
  Object.assign(process.env, env);
  try {
    await writeFile(env.PI_REVIEW_LOCAL_CONFIG, JSON.stringify({ model: "openai/fixture" }));
    await registerPiSessionContext(key, root, { headSha: "head", files: [] });
    const ask = (prompt: string, fresh = false) => askPi(key, prompt, "main-review", undefined, undefined, fresh);
    const answers = await Promise.all([ask("old collaborator finding"), ask("/history"), ask("/history", true), ask("current finding"), ask("/history")]);
    assert.deepEqual(answers, ["old collaborator finding", '["old collaborator finding"]', "[]", "current finding", '["/history","current finding"]']);
  } finally {
    await disposePiSession(key);
    for (const [name, value] of previous) {
      if (value == null) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
});

test("an abort stops the running prompt and every prompt queued at that moment, but not later ones", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "pi-review-abort-"));
  const env = { PI_REVIEW_PI_COMMAND: fileURLToPath(new URL("../fixtures/pi-rpc.mjs", import.meta.url)), PI_REVIEW_STATE_PATH: resolve(root, "state.json"), PI_REVIEW_LOCAL_CONFIG: resolve(root, "config.json") };
  const previous = new Map(Object.keys(env).map((name) => [name, process.env[name]]));
  Object.assign(process.env, env);
  const prKey = "github.com/org/repo#130";
  try {
    await writeFile(env.PI_REVIEW_LOCAL_CONFIG, JSON.stringify({ model: "openai/fixture" }));
    await registerPiSessionContext(prKey, root, { headSha: "head", files: [] });
    await abortPiPrompt(prKey, "focus-review-pass-2");
    assert.equal(await askPi(prKey, "idle abort is a no-op", "focus-review-pass-2"), "idle abort is a no-op");
    const running = askPi(prKey, "hang", "focus-review-pass-2");
    const queued = askPi(prKey, "queued before the abort", "focus-review-pass-2");
    // Abort mid-turn: the model is streaming the first prompt while the second waits in the queue.
    while ((await piActivity(prKey, "focus-review-pass-2")).isStreaming !== true) await new Promise((done) => setTimeout(done, 5));
    await abortPiPrompt(prKey, "focus-review-pass-2");
    const later = askPi(prKey, "asked after the abort", "focus-review-pass-2");
    await assert.rejects(running, /aborted/);
    await assert.rejects(queued, /aborted/);
    assert.equal(await later, "asked after the abort");
  } finally {
    await disposePiSession(prKey);
    for (const [name, value] of previous) {
      if (value == null) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
});

/** A registered PR on the offline launcher; `processes()` lists the live Pi processes it owns. */
async function idleFixture(t: TestContext, prKey: string) {
  const root = await mkdtemp(resolve(tmpdir(), "pi-review-idle-"));
  const env = { PI_REVIEW_PI_COMMAND: fileURLToPath(new URL("../fixtures/pi-rpc.mjs", import.meta.url)), PI_REVIEW_STATE_PATH: resolve(root, "state.json"), PI_REVIEW_LOCAL_CONFIG: resolve(root, "config.json") };
  const previous = new Map(Object.keys(env).map((name) => [name, process.env[name]]));
  Object.assign(process.env, env);
  t.after(async () => {
    await disposePiSession(prKey);
    for (const [name, value] of previous) {
      if (value == null) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(root, { recursive: true, force: true });
  });
  const useModel = (model: string) => writeFile(env.PI_REVIEW_LOCAL_CONFIG, JSON.stringify({ model }));
  await useModel("openai/fixture");
  await registerPiSessionContext(prKey, root, { headSha: "head", files: [] });
  return { useModel, processes: () => spawnSync("pgrep", ["-f", root], { encoding: "utf8" }).stdout.split("\n").filter(Boolean) };
}

test("an idle session's process stops, what the app shows of it stays, and the next prompt continues it", async (t) => {
  const prKey = "github.com/org/repo#140";
  const { processes } = await idleFixture(t, prKey);
  const purpose = "main-review-pass-2";
  await askPi(prKey, "remember 7319", purpose);
  await setPiModel(prKey, "anthropic", "chosen", "low");
  const shown = async () => ({ id: await piSessionId(prKey, purpose), transcript: await piTranscript(prKey, purpose), status: (await piActivity(prKey, purpose)).status, model: await piRunModel(prKey, purpose) });
  const before = await shown();
  assert.equal(before.status, "complete");
  assert.deepEqual(before.model, { model: "anthropic/chosen", thinkingLevel: "low" });

  await releaseIdlePiSessions(60_000);
  assert.equal(processes().length, 2, "recently used sessions stay (this pass and the settings' chat)");
  await releaseIdlePiSessions(0);
  assert.deepEqual(processes(), []);
  assert.deepEqual(await shown(), before);
  assert.ok(passSessionFile(prKey, passTerminalSession(purpose, before.id!)), "'continue as an ordinary Pi session' still finds its file");
  assert.deepEqual(processes(), [], "reading a released session does not restart it");

  prewarmPiSession(prKey, [purpose]); // As a page reload does.
  assert.deepEqual([await piSessionId(prKey, purpose), await piTranscript(prKey, purpose)], [before.id, before.transcript], "readable while it restarts");
  await setPiModel(prKey, "anthropic", "chosen", "low"); // Waits for the restart.
  assert.deepEqual(await shown(), before, "a restart without a prompt still shows the last turn");
  await releaseIdlePiSessions(0);

  assert.equal(await askPi(prKey, "/history", purpose), '["remember 7319"]');
  assert.equal(await piSessionId(prKey, purpose), before.id);
  assert.deepEqual(await piRunModel(prKey, purpose), before.model, "the model chosen in settings survives");
  assert.equal(processes().length, 1);
});

test("a model chosen while sessions are released or resuming applies to them", async (t) => {
  const prKey = "github.com/org/repo#141";
  await idleFixture(t, prKey);
  await askPi(prKey, "first", "focus-review");
  await askPi(prKey, "first", "main-review");
  await releaseIdlePiSessions(0);
  const resuming = askPi(prKey, "/history", "main-review");
  await setPiModel(prKey, "anthropic", "chosen", "low");
  assert.equal(await resuming, '["first"]');
  assert.equal(await askPi(prKey, "/history", "focus-review"), '["first"]');
  for (const purpose of ["main-review", "focus-review"]) assert.deepEqual(await piRunModel(prKey, purpose), { model: "anthropic/chosen", thinkingLevel: "low" }, purpose);
});

test("a released session whose model is gone resumes on the configured one", async (t) => {
  const prKey = "github.com/org/repo#146";
  await idleFixture(t, prKey);
  await askPi(prKey, "first");
  await setPiModel(prKey, "anthropic", "retired");
  await releaseIdlePiSessions(0);
  t.mock.method(PiAgentProcess.prototype, "setModel", async () => { throw new Error("Model not found"); });
  assert.equal(await askPi(prKey, "/history"), '["first"]');
  assert.equal((await piRunModel(prKey, "chat")).model, "openai/fixture");
});

test("a new PR revision never resumes the old revision's released conversation", async (t) => {
  const prKey = "github.com/org/repo#147";
  await idleFixture(t, prKey);
  const cwd = piSessionCwd(prKey)!;
  await askPi(prKey, "old revision");
  await releaseIdlePiSessions(0);
  await registerPiSessionContext(prKey, cwd, { headSha: "second", files: [] });
  assert.equal(await askPi(prKey, "/history"), "[]");
  const sweep = releaseIdlePiSessions(0);
  void disposePiSession(prKey); // Overtakes the sweep before it decides.
  await registerPiSessionContext(prKey, cwd, { headSha: "third", files: [] });
  await sweep;
  assert.equal(await askPi(prKey, "/history"), "[]");
});

test("a stop that failed is retried by the next idle check, and the conversation still resumes", async (t) => {
  const prKey = "github.com/org/repo#148";
  const { processes } = await idleFixture(t, prKey);
  await askPi(prKey, "first");
  const kill = t.mock.method(process, "kill", () => { throw Object.assign(new Error("kill EPERM"), { code: "EPERM" }); });
  await releaseIdlePiSessions(0);
  kill.mock.restore();
  assert.equal(processes().length, 1);
  await releaseIdlePiSessions(0);
  assert.deepEqual(processes(), []);
  assert.equal(await askPi(prKey, "/history"), '["first"]');
});

test("starting, running and queued prompts are never released", async (t) => {
  const prKey = "github.com/org/repo#142";
  const { processes } = await idleFixture(t, prKey);
  let clockAhead = 0;
  const now = Date.now;
  t.mock.method(Date, "now", () => now() + clockAhead);
  let session: PiAgentProcess | undefined;
  const prompt = PiAgentProcess.prototype.prompt;
  t.mock.method(PiAgentProcess.prototype, "prompt", async function (this: PiAgentProcess, message: string) {
    session = this;
    await releaseIdlePiSessions(0); // Handed out, but the model has not started streaming.
    return prompt.call(this, message);
  });
  const answers = Promise.all(["first", "second", "/history"].map((prompt) => askPi(prKey, prompt)));
  let done = false;
  void answers.finally(() => { done = true; }).catch(() => undefined);
  const seen = new Set<string>();
  while (!done) {
    await releaseIdlePiSessions(0);
    if (!done) for (const pid of processes()) seen.add(pid);
    // An idle check settles on microtasks alone; let the process's output through.
    await new Promise((next) => setTimeout(next, 5));
  }
  assert.deepEqual(await answers, ["first", "second", '["first","second"]']);
  assert.equal(seen.size, 1, "one process served all three prompts");

  const hanging = askPi(prKey, "hang");
  while ((await piActivity(prKey)).isStreaming !== true) await new Promise((done) => setTimeout(done, 5));
  await releaseIdlePiSessions(0);
  assert.deepEqual(processes(), [...seen]);
  clockAhead += 3_600_000;
  await abortPiPrompt(prKey, "chat");
  await assert.rejects(hanging, /aborted/);
  await releaseIdlePiSessions(60_000);
  assert.deepEqual(processes(), [...seen], "idle time counts from the end of a long turn");

  session!.isStreaming = true; // A run Pi started by itself, with no prompt of ours pending.
  await releaseIdlePiSessions(0);
  assert.deepEqual(processes(), [...seen]);
  session!.isStreaming = false;
  clockAhead += 3_600_000;
  await releaseIdlePiSessions(60_000);
  assert.deepEqual(processes(), []);
});

test("a prompt that races an idle release is answered with its conversation intact", async (t) => {
  const prKey = "github.com/org/repo#143";
  const { processes } = await idleFixture(t, prKey);
  await askPi(prKey, "first");

  const lateSweep = releaseIdlePiSessions(0);
  assert.equal(await askPi(prKey, "/history"), '["first"]', "asked before the sweep decided");
  await lateSweep;

  const dispose = PiAgentProcess.prototype.dispose;
  let asked: Promise<string[]> | undefined;
  t.mock.method(PiAgentProcess.prototype, "dispose", function (this: PiAgentProcess) {
    const stopping = dispose.call(this);
    asked ??= Promise.all([askPi(prKey, "during the stop"), askPi(prKey, "/history")]);
    return stopping;
  });
  await releaseIdlePiSessions(0);
  assert.deepEqual(await asked, ["during the stop", '["first","/history","during the stop"]']);
  assert.equal(processes().length, 1);
});

test("a released session that fails to restart keeps its conversation for the next try", async (t) => {
  const prKey = "github.com/org/repo#144";
  const { processes, useModel } = await idleFixture(t, prKey);
  await askPi(prKey, "first");
  await releaseIdlePiSessions(0);
  await useModel("openai/missing-extension");
  const shown = async () => ({ id: await piSessionId(prKey, "chat"), steps: (await piTranscript(prKey, "chat")).steps });
  const before = await shown();
  await assert.rejects(askPi(prKey, "fails"), /tool extension did not initialize/);
  assert.ok(before.id != null && before.steps.length > 0);
  assert.deepEqual(await shown(), before, "still readable after the failure");
  await useModel("openai/fixture");
  assert.equal(await askPi(prKey, "/history"), '["first"]');
  assert.equal(processes().length, 1);
});

test("a prewarmed session released before its first prompt starts normally", async (t) => {
  const prKey = "github.com/org/repo#145";
  const { processes } = await idleFixture(t, prKey);
  await piDiagnostics(prKey);
  await releaseIdlePiSessions(0);
  assert.deepEqual(processes(), []);
  assert.equal(await askPi(prKey, "hello"), "hello");
});

test("disposal invalidates queued work before it can create a fallback session", async () => {
  await registerPiSessionContext(key, "/tmp/pi-review-lifecycle", { headSha: "old", files: [] });
  const first = askPi(key, "first");
  const second = askPi(key, "second");
  const results = Promise.allSettled([first, second]);
  await disposePiSession(key);
  for (const result of await results) {
    assert.equal(result.status, "rejected");
    if (result.status === "rejected") assert.match(String(result.reason), /invalidated/);
  }
  assert.equal(piSessionCwd(key), null);
  assert.equal((await piActivity(key)).status, "idle");
});

for (const failure of ["abort", "dispose"] as const) {
  test(`failed headless ${failure} stays a registration barrier until cleanup succeeds on retry`, async (t) => {
    const root = await mkdtemp(resolve(tmpdir(), "pi-review-disposal-retry-"));
    const previousStatePath = process.env.PI_REVIEW_STATE_PATH;
    process.env.PI_REVIEW_STATE_PATH = resolve(root, "state.json");
    const prKey = `github.com/org/repo#${failure === "abort" ? 124 : 125}`;
    let ready!: () => void;
    const created = new Promise<void>((done) => { ready = done; });
    let safe = false, attempts = 0;
    const session = {
      model: null, closed: false,
      async abort() { if (!this.closed && failure === "abort" && !safe) throw new Error("abort failed"); },
      async dispose() { attempts++; this.closed = true; if (failure === "dispose" && !safe) throw new Error("kill EPERM"); },
    };
    t.mock.method(PiAgentProcess, "create", async () => { ready(); return session as never; });
    try {
      await registerPiSessionContext(prKey, root, { headSha: "old", files: [] });
      prewarmPiSession(prKey, ["main-review"]);
      await created;
      await assert.rejects(disposePiSession(prKey), failure === "abort" ? /abort failed/ : /EPERM/);
      await assert.rejects(registerPiSessionContext(prKey, root, { headSha: "new", files: [] }));
      assert.equal(piSessionCwd(prKey), null);
      await assert.rejects(askPi(prKey, "must not start"), /being disposed/);
      safe = true;
      const first = disposePiSession(prKey);
      const concurrent = disposePiSession(prKey);
      assert.equal(first, concurrent);
      await first;
      assert.equal(attempts, 2);
      assert.equal((await piActivity(prKey)).status, "idle");
      await registerPiSessionContext(prKey, root, { headSha: "new", files: [] });
      assert.equal(piSessionCwd(prKey), root);
    } finally {
      safe = true;
      await disposePiSession(prKey);
      if (previousStatePath == null) delete process.env.PI_REVIEW_STATE_PATH;
      else process.env.PI_REVIEW_STATE_PATH = previousStatePath;
      await rm(root, { recursive: true, force: true });
    }
  });
}

for (const concurrent of [false, true]) {
  test(`failed startup retains its unverified process (concurrent disposal: ${concurrent})`, async (t) => {
    const root = await mkdtemp(resolve(tmpdir(), "pi-review-startup-cleanup-"));
    const previousStatePath = process.env.PI_REVIEW_STATE_PATH;
    process.env.PI_REVIEW_STATE_PATH = resolve(root, "state.json");
    const prKey = `github.com/org/repo#${concurrent ? 126 : 127}`;
    let started!: () => void, rejectStartup!: (error: Error) => void;
    const starting = new Promise<void>((done) => { started = done; });
    const startup = new Promise<never>((_, reject) => { rejectStartup = reject; });
    let safe = false;
    const session = {
      closed: true,
      async abort() {},
      async dispose() { if (!safe) throw new Error("cleanup denied"); },
    };
    const create = t.mock.method(PiAgentProcess, "create", async () => { started(); return startup; });
    try {
      await registerPiSessionContext(prKey, root, { headSha: "old", files: [] });
      const prompt = assert.rejects(askPi(prKey, "start"), /startup failed/);
      await starting;
      const disposal = concurrent ? assert.rejects(disposePiSession(prKey), /cleanup denied/) : null;
      rejectStartup(new PiAgentStartupError(session as never, new Error("bad model"), new Error("cleanup denied")));
      await prompt;
      if (disposal != null) await disposal;
      else {
        await assert.rejects(askPi(prKey, "retry"), /cleanup denied/);
        assert.equal(create.mock.callCount(), 1);
        await assert.rejects(disposePiSession(prKey), /cleanup denied/);
      }
      await assert.rejects(registerPiSessionContext(prKey, root, { headSha: "new", files: [] }), /cleanup denied/);
      safe = true;
      await disposePiSessions(); // Shutdown must also retry failed startup ownership.
      await registerPiSessionContext(prKey, root, { headSha: "new", files: [] });
      assert.equal(piSessionCwd(prKey), root);
    } finally {
      safe = true;
      await disposePiSession(prKey);
      if (previousStatePath == null) delete process.env.PI_REVIEW_STATE_PATH;
      else process.env.PI_REVIEW_STATE_PATH = previousStatePath;
      await rm(root, { recursive: true, force: true });
    }
  });
}

test("PR work requires registration, failed creation is evicted, global memory distillation remains explicit", async (t) => {
  const root = await mkdtemp(resolve(tmpdir(), "pi-review-session-lifecycle-"));
  const previousStatePath = process.env.PI_REVIEW_STATE_PATH;
  process.env.PI_REVIEW_STATE_PATH = resolve(root, "state.json");
  const runtime = t.mock.method(PiAgentProcess, "create", async () => { throw new Error("catalog unavailable"); });
  try {
    await assert.rejects(askPi(key, "unregistered"), /Open this pull request/);
    assert.equal(runtime.mock.callCount(), 0);
    await registerPiSessionContext(key, "/tmp/pi-review-lifecycle", { headSha: "new", files: [] });
    await assert.rejects(askPi(key, "first attempt"), /catalog unavailable/);
    await assert.rejects(askPi(key, "retry creation"), /catalog unavailable/);
    assert.equal(runtime.mock.callCount(), 2);
    assert.ok(runtime.mock.calls[0].arguments[0].sessionDir.startsWith(`${root}/state.json.data/`));
    assert.deepEqual(runtime.mock.calls[0].arguments[0].workspace, { prKey: key, root: "/tmp/pi-review-lifecycle", headSha: "new", scope: "chat", changedFiles: [] });
    await assert.rejects(askPi("review-memory", "distill", "review-memory-distill"), /catalog unavailable/);
    assert.equal(runtime.mock.callCount(), 3);
    assert.equal(runtime.mock.calls[2].arguments[0].workspace, undefined);
    await assert.rejects(askPi("review-memory", "chat"), /Open this pull request/);
  } finally {
    await disposePiSession(key);
    await disposePiSession("review-memory");
    if (previousStatePath == null) delete process.env.PI_REVIEW_STATE_PATH;
    else process.env.PI_REVIEW_STATE_PATH = previousStatePath;
    await rm(root, { recursive: true, force: true });
  }
});

test("a pass terminal resolves exactly its pass's saved session file, and refuses one that is gone", async (t) => {
  const root = await mkdtemp(resolve(tmpdir(), "pi-review-pass-file-"));
  const previous = process.env.PI_REVIEW_STATE_PATH;
  process.env.PI_REVIEW_STATE_PATH = resolve(root, "state.json");
  t.after(async () => {
    if (previous == null) delete process.env.PI_REVIEW_STATE_PATH; else process.env.PI_REVIEW_STATE_PATH = previous;
    await rm(root, { recursive: true, force: true });
  });
  const prKey = "github.com/org/repo#7";
  const dir = resolve(`${process.env.PI_REVIEW_STATE_PATH}.data`, "pi-sessions", "github.com-org-repo-7--main-review-pass-2");
  await mkdir(dir, { recursive: true });
  const older = "01a28695-ef3e-71ff-963a-cd6fdd2c434f";
  const newer = "01a28c2f-21a2-7448-b4d2-cfea2361df24";
  await writeFile(resolve(dir, `2026-12-18T00-00-00-000Z_${older}.jsonl`), "{}\n");
  await writeFile(resolve(dir, `2026-12-19T00-00-00-000Z_${newer}.jsonl`), "{}\n");
  assert.equal(passSessionFile(prKey, passTerminalSession("main-review-pass-2", older)), resolve(dir, `2026-12-18T00-00-00-000Z_${older}.jsonl`), "the named run's session, not the newest");
  assert.equal(passSessionFile(prKey, "main"), null, "not a pass session");
  assert.throws(() => passSessionFile(prKey, passTerminalSession("main-review-pass-2", "01a2deadbeef")), /no longer available/);
  assert.throws(() => passSessionFile(prKey, passTerminalSession("focus-review", older)), /no longer available/);
});
