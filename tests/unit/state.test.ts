import assert from "node:assert/strict";
import test from "node:test";

import { createStateStore } from "../../src/state.js";
import type { AppState, StoredPullRequest } from "../../src/types.js";

const paths = {
  statePath: "/tmp/pi-review-state/state.json",
  reviewMemoryNotesPath: "/tmp/agent_notes/findings/pi_review_preferences.md",
  reviewProfilePath: "/tmp/agent_notes/findings/pi_review_profile.md",
};

function emptyState(): AppState {
  return { prs: [], fileReviews: [], draftReviews: [], endedDrafts: [], focusScans: [], aiReviews: [], guideReviews: [], overviews: [], explains: [], reviewMemory: [], reviewProfile: null };
}

function fakeRuntime(initialState?: Partial<AppState>) {
  const files = new Map<string, string>();
  const mkdirs: string[] = [];
  const writes: Array<{ path: string; data: string }> = [];
  const renames: Array<{ oldPath: string; newPath: string }> = [];
  let uuidIndex = 0;
  if (initialState != null) files.set(paths.statePath, JSON.stringify(initialState));
  return {
    files,
    mkdirs,
    writes,
    renames,
    runtime: {
      exists(path: string) {
        return files.has(path);
      },
      async mkdir(path: string) {
        mkdirs.push(path);
      },
      now() {
        return "2026-06-04T00:00:00.000Z";
      },
      async readFile(path: string) {
        const value = files.get(path);
        assert.notEqual(value, undefined, `missing fake file ${path}`);
        return value as string;
      },
      async rename(oldPath: string, newPath: string) {
        const value = files.get(oldPath);
        assert.notEqual(value, undefined, `missing fake temp file ${oldPath}`);
        renames.push({ oldPath, newPath });
        files.set(newPath, value as string);
        files.delete(oldPath);
      },
      uuid() {
        uuidIndex += 1;
        return `uuid-${uuidIndex}`;
      },
      async writeFile(path: string, data: string) {
        writes.push({ path, data });
        files.set(path, data);
      },
    },
  };
}

function pr(overrides: Partial<StoredPullRequest> = {}): StoredPullRequest {
  return {
    key: "github.com/pytorch/pytorch#1",
    ref: { host: "github.com", owner: "pytorch", repo: "pytorch", number: 1 },
    url: "https://github.com/pytorch/pytorch/pull/1",
    title: "PR",
    body: null,
    state: "open",
    author: "alice",
    baseSha: "base",
    headSha: "head",
    filesChanged: 1,
    existingCommentCount: 0,
    lastOpenedAt: "2026-06-03T00:00:00.000Z",
    lastReviewedHeadSha: null,
    lastReviewEvent: null,
    reviewDecision: null,
    ...overrides,
  };
}

test("PR archives remain discoverable after draft clearing, HEAD updates, cleanup and restart", async () => {
  const archive: AppState["reviewMemory"][number] = { id: "original-feedback", prKey: "target", headSha: "old-head", event: "COMMENT", body: "Fix the empty case", comments: [{ path: "old.ts", line: 7, side: "RIGHT", body: "Handle zero rows" }], disposition: "archived", createdAt: "then" };
  const others = Array.from({ length: 250 }, (_, i) => ({ ...archive, id: `other-${i}`, prKey: "other" }));
  const { runtime, writes } = fakeRuntime({ ...emptyState(), reviewMemory: [...others, { ...archive, id: "published", disposition: "published" }, archive] });
  const store = createStateStore(runtime, paths);
  await store.clearDraftReview("target");
  await store.upsertPullRequest({ ...pr(), key: "target", headSha: "new-head" });
  await store.removePullRequest("target");
  const beforeRead = writes.length;
  const restarted = createStateStore(runtime, paths);
  assert.deepEqual(await restarted.listArchivedReviews("target"), [archive]);
  assert.equal(writes.length, beforeRead, "archive lookup is read-only");
});

test("state store returns normalized empty state when no state file exists", async () => {
  const { runtime } = fakeRuntime();

  assert.deepEqual(await createStateStore(runtime, paths).readState(), emptyState());
});

test("state store normalizes partial persisted state", async () => {
  const { runtime } = fakeRuntime({ prs: [pr()] });

  assert.deepEqual(await createStateStore(runtime, paths).readState(), { ...emptyState(), prs: [pr()] });
});

test("upsertPullRequest preserves previous review metadata and writes atomically", async () => {
  const existing = pr({ lastReviewedHeadSha: "reviewed", lastReviewEvent: "COMMENT", reviewDecision: "APPROVED" });
  const incoming = pr({ headSha: "new-head", reviewDecision: null });
  const { runtime, files, mkdirs, writes, renames } = fakeRuntime({ ...emptyState(), prs: [existing] });

  const saved = await createStateStore(runtime, paths).upsertPullRequest(incoming);
  const persisted = JSON.parse(files.get(paths.statePath) ?? "{}") as AppState;

  assert.equal(saved.headSha, "new-head");
  assert.equal(saved.lastReviewedHeadSha, "reviewed");
  assert.equal(saved.lastReviewEvent, "COMMENT");
  assert.equal(saved.reviewDecision, "APPROVED");
  assert.deepEqual(mkdirs, ["/tmp/pi-review-state"]);
  assert.equal(writes[0]?.path, "/tmp/pi-review-state/state.json.uuid-1.tmp");
  assert.deepEqual(renames, [{ oldPath: "/tmp/pi-review-state/state.json.uuid-1.tmp", newPath: paths.statePath }]);
  assert.equal(persisted.prs[0]?.headSha, "new-head");
});

test("state store serializes concurrent mutations without losing updates", async () => {
  const { runtime } = fakeRuntime(emptyState());
  const store = createStateStore(runtime, paths);
  const second = pr({
    key: "github.com/pytorch/pytorch#2",
    ref: { host: "github.com", owner: "pytorch", repo: "pytorch", number: 2 },
    url: "https://github.com/pytorch/pytorch/pull/2",
  });

  await Promise.all([store.upsertPullRequest(pr()), store.upsertPullRequest(second)]);

  assert.deepEqual((await store.listRecentPullRequests()).map((stored) => stored.key).sort(), ["github.com/pytorch/pytorch#1", "github.com/pytorch/pytorch#2"]);
});

test("saveReviewProfile trims text, records source count, and writes profile note", async () => {
  const { runtime, files } = fakeRuntime({ ...emptyState(), reviewMemory: [{ prKey: "a", event: "COMMENT", body: "body", comments: [], id: "memory", createdAt: "then" }] });

  const profile = await createStateStore(runtime, paths).saveReviewProfile("  profile text  ");

  assert.deepEqual(profile, { text: "profile text", sourceRecordCount: 1, updatedAt: "2026-06-04T00:00:00.000Z" });
  assert.equal(files.get(paths.reviewProfilePath), "profile text");
});

test("saveReviewMemory assigns metadata, prepends records, and writes preference prompt", async () => {
  const { runtime, files } = fakeRuntime({ ...emptyState(), reviewMemory: [{ prKey: "old", event: "COMMENT", body: "old", comments: [], id: "old-id", createdAt: "then" }] });

  const saved = await createStateStore(runtime, paths).saveReviewMemory({ prKey: "new", event: "APPROVE", body: "new body", comments: [{ path: "a.ts", line: 10, startLine: null, side: "RIGHT", body: "inline" }], disposition: "archived" });
  const persisted = JSON.parse(files.get(paths.statePath) ?? "{}") as AppState;

  assert.equal(saved.id, "uuid-1");
  assert.equal(saved.createdAt, "2026-06-04T00:00:00.000Z");
  assert.equal(persisted.reviewMemory[0]?.prKey, "new");
  assert.match(files.get(paths.reviewMemoryNotesPath) ?? "", /archived locally/);
  assert.match(files.get(paths.reviewMemoryNotesPath) ?? "", /a\.ts:10: inline/);
});

test("AI drafts remain archived but do not crowd personal notes out of review prompts", async () => {
  const record = { id: "old", prKey: "old", headSha: "base", createdAt: "then", event: "APPROVE" as const, body: "config before land; the rest is cleanup", comments: [] };
  const disclosures = ["#### AI-assisted", "_AI-drafted; I've reviewed and agree._", "> AI-assisted suggestion:", "> AI-generated draft:", "> **Non-blocking follow-up — AI-assisted investigation:**"];
  const newer = Array.from({ length: 12 }, (_, i) => ({ ...record, id: String(i), prKey: "recent", body: "", disposition: "archived" as const,
    comments: [{ path: "a.ts", line: 1, side: "RIGHT" as const, body: disclosures[i % disclosures.length] + "\n\nAdd another guard" }] }));
  newer[0].comments.push({ path: "b.ts", line: 2, side: "RIGHT", body: "AI-assisted reviews ignore the opt-out: please fix before landing." });
  const store = createStateStore(fakeRuntime({ reviewMemory: [...newer, record] }).runtime, paths);
  const prompt = await store.currentReviewMemoryPrompt();
  assert.ok(prompt.includes(record.body));
  assert.ok(prompt.includes("AI-assisted reviews ignore the opt-out: please fix before landing."));
  assert.ok(!prompt.includes("Add another guard"));
  assert.deepEqual(await store.listArchivedReviews("recent"), newer);
});

test("saveDraftReview replaces the PR draft and persists empty drafts", async () => {
  const { runtime } = fakeRuntime(emptyState());
  const store = createStateStore(runtime, paths);
  const first = { prKey: "pr", headSha: "head", event: "COMMENT" as const, body: "overall", comments: [{ id: "1", path: "a.ts", line: 4, side: "RIGHT" as const, body: "note" }] };
  const empty = { ...first, event: "APPROVE" as const, body: "", comments: [] };

  assert.deepEqual(await store.saveDraftReview(first), { ...first, updatedAt: runtime.now() });
  assert.deepEqual(await store.getDraftReview("pr"), { ...first, updatedAt: runtime.now() });
  await store.saveDraftReview({ ...empty, deletedIds: ["1"] });

  assert.deepEqual(await store.getDraftReview("pr"), { ...empty, updatedAt: runtime.now() });
  assert.equal((await store.readState()).draftReviews.length, 1);
});

test("a page's save keeps drafts it has not seen, and deletes the ones it removed", async () => {
  const draft = (id: string, body = id) => ({ id, path: "a.ts", line: 4, side: "RIGHT" as const, body });
  const page = { prKey: "pr", headSha: "head", event: "COMMENT" as const, body: "" };
  const store = createStateStore(fakeRuntime(emptyState()).runtime, paths);
  await store.saveDraftReview({ ...page, comments: [draft("mine"), draft("removed")] });
  const { comment: fromPi } = await store.appendDraftReviewComment("pr", "head", { path: "a.ts", line: 9, side: "RIGHT", body: "Pi's" });

  const saved = await store.saveDraftReview({ ...page, comments: [draft("mine", "edited")], deletedIds: ["removed"] });
  assert.deepEqual(saved.comments, [draft("mine", "edited"), fromPi]);
  assert.deepEqual((await store.saveDraftReview({ ...page, comments: [], deletedIds: ["mine", "removed", fromPi.id] })).comments, []);
});

test("a page that does not say what it deleted, as before an upgrade, deletes nothing", async () => {
  const draft = (id: string, body = id) => ({ id, path: "a.ts", line: 4, side: "RIGHT" as const, body });
  const page = { prKey: "pr", headSha: "head", event: "COMMENT" as const };
  const store = createStateStore(fakeRuntime(emptyState()).runtime, paths);
  await store.saveDraftReview({ ...page, body: "", comments: [draft("shown"), draft("written elsewhere")], deletedIds: [] });

  const saved = await store.saveDraftReview({ ...page, body: "Summary", comments: [draft("shown", "edited")] });
  assert.deepEqual([saved.body, saved.comments], ["Summary", [draft("shown", "edited"), draft("written elsewhere")]]);
});

test("ending a review removes what it took, and keeps what was written since", async () => {
  const draft = (id: string, body = id, startLine: number | null = null) => ({ id, path: "a.ts", line: 4, startLine, side: "RIGHT" as const, body });
  const page = { prKey: "pr", headSha: "head", event: "COMMENT" as const, body: "", comments: [draft("sent"), draft("unsaved edit"), draft("edited since"), draft("one-line range", "x", 4)] };
  const { runtime } = fakeRuntime(emptyState());
  const store = createStateStore(runtime, paths);
  await store.saveDraftReview(page);
  // The page publishes an edit and a summary it has not saved. The drafts it knows the server to have say so.
  const ended = { event: "APPROVE" as const, body: "Summary", comments: [draft("sent"), draft("unsaved edit", "newer"), draft("edited since"), draft("one-line range", "x")] };
  await store.saveDraftReview({ ...page, comments: [draft("sent"), draft("unsaved edit"), draft("edited since", "reworded"), draft("one-line range", "x", 4), draft("added since")] });

  const left = await store.endDraftReview("pr", { ended, known: [page] });
  assert.deepEqual(left, { ...page, comments: [draft("edited since", "reworded"), draft("added since")], updatedAt: runtime.now(), ended });
  const { ended: _ended, ...stored } = left;
  assert.deepEqual(await store.getDraftReview("pr"), stored);

  await store.saveDraftReview({ ...page, comments: [], body: "Another summary", deletedIds: ["edited since", "added since", "sent", "unsaved edit", "one-line range"] });
  assert.equal((await store.endDraftReview("pr", { ended, known: [page] })).body, "Another summary", "written on another page, which the ending one had not seen");
  const nothing = await store.endDraftReview("pr", { ended: { ...ended, body: "Another summary", comments: [] }, known: [] });
  assert.deepEqual([nothing.headSha, nothing.body, nothing.comments], ["", "", []]);
  assert.equal(await store.getDraftReview("pr"), null);
});

test("a draft that was published, archived or discarded does not come back with a page's late save, unless it was reworded", async () => {
  const draft = (id: string, body = id) => ({ id, path: "a.ts", line: 4, side: "RIGHT" as const, body });
  const page = { prKey: "pr", headSha: "head", event: "COMMENT" as const, body: "" };
  const { runtime } = fakeRuntime(emptyState());
  await createStateStore(runtime, paths).endDraftReview("pr", { ended: { ...page, comments: [draft("published"), draft("reworded")] }, known: [] });
  // The page may come back days later, after a restart.
  const store = createStateStore(runtime, paths);
  await store.saveDraftReview({ ...page, comments: [draft("reworded", "by another page"), draft("discarded later")] });

  const late = await store.saveDraftReview({ ...page, comments: [draft("published"), draft("reworded"), draft("new")] });
  assert.deepEqual(late.comments, [draft("new"), draft("reworded", "by another page"), draft("discarded later")]);
  assert.deepEqual(late.ended, { comments: [draft("published"), draft("reworded")] }, "so the page drops them too");
  assert.equal("ended" in (await store.getDraftReview("pr"))!, false);
  assert.deepEqual(await store.endedDrafts("pr", [draft("published"), draft("new")]), [draft("published")]);
  assert.deepEqual(await store.endedDrafts("another pr", [draft("published")]), []);

  await store.clearDraftReview("pr");
  assert.deepEqual((await store.saveDraftReview({ ...page, comments: [draft("discarded later")] })).comments, []);
});

test("appendDraftReviewComment preserves review fields, avoids duplicates, and rejects mismatched draft heads", async () => {
  const existing = { prKey: "pr", headSha: "head", event: "REQUEST_CHANGES" as const, body: "overall", comments: [{ id: "local-1", path: "a.ts", line: 4, side: "RIGHT" as const, body: "existing" }], updatedAt: "first" };
  const { runtime } = fakeRuntime({ ...emptyState(), draftReviews: [existing] });
  const store = createStateStore(runtime, paths);
  const input = { path: "b.ts", line: 8, startLine: 7, side: "RIGHT" as const, body: "model draft" };

  const created = await store.appendDraftReviewComment("pr", "head", input);
  const duplicate = await store.appendDraftReviewComment("pr", "head", input);
  await assert.rejects(store.appendDraftReviewComment("pr", "next", { ...input, body: "new head" }), /Stale draft append/);

  assert.equal(created.created, true);
  assert.equal(created.comment.id, "pi-uuid-1");
  assert.equal(created.draftReview.event, "REQUEST_CHANGES");
  assert.equal(created.draftReview.body, "overall");
  assert.deepEqual(created.draftReview.comments.map((comment) => comment.body), ["existing", "model draft"]);
  assert.equal(duplicate.created, false);
  assert.equal(duplicate.comment.id, created.comment.id);
  assert.deepEqual(await store.getDraftReview("pr"), created.draftReview);
});

test("draft comments can be edited in place and deleted without touching the rest of the review", async () => {
  const existing = { prKey: "pr", headSha: "head", event: "REQUEST_CHANGES" as const, body: "overall", comments: [{ id: "pi-1", path: "a.ts", line: 4, side: "RIGHT" as const, body: "old" }, { id: "local-2", path: "b.ts", line: 8, side: "RIGHT" as const, body: "mine" }], updatedAt: "first" };
  const { runtime } = fakeRuntime({ ...emptyState(), draftReviews: [existing] });
  const store = createStateStore(runtime, paths);

  const edited = await store.updateDraftReviewComment("pr", "pi-1", "  new text  ");
  assert.deepEqual(edited.comment, { id: "pi-1", path: "a.ts", line: 4, side: "RIGHT", body: "new text" });
  await assert.rejects(store.updateDraftReviewComment("pr", "pi-1", "   "), /empty/);
  await assert.rejects(store.updateDraftReviewComment("pr", "missing", "x"), /No review draft missing/);

  const deleted = await store.deleteDraftReviewComment("pr", "local-2");
  assert.equal(deleted.comment.body, "mine");
  const stored = await store.getDraftReview("pr");
  assert.deepEqual(stored?.comments.map((comment) => [comment.id, comment.body]), [["pi-1", "new text"]]);
  assert.deepEqual([stored?.event, stored?.body], ["REQUEST_CHANGES", "overall"]);
  await assert.rejects(store.deleteDraftReviewComment("pr", "local-2"), /No review draft/);
});

test("clearDraftReview removes only the submitted PR draft", async () => {
  const first = { prKey: "first", headSha: "head", event: "COMMENT" as const, body: "", comments: [], updatedAt: "first" };
  const second = { ...first, prKey: "second" };
  const { runtime } = fakeRuntime({ ...emptyState(), draftReviews: [first, second] });
  const store = createStateStore(runtime, paths);

  await store.clearDraftReview("first");

  assert.equal(await store.getDraftReview("first"), null);
  assert.deepEqual(await store.getDraftReview("second"), second);
});

test("saveOverview preserves generations for the same head", async () => {
  const { runtime } = fakeRuntime(emptyState());
  const store = createStateStore(runtime, paths);

  const first = await store.saveOverview({ prKey: "pr", headSha: "head", answer: "first" });
  const second = await store.saveOverview({ prKey: "pr", headSha: "head", answer: "second" });

  assert.notEqual(second.id, first.id);
  assert.equal((await store.listOverviews("pr")).length, 2);
  assert.equal((await store.listOverviews("pr"))[0].answer, "second");
});

test("text explanations are kept apart from overview pages and leave with their PR", async () => {
  // A state file from before explanations existed has no `explains` key.
  const { runtime } = fakeRuntime({ prs: [] });
  const store = createStateStore(runtime, paths);
  await store.saveOverview({ prKey: "pr", headSha: "head", answer: "<!doctype html>" });
  await store.saveExplain({ prKey: "pr", headSha: "head", answer: "first" });
  await store.saveExplain({ prKey: "pr", headSha: "head", answer: "second" });
  await store.saveExplain({ prKey: "other", headSha: "head", answer: "other" });

  assert.deepEqual((await store.listExplains("pr")).map((record) => record.answer), ["second", "first"]);
  assert.deepEqual((await store.listOverviews("pr")).map((record) => record.answer), ["<!doctype html>"]);
  await store.removePullRequest("pr");
  assert.deepEqual(await store.listExplains("pr"), []);
  assert.equal((await store.listExplains("other")).length, 1);
});

test("saveGuideReview persists step states and drops them when the answer changes", async () => {
  const { runtime } = fakeRuntime(emptyState());
  const store = createStateStore(runtime, paths);

  const saved = await store.saveGuideReview({ prKey: "pr", headSha: "head", answer: "guide", stepStates: { "s1": { reviewed: true, updatedAt: "t1" } } });
  const progressOnly = await store.saveGuideReview({ id: saved.id, prKey: "pr", headSha: "head", answer: "guide" });
  const regenerated = await store.saveGuideReview({ prKey: "pr", headSha: "head", answer: "different" });

  assert.deepEqual(saved.stepStates, { s1: { reviewed: true, updatedAt: "t1" } });
  assert.deepEqual(progressOnly.stepStates, { s1: { reviewed: true, updatedAt: "t1" } });
  assert.equal(regenerated.stepStates, undefined);
});

test("saveGuideReview preserves generations for the same head", async () => {
  const { runtime } = fakeRuntime(emptyState());
  const store = createStateStore(runtime, paths);

  const first = await store.saveGuideReview({ prKey: "pr", headSha: "head", answer: "first" });
  const second = await store.saveGuideReview({ prKey: "pr", headSha: "head", answer: "second" });

  assert.notEqual(second.id, first.id);
  assert.equal((await store.listGuideReviews("pr")).length, 2);
  assert.equal((await store.listGuideReviews("pr"))[0].answer, "second");
});

test("saveFocusScan updates existing records and caps scans per PR", async () => {
  const focusScans = Array.from({ length: 20 }, (_, index) => ({ id: `old-${index}`, prKey: "pr", headSha: "head", answer: `${index}`, areaStates: {}, createdAt: `2026-06-03T00:00:${String(index).padStart(2, "0")}.000Z`, updatedAt: `2026-06-03T00:00:${String(index).padStart(2, "0")}.000Z` }));
  const { runtime } = fakeRuntime({ ...emptyState(), focusScans });
  const store = createStateStore(runtime, paths);

  const saved = await store.saveFocusScan({ prKey: "pr", headSha: "head", answer: "new", areaStates: {} });
  const scans = await store.listFocusScans("pr");

  assert.equal(saved.id, "uuid-1");
  assert.equal(scans.length, 20);
  assert.equal(scans[0]?.answer, "new");
  assert.equal(scans.some((scan) => scan.id === "old-0"), false);
});

test("upsertPullRequest backfills reviewed head from the newest review memory record", async () => {
  const memory = { id: "m1", prKey: pr().key, headSha: "archived-head", event: "COMMENT" as const, body: "", comments: [], createdAt: "then" };
  const { runtime } = fakeRuntime({ ...emptyState(), reviewMemory: [memory] });

  const saved = await createStateStore(runtime, paths).upsertPullRequest(pr({ headSha: "new-head" }));

  assert.equal(saved.lastReviewedHeadSha, "archived-head");
  assert.equal(saved.lastReviewEvent, "COMMENT");
});

for (const kind of ["focus", "guide"] as const) {
  test(`${kind} progress preserves historical identity and generation order`, async () => {
    const { runtime } = fakeRuntime();
    const store = createStateStore(runtime, paths);
    const save = kind === "focus" ? store.saveFocusScan : store.saveGuideReview;
    const provenance = { runId: "run-old", version: 1, model: "test-model", thinkingLevel: "medium" };
    const first = await save({ prKey: "pr", headSha: "old", answer: "old answer", areaStates: {}, createdAt: "2026-01-01", provenance });
    assert.deepEqual(first.provenance, provenance);
    const second = await save({ prKey: "pr", headSha: "new", answer: "new answer", areaStates: {}, createdAt: "2026-02-01" });
    const updated = kind === "focus"
      ? await store.updateFocusScanProgress({ prKey: "pr", id: first.id, areaStates: { a: { viewed: true, collapsed: true, updatedAt: "now" } } })
      : await store.updateGuideReviewProgress({ prKey: "pr", id: first.id, stepStates: { a: { reviewed: true, updatedAt: "now" } } });
    assert.equal(updated.headSha, "old");
    assert.equal(updated.answer, "old answer");
    assert.equal(updated.createdAt, first.createdAt);
    assert.deepEqual(updated.provenance, provenance);
    const records = kind === "focus" ? await store.listFocusScans("pr") : await store.listGuideReviews("pr");
    assert.deepEqual(records.map((record) => record.id), [second.id, first.id]);
    await assert.rejects(save({ ...first, headSha: "new", areaStates: {} }), /immutable/i);
    await assert.rejects(save({ ...first, answer: "changed", areaStates: {} }), /immutable/i);
    await assert.rejects(save({ ...first, provenance: { ...provenance, runId: "another-run" }, areaStates: {} }), /immutable/i);
    await assert.rejects(save({ ...first, createdAt: "later", areaStates: {} }), /immutable/i);
    const before = await store.readState();
    await assert.rejects(kind === "focus"
      ? store.updateFocusScanProgress({ prKey: "other", id: first.id, areaStates: {} })
      : store.updateGuideReviewProgress({ prKey: "other", id: first.id, stepStates: {} }), /not found/i);
    assert.deepEqual(await store.readState(), before);
  });
}

test("guide progress from two tabs marking different stops keeps both marks", async () => {
  const { runtime } = fakeRuntime();
  const store = createStateStore(runtime, paths);
  const guide = await store.saveGuideReview({ prKey: "pr", headSha: "head", answer: "guide", stepStates: { a: { reviewed: true, updatedAt: "t0" } } });
  await Promise.all([
    store.updateGuideReviewProgress({ prKey: "pr", id: guide.id, stepStates: { b: { reviewed: true, updatedAt: "t1" } } }),
    store.updateGuideReviewProgress({ prKey: "pr", id: guide.id, stepStates: { c: { reviewed: true, updatedAt: "t2" } } }),
  ]);
  // A later un-mark of one stop changes only that stop.
  const updated = await store.updateGuideReviewProgress({ prKey: "pr", id: guide.id, stepStates: { a: { reviewed: false, updatedAt: "t3" } } });
  assert.deepEqual(updated.stepStates, { a: { reviewed: false, updatedAt: "t3" }, b: { reviewed: true, updatedAt: "t1" }, c: { reviewed: true, updatedAt: "t2" } });
  assert.deepEqual((await store.listGuideReviews("pr"))[0]?.stepStates, updated.stepStates);
});

test("a legacy full-snapshot progress write cannot undo a newer mark from another tab", async () => {
  const { runtime } = fakeRuntime();
  const store = createStateStore(runtime, paths);
  const at = (minute: number) => `2026-01-01T00:0${minute}:00.000Z`;
  const guide = await store.saveGuideReview({ prKey: "pr", headSha: "head", answer: "guide", stepStates: { a: { reviewed: true, updatedAt: at(0) } } });
  // A current tab un-marks stop a.
  await store.updateGuideReviewProgress({ prKey: "pr", id: guide.id, stepStates: { a: { reviewed: false, updatedAt: at(1) } } });
  // An older tab, loaded before that, marks b and sends its whole snapshot, still holding a as reviewed.
  const legacySnapshot = { a: { reviewed: true, updatedAt: at(0) }, b: { reviewed: true, updatedAt: at(2) } };
  const updated = await store.updateGuideReviewProgress({ prKey: "pr", id: guide.id, stepStates: legacySnapshot });
  assert.deepEqual(updated.stepStates, { a: { reviewed: false, updatedAt: at(1) }, b: { reviewed: true, updatedAt: at(2) } });
  // The legacy whole-record progress save merges the same way.
  const resaved = await store.saveGuideReview({ ...guide, stepStates: { ...legacySnapshot, c: { reviewed: true, updatedAt: at(3) } } });
  assert.deepEqual(resaved.stepStates, { ...updated.stepStates, c: { reviewed: true, updatedAt: at(3) } });
});

test("draft append checks current HEAD after queued PR and human draft mutations", async () => {
  const { runtime } = fakeRuntime();
  const store = createStateStore(runtime, paths);
  const current = pr({ headSha: "new" });
  const input = { path: "a.ts", line: 1, side: "RIGHT" as const, body: "stale model" };
  const draft = { prKey: current.key, headSha: "new", event: "APPROVE" as const, body: "human", comments: [{ ...input, body: "human", id: "human" }] };
  const writes = [store.upsertPullRequest(current), store.saveDraftReview(draft)];
  await assert.rejects(store.appendDraftReviewComment(current.key, "old", input), /stale/i);
  await Promise.all(writes);
  assert.deepEqual(await store.getDraftReview(current.key), { ...draft, updatedAt: runtime.now() });
  await assert.rejects(store.saveDraftReview({ ...draft, headSha: "old", body: "delayed autosave" }), /Stale draft save/);
  assert.deepEqual(await store.getDraftReview(current.key), { ...draft, updatedAt: runtime.now() });
  await store.clearDraftReview(current.key);
  await assert.rejects(store.appendDraftReviewComment(current.key, "old", input), /stale/i);
  assert.equal(await store.getDraftReview(current.key), null);
  assert.equal((await store.appendDraftReviewComment(current.key, "new", input)).created, true);
});

test("a failed state write leaves the previous review pair intact after restart", async () => {
  const { runtime } = fakeRuntime(emptyState());
  const store = createStateStore(runtime, paths);
  const base = { prKey: "pr", headSha: "head", answer: "verdict" };
  const { review, scan } = await store.saveReviewPair({ review: base, scan: { ...base, answer: "No focus areas found.", areaStates: {} } });
  const failing = createStateStore({ ...runtime, rename: async () => { throw Error("disk full"); } }, paths);
  await assert.rejects(failing.saveReviewPair({ review: { ...base, answer: "replacement" }, scan: { ...base, answer: "new finding", areaStates: {} } }), /disk full/);
  const restarted = createStateStore(runtime, paths);
  assert.deepEqual(await restarted.listAiReviews("pr"), [review]);
  assert.deepEqual(await restarted.listFocusScans("pr"), [scan]);
});

test("AI review saves preserve immutable content and provenance", async () => {
  const { runtime } = fakeRuntime();
  const store = createStateStore(runtime, paths);
  const provenance = { runId: "run", version: 1, model: "test-model", thinkingLevel: "medium" };
  const first = await store.saveAiReview({ prKey: "pr", headSha: "head", answer: "answer", provenance, messages: [{ role: "pi", text: "answer" }] });
  const saved = await store.saveAiReview({ id: first.id, prKey: "pr", headSha: "head", answer: "answer" });
  assert.deepEqual(saved, first);
  await assert.rejects(store.saveAiReview({ ...first, answer: "changed" }), /immutable/i);
  await assert.rejects(store.saveAiReview({ ...first, messages: [] }), /immutable/i);
  await assert.rejects(store.saveAiReview({ ...first, provenance: { ...provenance, version: 2 } }), /immutable/i);
  assert.deepEqual(await store.listAiReviews("pr"), [first]);
});
