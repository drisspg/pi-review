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

test("a result for another view stops, unless a refresh was asked for meanwhile", async () => {
  const requests: Array<(body: string) => void> = [];
  const applied: string[] = [];
  let view = "A";
  const refresher = createSerialRefresh<string, string>({ fetch: () => new Promise((resolve) => requests.push(resolve)), apply: (data) => { if (!data.startsWith(view)) return false; applied.push(data); return true; } });
  let done = refresher.refresh("activity", "activity");
  requests[0]("A stale after switching");
  view = "B";
  await done;
  assert.equal(requests.length, 1, "nothing more for a view nobody asked about");

  done = refresher.refresh("activity", "activity");
  view = "C";
  await refresher.refresh("activity", "activity"); // e.g. a reply posted on the new PR
  requests[1]("B snapshot");
  await new Promise((resolve) => setImmediate(resolve));
  requests[2]("C snapshot");
  await done;
  assert.deepEqual(applied, ["C snapshot"], "the new view's refresh is not dropped");
});

test("a reset asked for during a refresh is not downgraded", async () => {
  const modes: string[] = [];
  const requests: Array<(body: string) => void> = [];
  const refresher = createSerialRefresh<string, string>({ fetch: (mode) => { modes.push(mode); return new Promise((resolve) => requests.push(resolve)); }, apply: () => true, stronger: (a, b) => (a === "reset" || b === "reset" ? "reset" : a) });
  const done = refresher.refresh("activity", "activity");
  await refresher.refresh("reset", "activity");
  await refresher.refresh("activity", "activity");
  requests[0]("one");
  await new Promise((resolve) => setImmediate(resolve));
  requests[1]("two");
  await done;
  assert.deepEqual(modes, ["activity", "reset"]);
});
