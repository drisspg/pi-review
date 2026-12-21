#!/usr/bin/env node
/** Offline launcher fixture: real pipes and tool HTTP calls, no model or GitHub traffic. */
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
const option = (name) => args[args.indexOf(name) + 1];
if (option("--mode") !== "rpc") throw new Error("Expected RPC launch");
// Simulate losing Pi's startup trust-file lock race for the first N launches.
const lockFailures = process.env.PI_FIXTURE_LOCK_FAILURES_FILE;
if (lockFailures) {
  const remaining = Number(readFileSync(lockFailures, "utf8"));
  if (remaining > 0) {
    writeFileSync(lockFailures, String(remaining - 1));
    process.stderr.write('error: Lock file is already being held\n  file: "/tmp/.pi/agent", code: "ELOCKED"\n');
    process.exit(1);
  }
}
const state = {
  model: { provider: option("--provider"), id: option("--model"), name: "Fixture" },
  thinkingLevel: option("--thinking"), isStreaming: false,
};
let history = [];
/** Like Pi, name the file after the session id but write it only once there is an answer to save. */
function newSession() {
  state.sessionId = randomUUID();
  state.sessionFile = join(option("--session-dir"), `fixture_${state.sessionId}.jsonl`);
  history = [];
}
if (args.includes("--session")) {
  state.sessionFile = option("--session");
  ({ sessionId: state.sessionId, history } = JSON.parse(readFileSync(state.sessionFile, "utf8")));
} else newSession();
const launchModel = state.model, launchThinking = state.thinkingLevel;
const headers = { authorization: `Bearer ${process.env.PI_REVIEW_TOOL_TOKEN}`, "content-type": "application/json" };
const endpoint = process.env.PI_REVIEW_TOOL_URL;
const tools = (await (await fetch(`${endpoint}/tools`, { headers })).json()).tools;
async function registerTools() {
  await fetch(`${endpoint}/metadata`, { method: "POST", headers, body: JSON.stringify({ tools, activeTools: tools.map((tool) => tool.name) }) });
}
if (state.model.id !== "missing-extension") await registerTools();
if (state.model.id === "fallback") state.model.provider = "personal";
// Like a launcher that routes one provider to another (e.g. openai -> plugboard-codex).
if (state.model.provider === "openai" && state.model.id === "routed") state.model.provider = "plugboard-codex";

/** Emit complete JSON records, optionally splitting a UTF-8 character across pipe writes. */
function emit(packet, split = false) {
  const buffer = Buffer.from(JSON.stringify(packet) + "\n");
  const at = split ? buffer.indexOf(Buffer.from("é")) + 1 : buffer.length;
  process.stdout.write(buffer.subarray(0, at));
  if (at < buffer.length) process.stdout.write(buffer.subarray(at));
}
const assistant = (text, stopReason = "stop") => ({ role: "assistant", content: [{ type: "text", text }], stopReason });

/** Fake a retry, custom tool call, and final settlement as distinct lifecycle events. */
async function handle(command) {
  const reply = (data) => emit({ type: "response", id: command.id, success: true, data });
  if (command.type === "get_state") return reply(state);
  if (command.type === "new_session") {
    if (state.model.id === "cancel-switch") return reply({ cancelled: true });
    if (state.isStreaming) throw new Error("Cannot replace an active turn");
    newSession();
    state.model = launchModel;
    state.thinkingLevel = launchThinking;
    if (launchModel.id !== "missing-rebound-extension") await registerTools();
    return reply({ cancelled: false });
  }
  if (command.type === "get_available_models") return reply({ models: [state.model] });
  if (command.type === "get_available_thinking_levels") return reply({ levels: ["off", "low", "high"] });
  if (command.type === "set_model") { state.model = { provider: command.provider, id: command.modelId }; return reply(state.model); }
  if (command.type === "set_thinking_level") { state.thinkingLevel = command.level; return reply(); }
  if (command.type === "abort") {
    state.isStreaming = false;
    emit({ type: "message_end", message: assistant("", "aborted") });
    emit({ type: "agent_settled" });
    return reply();
  }
  if (command.type !== "prompt") throw new Error(`Unexpected command ${command.type}`);
  reply();
  if (command.message === "exit") return process.exit(7);
  if (command.message === "/handled") return;
  state.isStreaming = true;
  emit({ type: "agent_start" });
  if (command.message === "hang") return;
  emit({ type: "message_end", message: { ...assistant("", "error"), errorMessage: "retry me" } });
  emit({ type: "agent_end", willRetry: true });
  await new Promise((resolve) => setTimeout(resolve, 30));
  if (tools.length) {
    const result = await (await fetch(`${endpoint}/execute`, { method: "POST", headers, body: JSON.stringify({ name: tools[0].name, id: "tool-1", params: { value: command.message } }) })).json();
    emit({ type: "tool_execution_end", toolName: tools[0].name, toolCallId: "tool-1", result: result.result, isError: false });
  }
  const answer = command.message === "/history" ? JSON.stringify(history) : command.message;
  history.push(command.message);
  writeFileSync(state.sessionFile, JSON.stringify({ sessionId: state.sessionId, history }));
  emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: answer } }, true);
  emit({ type: "message_end", message: assistant(answer) }, true);
  emit({ type: "agent_end", willRetry: false });
  state.isStreaming = false;
  emit({ type: "agent_settled" });
}

process.stdout.write("fixture launcher banner\n");
let input = "";
process.stdin.setEncoding("utf8").on("data", (chunk) => {
  input += chunk;
  let end;
  while ((end = input.indexOf("\n")) !== -1) {
    const line = input.slice(0, end);
    input = input.slice(end + 1);
    void handle(JSON.parse(line));
  }
});
