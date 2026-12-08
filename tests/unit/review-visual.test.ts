import assert from "node:assert/strict";
import test from "node:test";
import { parseReviewVisual } from "../../src/review-visual.js";

test("visual lanes preserve readable labels and step values across clipboard line endings", () => {
  assert.deepEqual(parseReviewVisual("Base: x: 1 → 2\r\nHEAD: x: 1 → 3"), [
    { label: "Base", steps: ["x: 1", "2"] }, { label: "HEAD", steps: ["x: 1", "3"] },
  ]);
  // Spaced arrows separate steps, so an arrow inside a step stays in it.
  assert.deepEqual(parseReviewVisual("Base: K/V → micro_gemm FP8→FP32 loads → out\nHEAD: 1 → 2")?.[0].steps, ["K/V", "micro_gemm FP8→FP32 loads", "out"]);
  // Lanes may run a little past the prompt's 2–4 steps.
  assert.equal(parseReviewVisual("Base: 1 → 2 → 3 → 4 → 5 → 6\nHEAD: 1 → 2")?.[0].steps.length, 6);
  for (const lane of ["Base: no transition", "Base: 1 -> 2", "Base: 1 → 2 → 3 → 4 → 5 → 6 → 7", "Base: → 2"]) {
    assert.equal(parseReviewVisual(lane + "\nHEAD: 1 → 2"), null);
  }
});
