import assert from "node:assert/strict";
import test from "node:test";

import { createPiTerminalApi } from "../../src/pi-terminal-api.js";

test("Pi terminal API validates and deletes a persisted session", async () => {
  const calls: Array<[string, string]> = [];
  const api = createPiTerminalApi({
    async deleteSession(prKey, session) {
      calls.push([prKey, session]);
    },
    async openInHerdr() { throw new Error("unused"); },
    async closeInHerdr() { throw new Error("unused"); },
  });

  assert.deepEqual(await api.remove({ prKey: " github.com/org/repo#1 ", session: " inline-1 " }), { ok: true });
  assert.deepEqual(calls, [["github.com/org/repo#1", "inline-1"]]);
  await assert.rejects(() => api.remove({ prKey: "pr" }), /Expected terminal prKey and session/);
});

test("opening in Herdr takes a PR revision and pane, and rejects what a browser terminal would reject", async () => {
  const calls: unknown[] = [];
  const api = createPiTerminalApi({
    async deleteSession() {},
    async closeInHerdr(...args) { calls.push(args); },
    async openInHerdr(request, pane) { calls.push([request, pane]); return { terminal: "t1", action: "launched" }; },
  });
  assert.deepEqual(await api.openInHerdr({ prKey: "github.com/org/repo#1", headSha: "abc1234", pane: "p1" }), { terminal: "t1", action: "launched" });
  assert.deepEqual(calls, [[{ prKey: "github.com/org/repo#1", session: "main", headSha: "abc1234" }, "p1"]]);
  await assert.rejects(api.openInHerdr({ prKey: "github.com/org/../repo#1", headSha: "abc1234" }), /valid prKey/);
  await assert.rejects(api.openInHerdr({ prKey: "github.com/org/repo#1" }), /Expected prKey and headSha/);
  await assert.rejects(api.openInHerdr({ prKey: "github.com/org/repo#1", headSha: "abc1234", pane: 3 }), /pane id/);
  assert.equal(calls.length, 1);
  await api.closeInHerdr({ input: "https://github.com/org/repo/pull/1" });
  await api.closeInHerdr({ input: "https://github.com/org/repo/pull/1", whileWorking: true });
  assert.deepEqual(calls.slice(1), [["github.com/org/repo#1", false], ["github.com/org/repo#1", true]]);
});
