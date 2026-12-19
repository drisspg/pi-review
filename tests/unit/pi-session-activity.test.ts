import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createPiSessionActivity, piSessionDirName, userTurnTimes } from "../../src/pi-session-activity.js";

const line = (role: string, timestamp: string) => JSON.stringify({ type: "message", timestamp, message: { role, content: "x" } });

test("only the reviewer's own turns count, and torn lines are skipped", () => {
  const jsonl = [line("user", "2026-12-08T10:00:00Z"), line("assistant", "2026-12-08T10:01:00Z"), JSON.stringify({ type: "custom", timestamp: "2026-12-08T10:02:00Z", data: "user" }), line("user", "2026-12-08T10:05:00Z"), '{"type":"message","timestamp":"2026-12-08T10:09'].join("\n");
  assert.deepEqual(userTurnTimes(jsonl), ["2026-12-08T10:00:00Z", "2026-12-08T10:05:00Z"]);
});

test("a forked session counts only turns after the fork, not the copied source's", () => {
  const header = JSON.stringify({ type: "session", id: "f", timestamp: "2026-12-08T11:00:00Z", parentSession: "/sessions/pass.jsonl" });
  const jsonl = [header, line("user", "2026-12-08T10:00:00Z"), line("assistant", "2026-12-08T10:30:00Z"), line("user", "2026-12-08T11:02:00Z")].join("\n");
  assert.deepEqual(userTurnTimes(jsonl), ["2026-12-08T11:02:00Z"]);
});

test("Pi names a cwd's session directory by its path", () => {
  assert.equal(piSessionDirName("/Users/me/Library/Caches/pi-review/worktrees/github.com/o/r/pr-5"), "--Users-me-Library-Caches-pi-review-worktrees-github.com-o-r-pr-5--");
});

test("session files are found recursively per PR, filtered by mtime, and re-read only when changed", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-session-activity-"));
  try {
    const live = join(root, "terminals", "inline-1");
    await mkdir(live, { recursive: true });
    const file = join(live, "a.jsonl");
    await writeFile(file, line("user", "2026-12-08T10:00:00Z"));
    const stale = join(root, "terminals", "old.jsonl");
    await writeFile(stale, line("user", "2026-01-01T10:00:00Z"));
    await utimes(stale, new Date("2026-01-01T10:00:00Z"), new Date("2026-01-01T10:00:00Z"));
    const list = createPiSessionActivity(async () => [{ prKey: "github.com/o/r#5", dirs: [join(root, "terminals"), join(root, "missing")] }, { prKey: "github.com/o/r#6", dirs: [] }]);

    assert.deepEqual(await list("2026-12-01T00:00:00Z"), [{ prKey: "github.com/o/r#5", turns: ["2026-12-08T10:00:00Z"] }]);
    assert.equal((await list(null))[0].turns.length, 2, "without a start, older files count too");
    await writeFile(file, [line("user", "2026-12-08T10:00:00Z"), line("user", "2026-12-08T10:03:00Z")].join("\n"));
    assert.deepEqual((await list("2026-12-01T00:00:00Z"))[0].turns, ["2026-12-08T10:00:00Z", "2026-12-08T10:03:00Z"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
