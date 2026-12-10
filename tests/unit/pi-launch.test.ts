import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";

import { modelDisplayName } from "../../src/model-name.js";
import { DEFAULT_REVIEW_FANOUT, piLaunch, piModelArgs, piModelCandidates, piModelLabel, piThinkingLevel, readPiLauncherCommand, readPiReviewLocalConfig, reviewFanoutFor } from "../../src/pi-launch.js";

test("review fan-out: pass 1 keeps reviewModel, extra passes cycle their own models, bad counts are refused", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-fanout-"));
  try {
    const configPath = join(dir, "config.json");
    const config = (value: unknown) => writeFile(configPath, JSON.stringify({ model: "google/neon", reviewModel: "anthropic/opus", reviewFanout: value }));
    await config({ general: 3, focus: 3, deadlineMinutes: 15, extraPassModels: ["openai/astra", "google/neon"] });
    const local = readPiReviewLocalConfig(configPath);
    assert.deepEqual(local.reviewFanout && { ...local.reviewFanout, extraPassModels: local.reviewFanout.extraPassModels?.map(m => m.id) }, { general: 3, focus: 3, deadlineMinutes: 15, extraPassModels: ["astra", "neon"] });
    const model = (purpose: string) => piModelCandidates(dir, purpose, dir, local).map(m => m.id).join();
    assert.equal(model("focus-review"), "opus", "pass 1 also verifies, on the review model");
    assert.equal(model("main-review"), "opus");
    assert.equal(model("focus-review-pass-2"), "astra");
    assert.equal(model("main-review-pass-3"), "neon");
    assert.equal(model("focus-review-pass-4"), "astra", "extra models cycle");
    assert.equal(model("chat"), "neon");
    assert.deepEqual(reviewFanoutFor({}), { general: 3, focus: 3, deadlineMinutes: 15 }, "fan-out is the default");
    assert.deepEqual(reviewFanoutFor(readPiReviewLocalConfig(join(dir, "missing.json"))), DEFAULT_REVIEW_FANOUT, "including without a config file");
    // Missing fields take the default, so naming one field never quietly turns fan-out off.
    for (const [partial, resolved] of [
      [{ deadlineMinutes: 10 }, { general: 3, focus: 3, deadlineMinutes: 10 }],
      [{ general: 2 }, { general: 2, focus: 3, deadlineMinutes: 15 }],
      [{ general: 1, focus: 1 }, { general: 1, focus: 1 }],
      [{ general: 1, focus: 1, deadlineMinutes: 20 }, { general: 1, focus: 1, deadlineMinutes: 20 }],
    ] as const) {
      await config(partial);
      assert.deepEqual(reviewFanoutFor(readPiReviewLocalConfig(configPath)), resolved, JSON.stringify(partial));
    }
    assert.equal(piModelCandidates(dir, "main-review-pass-2", dir, readPiReviewLocalConfig(configPath)).map(m => m.id).join(), "opus", "without extra models every pass uses reviewModel");
    for (const bad of [{ general: 0 }, { focus: 6 }, { general: 1.5 }, { deadlineMinutes: 0 }, { deadlineMinutes: 1e6 }, { deadline: 15 }, null, [], 3]) {
      await config(bad);
      assert.throws(() => readPiReviewLocalConfig(configPath), /reviewFanout/, JSON.stringify(bad));
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Pi launch preserves the authenticated wrapper and removes parent session identity", () => {
  const env = { PI_BIN: "/user/pi-work", SHELL: "/bin/zsh", PI_SESSION_ID: "parent", PI_SESSION_FILE: "/parent.jsonl", PI_BINARY_OVERRIDE: "/fork", PATH: ["/repo/node_modules/.bin", "/user/bin"].join(delimiter) };
  const args = ["--name", "spaces; $(not a command)"];
  const launch = piLaunch(args, env, null);
  assert.equal(launch.command, "/user/pi-work");
  assert.deepEqual(launch.args, args);
  assert.equal(launch.env.PI_BINARY_OVERRIDE, "/fork");
  assert.equal(launch.env.PATH, "/user/bin");
  assert.equal(launch.env.PI_SESSION_ID, undefined);
  assert.equal(launch.env.PI_SESSION_FILE, undefined);
  assert.equal(env.PI_SESSION_ID, "parent");
  assert.equal(piLaunch(args, env, "/local/pi").command, "/local/pi");
  assert.equal(piLaunch(args, {}, "~/bin/pi").command, join(homedir(), "bin/pi"));
  assert.equal(piLaunch(args, { ...env, PI_REVIEW_PI_COMMAND: "/explicit/pi" }, "/local/pi").command, "/explicit/pi");
});

test("model display names use the model's family word", () => {
  assert.equal(modelDisplayName("gemini-4-neon"), "Neon");
  assert.equal(modelDisplayName("gpt-6.2-astra"), "Astra");
  assert.equal(modelDisplayName("claude-opus-5-5"), "Opus");
  assert.equal(modelDisplayName("o3"), "o3");
  assert.equal(modelDisplayName("meta-opus/claude-opus-5-5"), "Opus", "a provider prefix is ignored");
  assert.equal(modelDisplayName("gpt-4o"), "gpt-4o", "a vendor prefix alone is not a family name");
  assert.equal(modelDisplayName("gemini-3-pro-preview"), "gemini-3-pro-preview", "qualifiers are not family names");
});

test("Pi launch never evaluates shell syntax or starts interactive shell helpers", () => {
  const args = ["--append-system-prompt", "hello; $(touch unwanted)"];
  const launch = piLaunch(args, { SHELL: "/bin/zsh", PATH: "/missing-bin" }, null);
  assert.equal(launch.command, "pi");
  assert.deepEqual(launch.args, args);
});

test("Pi model selection follows global settings, ignores PR settings, and fails closed on malformed configuration", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-review-model-"));
  const agentDir = join(root, "agent");
  const cwd = join(root, "pr");
  try {
    await mkdir(agentDir);
    const localConfig = join(root, ".pi-review.local.json");
    assert.equal(readPiLauncherCommand(localConfig), null);
    await writeFile(localConfig, JSON.stringify({ piCommand: "~/bin/pi-work" }));
    assert.equal(readPiLauncherCommand(localConfig), "~/bin/pi-work");
    await writeFile(localConfig, JSON.stringify({ piCommand: "" }));
    assert.throws(() => readPiLauncherCommand(localConfig), /piCommand/);
    await writeFile(localConfig, JSON.stringify({ model: "gpt-6-astra" }));
    assert.throws(() => readPiReviewLocalConfig(localConfig), /provider\/id/);
    await writeFile(localConfig, JSON.stringify({ model: ["plugboard-codex/gpt-6-astra", "openai/gpt-6-astra"] }));
    assert.deepEqual(readPiReviewLocalConfig(localConfig).models, [{ provider: "plugboard-codex", id: "gpt-6-astra" }, { provider: "openai", id: "gpt-6-astra" }]);
    assert.deepEqual(readPiReviewLocalConfig(localConfig).model, { provider: "plugboard-codex", id: "gpt-6-astra" }, "the first entry is the one requested");
    await writeFile(localConfig, JSON.stringify({ model: ["plugboard-codex/gpt-6-astra", "bad"] }));
    assert.throws(() => readPiReviewLocalConfig(localConfig), /provider\/id/);
    await writeFile(localConfig, JSON.stringify({ activityLedgerPath: "~/vault/review_activity.jsonl" }));
    assert.equal(readPiReviewLocalConfig(localConfig).activityLedgerPath, "~/vault/review_activity.jsonl");
    await writeFile(localConfig, JSON.stringify({ activityLedgerPath: "" }));
    assert.throws(() => readPiReviewLocalConfig(localConfig), /activityLedgerPath/);
    await writeFile(localConfig, JSON.stringify({ model: "openai/gpt-6-astra", thinkingLevel: "high" }));
    const local = readPiReviewLocalConfig(localConfig);
    assert.equal(piThinkingLevel("medium", local), "high");
    assert.equal(piThinkingLevel("medium", {}), "medium");
    await mkdir(join(cwd, ".pi"), { recursive: true });
    await writeFile(join(cwd, ".pi", "settings.json"), JSON.stringify({ defaultProvider: "untrusted", defaultModel: "untrusted" }));
    assert.deepEqual(piModelArgs(cwd, agentDir, {}), []);
    await writeFile(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "openai", defaultModel: "gpt-6-astra" }));
    assert.deepEqual(piModelArgs(cwd, agentDir, {}), ["--provider", "openai", "--model", "gpt-6-astra"]);
    await writeFile(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "anthropic", defaultModel: "claude-fable-5-1" }));
    assert.deepEqual(piModelArgs(cwd, agentDir, {}), ["--provider", "anthropic", "--model", "claude-fable-5-1"]);
    assert.deepEqual(piModelArgs(cwd, agentDir, local), ["--provider", "openai", "--model", "gpt-6-astra"]);
    assert.equal(piModelLabel(cwd, agentDir, { model: { provider: "google", id: "gemini-4-neon" } }), "Neon", "the label names the model the runs actually use");
    assert.equal(piModelLabel(cwd, agentDir, {}), "Fable", "falls back to the global default like piModelArgs");
    await writeFile(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "openai" }));
    assert.throws(() => piModelArgs(cwd, agentDir, {}), /both defaultProvider and defaultModel/);
    await writeFile(join(agentDir, "settings.json"), "invalid json");
    assert.throws(() => piModelArgs(cwd, agentDir, {}), /Cannot read Pi settings/);
    assert.equal(piModelLabel(cwd, agentDir, {}), "Pi", "a status label never throws");
    const previous = process.env.PI_REVIEW_LOCAL_CONFIG;
    process.env.PI_REVIEW_LOCAL_CONFIG = localConfig;
    try {
      await writeFile(localConfig, "{ truncated");
      assert.equal(piModelLabel(cwd, agentDir), "Pi", "nor does a half-written local config");
    } finally {
      if (previous === undefined) delete process.env.PI_REVIEW_LOCAL_CONFIG;
      else process.env.PI_REVIEW_LOCAL_CONFIG = previous;
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
