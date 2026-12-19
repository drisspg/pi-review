import assert from "node:assert/strict";
import test from "node:test";

import { parsePassTerminalSession, passTerminalSession, type ReviewProgress } from "../../src/analysis-types.js";
import { discoveryCounts, laterStageInSession, passModel, pipelineSummary, spanMs, stageState } from "../../web/src/lib/review-pipeline.js";

const at = (seconds: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, seconds)).toISOString();
const progress: ReviewProgress = {
  stages: [{ stage: "discovery", startedAt: at(0), finishedAt: at(300) }, { stage: "verification", startedAt: at(300) }, { stage: "synthesis" }],
  passes: [
    { side: "General", index: 1, model: "meta-opus/claude-opus-5-5", status: "complete", startedAt: at(0), finishedAt: at(120) },
    { side: "General", index: 2, model: "plugboard-codex/gpt-6.2-astra", status: "running", startedAt: at(0) },
    { side: "Focus", index: 1, status: "timed out", startedAt: at(0), finishedAt: at(300) },
    { side: "Focus", index: 2, status: "failed", startedAt: at(0), finishedAt: at(5), error: "crashed" },
  ],
};

test("pipeline stages and passes read as a viewer follows them", () => {
  assert.deepEqual(progress.stages.map(stageState), ["done", "current", "pending"]);
  assert.equal(stageState({ stage: "discovery", startedAt: at(0), finishedAt: at(1), failed: true }), "failed");
  const continued: ReviewProgress = { ...progress, stages: [{ stage: "discovery", startedAt: at(0), finishedAt: at(1) }, { stage: "verification", startedAt: at(1), purpose: "focus-review-pass-2" }] };
  assert.equal(laterStageInSession(continued, "focus-review-pass-2")?.stage, "verification", "a pass whose session verification continued");
  assert.equal(laterStageInSession(continued, "focus-review"), undefined);
  assert.deepEqual(progress.passes.map(passModel), ["Opus", "Astra", "Pass 1", "Pass 2"], "a pass without a model is named by its number");
  assert.deepEqual(discoveryCounts(progress), { finished: 3, total: 4 });
  assert.equal(spanMs(at(0), undefined, Date.parse(at(42))), 42_000, "a running span counts to now");
  assert.equal(spanMs(undefined, undefined, 0), undefined);
});

test("the finished summary counts passes, problems and wall time", () => {
  const done: ReviewProgress = { ...progress, stages: progress.stages.map((entry, index) => ({ ...entry, startedAt: at(index * 300), finishedAt: at(index * 300 + 300) })) };
  assert.equal(pipelineSummary(done, ms => `${ms / 1000}s`), "4 passes · 1 timed out · 1 failed · 900s");
  assert.equal(pipelineSummary({ stages: [{ stage: "discovery" }], passes: [done.passes[0]] }, String), "1 pass", "no wall time before any stage ends");
});

test("a pass terminal session names one discovery pass's exact Pi session", () => {
  const id = "01a28695-ef3e-71ff-963a-cd6fdd2c434f";
  for (const purpose of ["main-review", "focus-review", "main-review-pass-2", "focus-review-pass-12"]) assert.deepEqual(parsePassTerminalSession(passTerminalSession(purpose, id)), { purpose, sessionId: id });
  for (const session of ["main", `pass-chat--${id}`, `pass-review-distill--${id}`, "pass-main-review", `pass-main-review--../${id}`, `pass-main-review--${id}/x`, `main-review--${id}`]) assert.equal(parsePassTerminalSession(session), null, session);
});
