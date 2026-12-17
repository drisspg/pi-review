import assert from "node:assert/strict";
import test from "node:test";

import { createSerialRefresh } from "../../web/src/lib/serial-refresh.js";

function harness() {
  const requests: Array<{ mode: string; resolve: (body: string) => void }> = [];
  const applied: string[] = [];
  const busy: boolean[] = [];
  const refresher = createSerialRefresh<string, string>({
    fetch: (mode) => new Promise((resolve) => requests.push({ mode, resolve })),
    apply: (data) => { applied.push(data); return true; },
    onBusy: (value) => busy.push(value),
  });
  return { requests, applied, busy, refresher };
}
const tick = () => new Promise((resolve) => setImmediate(resolve));

test("a refresh asked for while one is in flight runs once more afterwards", async () => {
  const { requests, applied, refresher } = harness();
  const first = refresher.refresh("reset", "activity");
  await refresher.refresh("activity", "activity");
  await refresher.refresh("activity", "activity");
  assert.equal(requests.length, 1, "serial, never concurrent");
  requests[0].resolve("one");
  await tick();
  assert.deepEqual(requests.map((r) => r.mode), ["reset", "activity"], "the follow-up never repeats a reset");
  requests[1].resolve("two");
  await first;
  assert.deepEqual(applied, ["one", "two"]);
});

test("a snapshot requested before a local write is discarded and fetched again", async () => {
  const { requests, applied, busy, refresher } = harness();
  const done = refresher.refresh("activity", "activity");
  refresher.invalidate(); // e.g. a comment edit GitHub accepted after this request left
  requests[0].resolve("stale body");
  await tick();
  assert.deepEqual(applied, [], "the stale snapshot never reaches the view");
  requests[1].resolve("edited body");
  await done;
  assert.deepEqual(applied, ["edited body"]);
  assert.deepEqual(busy, [true, false]);
});

test("a result for another view stops the loop", async () => {
  const requests: Array<(body: string) => void> = [];
  const refresher = createSerialRefresh<string, string>({ fetch: () => new Promise((resolve) => requests.push(resolve)), apply: () => false });
  const done = refresher.refresh("activity", "activity");
  await refresher.refresh("activity", "activity");
  requests[0]("other PR");
  await done;
  assert.equal(requests.length, 1);
});
