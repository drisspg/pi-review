import assert from "node:assert/strict";
import test from "node:test";

import { createPiApi } from "../../src/pi-api.js";
function fakeDeps() {
  const calls: string[] = [];
  return {
    calls,
    deps: {
      async askPi(prKey: string, prompt: string, purpose?: string) {
        calls.push(`ask:${prKey}:${prompt}:${purpose}`);
        return "answer";
      },
      async piDiagnostics(prKey: string) {
        calls.push(`diagnostics:${prKey}`);
        return { ok: true };
      },
      async setPiModel(prKey: string, provider: string, modelId: string, thinkingLevel?: string) {
        calls.push(`model:${prKey}:${provider}:${modelId}:${thinkingLevel}`);
        return { modelId };
      },
    },
  };
}

test("Pi API transcript validates payload and delegates read-only", async () => {
  const { deps } = fakeDeps();
  const asked: string[] = [];
  const api = createPiApi({ ...deps, piTranscript: async (prKey, purpose) => { asked.push(`${prKey}:${purpose}`); return { steps: [] }; } });
  assert.deepEqual(await api.transcript({ prKey: "pr", purpose: "focus-review-pass-2" }), { transcript: { steps: [] } });
  assert.deepEqual(asked, ["pr:focus-review-pass-2"]);
  await assert.rejects(api.transcript({ prKey: "pr" }), /Expected prKey and purpose/);
});

test("Pi API ask validates payload and delegates to askPi", async () => {
  const { deps, calls } = fakeDeps();

  assert.deepEqual(await createPiApi(deps).ask({ prKey: "pr", prompt: "prompt", purpose: "chat" }), { answer: "answer" });
  assert.deepEqual(calls, ["ask:pr:prompt:chat"]);
});

test("Pi API diagnostics and model routes delegate with validation", async () => {
  const { deps, calls } = fakeDeps();
  const api = createPiApi(deps);

  assert.deepEqual(await api.diagnostics({ prKey: "pr" }), { diagnostics: { ok: true } });
  assert.deepEqual(await api.setModel({ prKey: "pr", provider: "openai", modelId: "gpt", thinkingLevel: "low" }), { diagnostics: { modelId: "gpt" } });
  assert.deepEqual(calls, ["diagnostics:pr", "model:pr:openai:gpt:low"]);
});

test("Pi API rejects invalid payloads", async () => {
  const api = createPiApi(fakeDeps().deps);

  await assert.rejects(api.ask({ prKey: "pr" }), /Expected prKey and prompt/);
  await assert.rejects(api.diagnostics({}), /Expected prKey/);
  await assert.rejects(api.setModel({ prKey: "pr", provider: "openai" }), /Expected prKey, provider, and modelId/);
});
