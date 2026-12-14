import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test, { type TestContext } from "node:test";

import { CACHE_LOCK, cacheGit, createCheckoutCache, ownCheckoutCache } from "../../src/checkout-cache.js";
import { createWorktreeService } from "../../src/worktrees.js";
import type { PullRequestRef } from "../../src/types.js";

const ref: PullRequestRef = { host: "github.com", owner: "fixture", repo: "project", number: 1 };
const runtime = { git: cacheGit, users: async () => [] as string[] };
const commitOptions = ["-c", "user.name=Cache Test", "-c", "user.email=cache-test@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null"];

async function commit(cwd: string, message: string): Promise<string> {
  await cacheGit([...commitOptions, "commit", "-m", message], cwd);
  return cacheGit(["rev-parse", "HEAD"], cwd);
}

async function initRepository(path: string): Promise<void> {
  await mkdir(path, { recursive: true });
  await cacheGit(["init", "--initial-branch=main", "--template="], path);
  await writeFile(resolve(path, "README.md"), "base content\n");
  await writeFile(resolve(path, ".gitignore"), "ignored.log\n");
  await cacheGit(["add", "."], path);
  await commit(path, "Initial commit");
}

async function fixture(t: TestContext) {
  // Canonicalize /var on macOS so Git's worktree paths match the fixture paths.
  const directory = await realpath(await mkdtemp(resolve(tmpdir(), "pi-review-checkout-cache-")));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const root = resolve(directory, "storage");
  const origin = resolve(directory, "origin");
  await initRepository(origin);
  await cacheGit(["checkout", "--detach"], origin);
  await writeFile(resolve(origin, "README.md"), "PR content\n");
  await cacheGit(["add", "README.md"], origin);
  const head = await commit(origin, "PR-only commit");
  await cacheGit(["update-ref", "refs/pull/1/head", head], origin);
  await cacheGit(["checkout", "main"], origin);

  const service = createWorktreeService({
    exists: existsSync,
    realpath,
    git: (args, cwd) => cacheGit(args[0] === "clone" ? ["clone", "--template=", ...args.slice(1)] : args, cwd ?? directory),
    async mkdir(path) { await mkdir(path, { recursive: true }); },
  }, root);
  const release = ownCheckoutCache(root);
  try {
    await service.preparePrWorktree(ref, origin, head);
  } finally {
    release();
  }

  // Legacy storage can colocate durable state/sessions with disposable checkouts.
  const state = resolve(root, "state.json");
  const session = resolve(root, "pi-sessions", "review.jsonl");
  await mkdir(resolve(session, ".."), { recursive: true });
  await writeFile(state, '{"drafts":[{"body":"keep my review"}]}\n');
  await writeFile(session, '{"type":"message","text":"keep my session"}\n');
  const sentinels = await Promise.all([state, session].map((path) => readFile(path)));
  const metadataRoot = resolve(directory, "durable-metadata");
  return {
    directory, root, origin, head, service, state, session, sentinels, metadataRoot,
    cache: createCheckoutCache(root, runtime, metadataRoot),
    repo: service.repoDirForRef(ref),
    worktree: service.worktreeDirForRef(ref),
    repoId: "repos/github.com/fixture/project",
    worktreeId: "worktrees/github.com/fixture/project/pr-1",
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function assertSentinels(f: Fixture): Promise<void> {
  assert.deepEqual(await Promise.all([f.state, f.session].map((path) => readFile(path))), f.sentinels);
}

async function assertRefused(f: Fixture, id: string, reason: RegExp): Promise<void> {
  const inventory = await f.cache.inventory();
  assert.deepEqual(inventory.blockers, []);
  const entry = inventory.entries.find((candidate) => candidate.id === id);
  assert.ok(entry, `missing inventory entry ${id}`);
  assert.match(entry.reasons.join("; "), reason);
  await assert.rejects(f.cache.evict(id, true), reason);
  if (id === f.worktreeId) {
    const release = ownCheckoutCache(f.root);
    try { await assert.rejects(f.cache.deleteWorktree(id), reason); } finally { release(); }
  }
  assert.ok(existsSync(entry.path));
  assert.equal(existsSync(resolve(f.root, CACHE_LOCK)), false);
  await assertSentinels(f);
}

for (const legacy of [false, true]) {
  test(`server deletion preserves Sapling state outside evictable trees (legacy root: ${legacy})`, async (t) => {
    const f = await fixture(t);
    const gitDir = await cacheGit(["rev-parse", "--absolute-git-dir"], f.worktree);
    await mkdir(resolve(gitDir, "sl/store"), { recursive: true });
    await writeFile(resolve(gitDir, "sl/store/dirstate"), "preserve Sapling state");
    const metadataRoot = legacy ? resolve(f.root, "checkout-metadata") : f.metadataRoot;
    const cache = createCheckoutCache(f.root, runtime, metadataRoot);
    const release = ownCheckoutCache(f.root);
    try {
      await cache.deleteWorktree(f.worktreeId);
      assert.equal(existsSync(f.worktree), false);
      const parent = resolve(metadataRoot, f.worktreeId);
      const versions = await readdir(parent);
      assert.equal(versions.length, 1);
      assert.equal(await readFile(resolve(parent, versions[0], "sl/store/dirstate"), "utf8"), "preserve Sapling state");
      await assertSentinels(f);
    } finally { release(); }
  });
}

for (const problem of ["local commit", "recovery directory failure", "symlink", "destination inside checkout", "destination inside Git metadata"] as const) {
  test(`Sapling preservation does not bypass ${problem} protection`, async (t) => {
    const f = await fixture(t);
    const gitDir = await cacheGit(["rev-parse", "--absolute-git-dir"], f.worktree);
    await mkdir(resolve(gitDir, "sl"));
    await writeFile(resolve(gitDir, "sl/config-git-user"), "metadata");
    let cache = f.cache;
    if (problem === "local commit") {
      await writeFile(resolve(f.worktree, "README.md"), "local work");
      await cacheGit(["add", "README.md"], f.worktree);
      await commit(f.worktree, "Unpublished work");
    } else if (problem === "recovery directory failure") {
      await writeFile(f.metadataRoot, "not a directory");
    } else if (problem === "symlink") {
      await symlink(resolve(gitDir, "sl/config-git-user"), resolve(gitDir, "sl/link"));
    } else {
      // Canonical aliases must not hide either directory removed by git worktree remove.
      const alias = resolve(f.directory, "metadata-alias");
      await symlink(problem === "destination inside checkout" ? f.worktree : gitDir, alias, "dir");
      cache = createCheckoutCache(f.root, runtime, resolve(alias, "recovery"));
    }
    const beforeWorktree = await readdir(f.worktree);
    const beforeGitDir = await readdir(gitDir);
    const release = ownCheckoutCache(f.root);
    try {
      await assert.rejects(cache.deleteWorktree(f.worktreeId), problem === "local commit" ? /local commits/ : problem === "symlink" ? /symlink/ : problem.startsWith("destination inside") ? /outside the checkout/ : /ENOTDIR/);
      assert.deepEqual(await readdir(f.worktree), beforeWorktree);
      assert.deepEqual(await readdir(gitDir), beforeGitDir);
      assert.ok(existsSync(f.worktree));
      assert.equal(await readFile(resolve(gitDir, "sl/config-git-user"), "utf8"), "metadata");
      await assertSentinels(f);
    } finally { release(); }
  });
}

for (const afterCopy of [false, true]) {
  test(`Sapling metadata users block deletion (arrive after copy: ${afterCopy})`, async (t) => {
    const f = await fixture(t);
    const gitDir = await cacheGit(["rev-parse", "--absolute-git-dir"], f.worktree);
    await mkdir(resolve(gitDir, "sl"));
    await writeFile(resolve(gitDir, "sl/dirstate"), "metadata");
    let metadataProbes = 0;
    const cache = createCheckoutCache(f.root, { ...runtime, users: async (path) => {
      if (path === gitDir && (++metadataProbes > 1 || !afterCopy)) return ["Sapling process still open"];
      return [];
    } }, f.metadataRoot);
    const release = ownCheckoutCache(f.root);
    try {
      await assert.rejects(cache.deleteWorktree(f.worktreeId), /Sapling process still open/);
      assert.ok(existsSync(f.worktree));
      assert.equal(await readFile(resolve(gitDir, "sl/dirstate"), "utf8"), "metadata");
      assert.equal(existsSync(f.metadataRoot), afterCopy);
    } finally { release(); }
  });
}

/** Mirror real checkouts, where agent_space/ is ignored by .gitignore or global excludes. */
async function addAgentSpace(f: Fixture, ignored = true): Promise<string> {
  if (ignored) {
    await mkdir(resolve(f.repo, ".git/info"), { recursive: true });
    await writeFile(resolve(f.repo, ".git/info/exclude"), "agent_space/\n");
  }
  await mkdir(resolve(f.worktree, "agent_space/repro"), { recursive: true });
  await writeFile(resolve(f.worktree, "agent_space/repro/probe.py"), "print('keep my repro')\n");
  return resolve(f.worktree, "agent_space/repro/probe.py");
}

test("server deletion copies ignored agent_space/ to durable storage before removing the checkout", async (t) => {
  const f = await fixture(t);
  await addAgentSpace(f);
  // Offline inventory/eviction cannot preserve it, so they still name it as the blocker.
  const inventory = await f.cache.inventory();
  assert.match(inventory.entries.find((entry) => entry.id === f.worktreeId)?.reasons.join("; ") ?? "", /agent_space\/ \(1 ignored file\)/);
  const release = ownCheckoutCache(f.root);
  try {
    await f.cache.deleteWorktree(f.worktreeId);
    assert.equal(existsSync(f.worktree), false);
    const parent = resolve(f.metadataRoot, f.worktreeId);
    const [version] = await readdir(parent);
    assert.equal(await readFile(resolve(parent, version, "agent_space/repro/probe.py"), "utf8"), "print('keep my repro')\n");
    assert.equal(JSON.parse(await readFile(resolve(parent, version, "manifest.json"), "utf8")).kind, "agent_space");
    await assertSentinels(f);
  } finally { release(); }
});

for (const problem of ["untracked agent_space", "other ignored file", "symlink", "symlinked agent_space", "nested agent_space", "write after copy"] as const) {
  test(`agent_space/ preservation does not bypass ${problem} protection`, async (t) => {
    const f = await fixture(t);
    const probe = await addAgentSpace(f, problem !== "untracked agent_space");
    if (problem === "other ignored file") await writeFile(resolve(f.worktree, "ignored.log"), "keep me\n");
    if (problem === "symlink") await symlink(resolve(f.worktree, "README.md"), resolve(f.worktree, "agent_space/link"));
    if (problem === "symlinked agent_space" || problem === "nested agent_space") {
      // The real directory moves elsewhere in the checkout; only a top-level directory qualifies.
      await mkdir(resolve(f.worktree, "sub"));
      await rename(resolve(f.worktree, "agent_space"), resolve(f.worktree, "sub/agent_space"));
      if (problem === "symlinked agent_space") await symlink(resolve(f.worktree, "sub/agent_space"), resolve(f.worktree, "agent_space"), "dir");
      await writeFile(resolve(f.repo, ".git/info/exclude"), "agent_space\n");
    }
    let probes = 0;
    const cache = problem !== "write after copy" ? f.cache : createCheckoutCache(f.root, { ...runtime, users: async (path) => {
      // checkUsers probes the checkout and Git dir twice; the second pair runs after the verified copy.
      if (path === f.worktree && ++probes === 2) await writeFile(resolve(f.worktree, "agent_space/late.txt"), "late agent output\n");
      return [];
    } }, f.metadataRoot);
    const release = ownCheckoutCache(f.root);
    try {
      const reason = problem === "symlink" ? /agent_space\/ contains a symlink/
        : problem === "other ignored file" ? /preservation: ignored\.log \(ignored\)/
        : problem === "untracked agent_space" ? /preservation: agent_space\/ \(1 untracked file\)/
        : problem === "write after copy" ? /agent_space\/ changed during checkout deletion/
        : problem === "symlinked agent_space" ? /preservation: agent_space \(ignored\), sub\/agent_space\/repro\/probe\.py \(ignored\)/
        : /preservation: sub\/agent_space\/repro\/probe\.py \(ignored\)/;
      await assert.rejects(cache.deleteWorktree(f.worktreeId), reason);
      if (problem === "write after copy") {
        assert.equal(await readFile(resolve(f.worktree, "agent_space/late.txt"), "utf8"), "late agent output\n");
        return;
      }
      const kept = problem === "nested agent_space" ? resolve(f.worktree, "sub/agent_space/repro/probe.py") : probe;
      assert.equal(await readFile(kept, "utf8"), "print('keep my repro')\n");
      assert.equal(existsSync(resolve(f.metadataRoot, f.worktreeId)) && (await readdir(resolve(f.metadataRoot, f.worktreeId))).length > 0, false);
      await assertSentinels(f);
    } finally { release(); }
  });
}

async function addBytecode(f: Fixture, exclude = "__pycache__/\n"): Promise<void> {
  await mkdir(resolve(f.repo, ".git/info"), { recursive: true });
  await writeFile(resolve(f.repo, ".git/info/exclude"), exclude);
  for (const dir of ["pkg/__pycache__", "pkg/sub/__pycache__"]) await mkdir(resolve(f.worktree, dir), { recursive: true });
  await writeFile(resolve(f.worktree, "pkg/__pycache__/mod.cpython-313.pyc"), "bytecode");
  await writeFile(resolve(f.worktree, "pkg/sub/__pycache__/mod.cpython-313.pyc"), "bytecode");
}

test("ignored Python bytecode in __pycache__/ never blocks deletion", async (t) => {
  const f = await fixture(t);
  await addBytecode(f);
  const release = ownCheckoutCache(f.root);
  try {
    assert.deepEqual((await f.cache.inventory()).entries.find((entry) => entry.id === f.worktreeId)?.reasons, []);
    await f.cache.deleteWorktree(f.worktreeId);
    assert.equal(existsSync(f.worktree), false);
    await assertSentinels(f);
  } finally { release(); }
});

for (const problem of ["ignored notes beside it", "untracked bytecode", "ignored bytecode outside __pycache__", "symlinked bytecode"] as const) {
  test(`the bytecode exemption does not cover ${problem}`, async (t) => {
    const f = await fixture(t);
    await addBytecode(f, problem === "untracked bytecode" ? "pkg/__pycache__/\n" : "__pycache__/\n*.pyc\n");
    if (problem === "ignored notes beside it") await writeFile(resolve(f.worktree, "pkg/__pycache__/notes.txt"), "keep me\n");
    if (problem === "ignored bytecode outside __pycache__") await writeFile(resolve(f.worktree, "legacy.pyc"), "keep me");
    if (problem === "symlinked bytecode") await symlink(resolve(f.worktree, "README.md"), resolve(f.worktree, "pkg/__pycache__/link.cpython-313.pyc"));
    const reason = { "ignored notes beside it": /preservation: pkg\/__pycache__\/notes\.txt \(ignored\)/, "untracked bytecode": /preservation: pkg\/sub\/__pycache__\/mod\.cpython-313\.pyc \(untracked\)/, "ignored bytecode outside __pycache__": /preservation: legacy\.pyc \(ignored\)/, "symlinked bytecode": /preservation: pkg\/__pycache__\/link\.cpython-313\.pyc \(ignored\)/ }[problem];
    const release = ownCheckoutCache(f.root);
    try {
      await assert.rejects(f.cache.deleteWorktree(f.worktreeId), reason);
      assert.ok(existsSync(resolve(f.worktree, "pkg/__pycache__/mod.cpython-313.pyc")));
      await assertSentinels(f);
    } finally { release(); }
  });
}

test("server-owned checkout deletion keeps durable state, supports reopen, and is idempotent", async (t) => {
  const f = await fixture(t);
  await assert.rejects(f.cache.deleteWorktree(f.worktreeId), /own the cache/);
  const release = ownCheckoutCache(f.root);
  try {
    await assert.rejects(f.cache.deleteWorktree(f.repoId), /Invalid worktree ID/);
    await f.cache.deleteWorktree(f.worktreeId);
    await f.cache.deleteWorktree(f.worktreeId);
    assert.equal(existsSync(f.worktree), false);
    assert.ok(existsSync(f.repo));
    assert.equal((await cacheGit(["worktree", "list", "--porcelain"], f.repo)).includes(`worktree ${f.worktree}`), false);
    await assertSentinels(f);
    await f.service.preparePrWorktree(ref, f.origin, f.head);
    assert.equal(await cacheGit(["rev-parse", "HEAD"], f.worktree), f.head);
  } finally { release(); }
});

test("inventory and server deletion accept a canonical alias of the cache root", async (t) => {
  const f = await fixture(t);
  const alias = resolve(f.directory, "cache-alias");
  await symlink(f.root, alias, "dir");
  const cache = createCheckoutCache(alias, runtime);
  assert.deepEqual((await cache.inventory()).entries.find((entry) => entry.id === f.worktreeId)?.reasons, []);
  const release = ownCheckoutCache(f.root);
  try {
    await cache.deleteWorktree(f.worktreeId);
    assert.equal(existsSync(f.worktree), false);
    await assertSentinels(f);
  } finally { release(); }
});

test("server-owned deletion refuses active external users and lost ownership", async (t) => {
  const f = await fixture(t);
  const release = ownCheckoutCache(f.root);
  try {
    const active = createCheckoutCache(f.root, { ...runtime, users: async (path) => {
      return path === f.worktree ? ["editor still open"] : [];
    } });
    await assert.rejects(active.deleteWorktree(f.worktreeId), /editor still open/);
    const unknown = createCheckoutCache(f.root, { ...runtime, users: async () => { throw new Error("process probe failed"); } });
    await assert.rejects(unknown.deleteWorktree(f.worktreeId), /process probe failed/);
    const changed = createCheckoutCache(f.root, { ...runtime, users: async () => {
      await writeFile(resolve(f.root, CACHE_LOCK, "owner.json"), "replacement owner");
      return [];
    } });
    await assert.rejects(changed.deleteWorktree(f.worktreeId), /own the cache/);
    await rm(resolve(f.root, CACHE_LOCK, "owner.json"));
    await assert.rejects(f.cache.deleteWorktree(f.worktreeId), /own the cache/);
    assert.ok(existsSync(f.worktree));
    await assertSentinels(f);
  } finally { release(); }
});

test("server deletion refuses a missing but still registered checkout", async (t) => {
  const f = await fixture(t);
  const moved = resolve(f.directory, "preserved-worktree");
  await rename(f.worktree, moved);
  const release = ownCheckoutCache(f.root);
  try {
    await assert.rejects(f.cache.deleteWorktree(f.worktreeId), /still has a Git registration/);
    assert.equal(await readFile(resolve(moved, "README.md"), "utf8"), "PR content\n");
    await assertSentinels(f);
  } finally { release(); }
});

test("clean PR worktrees can be evicted and recreated without touching durable state or sessions", async (t) => {
  const f = await fixture(t);
  const inventory = await f.cache.inventory();
  assert.deepEqual(inventory.blockers, []);
  assert.deepEqual(inventory.entries.map(({ id, kind }) => ({ id, kind })), [
    { id: f.worktreeId, kind: "worktree" }, { id: f.repoId, kind: "repo" },
  ]);
  assert.deepEqual(inventory.entries[0].reasons, []);
  assert.equal(await cacheGit(["rev-parse", "refs/pi-pr-review/pr-1"], f.repo), f.head);
  assert.notEqual(await cacheGit(["rev-parse", "origin/main"], f.repo), f.head);
  await assertSentinels(f);

  await f.cache.evict(f.worktreeId, true);
  assert.equal(existsSync(f.worktree), false);
  assert.ok(existsSync(f.repo));
  assert.equal((await cacheGit(["worktree", "list", "--porcelain"], f.repo)).includes(`worktree ${f.worktree}`), false);
  await assertSentinels(f);

  const release = ownCheckoutCache(f.root);
  try {
    assert.equal(await f.service.preparePrWorktree(ref, f.origin, f.head), f.worktree);
    assert.equal(await f.service.preparePrWorktree(ref, f.origin, f.head), f.worktree);
    assert.equal(await cacheGit(["rev-parse", "HEAD"], f.worktree), f.head);
    assert.equal(await readFile(resolve(f.worktree, "README.md"), "utf8"), "PR content\n");
  } finally {
    release();
  }
  assert.deepEqual((await f.cache.inventory()).entries[0].reasons, []);
  await assertSentinels(f);
});

test("clean full clones can be evicted only after their linked worktrees", async (t) => {
  const f = await fixture(t);
  await assertRefused(f, f.repoId, /clone still has linked worktrees/);
  await f.cache.evict(f.worktreeId, true);
  const inventory = await f.cache.inventory();
  assert.deepEqual(inventory.entries, [{ id: f.repoId, path: f.repo, kind: "repo", reasons: [] }]);
  await f.cache.evict(f.repoId, true);
  assert.equal(existsSync(f.repo), false);
  assert.deepEqual((await f.cache.inventory()).entries, []);
  assert.equal(existsSync(resolve(f.root, CACHE_LOCK)), false);
  await assertSentinels(f);
});

for (const kind of ["worktree", "repo"] as const) {
  for (const change of ["dirty", "staged", "untracked", "ignored"] as const) {
    test(`${kind} eviction refuses ${change} files and preserves their contents`, async (t) => {
      const f = await fixture(t);
      if (kind === "repo") await f.cache.evict(f.worktreeId, true);
      const checkout = f[kind];
      const path = resolve(checkout, change === "ignored" ? "ignored.log" : change === "untracked" ? "notes.txt" : "README.md");
      await writeFile(path, `${change} user content\n`);
      if (change === "staged") await cacheGit(["add", "README.md"], checkout);
      const before = await cacheGit(["status", "--porcelain=v1", "--untracked-files=all", "--ignored"], checkout);
      const named = change === "ignored" ? /ignored\.log \(ignored\)/ : change === "untracked" ? /notes\.txt \(untracked\)/ : /README\.md \(changed\)/;
      await assertRefused(f, kind === "repo" ? f.repoId : f.worktreeId, new RegExp(`files need preservation: ${named.source}`));
      assert.equal(await readFile(path, "utf8"), `${change} user content\n`);
      assert.equal(await cacheGit(["status", "--porcelain=v1", "--untracked-files=all", "--ignored"], checkout), before);
    });
  }

  for (const reset of [false, true]) {
    test(`${kind} eviction preserves a detached local commit${reset ? " hidden by reset in its reflog" : " at HEAD"}`, async (t) => {
      const f = await fixture(t);
      if (kind === "repo") await f.cache.evict(f.worktreeId, true);
      const checkout = f[kind];
      const originalHead = await cacheGit(["rev-parse", "HEAD"], checkout);
      await cacheGit(["checkout", "--detach"], checkout);
      await writeFile(resolve(checkout, "README.md"), "local commit content\n");
      await cacheGit(["add", "README.md"], checkout);
      const localHead = await commit(checkout, "Unpublished local work");
      if (reset) {
        await cacheGit(["reset", "--hard", originalHead], checkout);
        assert.equal(await cacheGit(["rev-parse", "HEAD"], checkout), originalHead);
        assert.ok((await cacheGit(["reflog", "show", "--format=%H", "HEAD"], checkout)).split("\n").includes(localHead));
      }
      assert.equal(await cacheGit(["status", "--porcelain"], checkout), "");
      await assertRefused(f, kind === "repo" ? f.repoId : f.worktreeId, /local commits\/refs\/reflogs are not covered/);
      assert.equal(await cacheGit(["show", `${localHead}:README.md`], checkout), "local commit content");
    });
  }
}

for (const damage of ["corrupt", "missing"] as const) {
  test(`eviction fails closed with a ${damage} Git index`, async (t) => {
    const f = await fixture(t);
    const index = resolve(f.worktree, await cacheGit(["rev-parse", "--git-path", "index"], f.worktree));
    if (damage === "missing") await rm(index);
    else await writeFile(index, "not a Git index\n");
    await assertRefused(f, f.worktreeId, damage === "missing" ? /inspection failed: Missing Git index/ : /inspection failed:/);
    if (damage === "corrupt") assert.equal(await readFile(index, "utf8"), "not a Git index\n");
    else assert.equal(existsSync(index), false);
    assert.equal(await readFile(resolve(f.worktree, "README.md"), "utf8"), "PR content\n");
  });
}

test("eviction requires offline confirmation and a known inventory ID", async (t) => {
  const f = await fixture(t);
  await assert.rejects(f.cache.evict(f.worktreeId, false), /Confirm offline maintenance/);
  await assert.rejects(f.cache.evict("../origin", true), /Unknown checkout ID/);
  assert.equal(existsSync(resolve(f.root, CACHE_LOCK)), false);
  assert.ok(existsSync(f.worktree));
  assert.ok(existsSync(f.origin));
});

test("cache ownership blocks inventory eligibility and eviction without stealing the lock", async (t) => {
  const f = await fixture(t);
  const release = ownCheckoutCache(f.root);
  const ownerPath = resolve(f.root, CACHE_LOCK, "owner.json");
  try {
    const owner = await readFile(ownerPath);
    assert.match((await f.cache.inventory()).blockers.join("; "), /cache owner lock exists/);
    assert.throws(() => ownCheckoutCache(f.root), /owned or needs manual lock recovery/);
    await assert.rejects(f.cache.evict(f.worktreeId, true), /owned or needs manual lock recovery/);
    assert.deepEqual(await readFile(ownerPath), owner);
    assert.ok(existsSync(f.worktree));
  } finally {
    release();
    release();
  }
  assert.equal(existsSync(resolve(f.root, CACHE_LOCK)), false);
  await f.cache.evict(f.worktreeId, true);
});

for (const failure of [false, true]) {
  test(`eviction is blocked when process inspection ${failure ? "fails" : "finds a checkout user"}`, async (t) => {
    const f = await fixture(t);
    const cache = createCheckoutCache(f.root, {
      git: cacheGit,
      async users() {
        if (failure) throw new Error("process list unavailable");
        return ["fixture terminal has an open checkout"];
      },
    });
    const reason = failure ? /process list unavailable/ : /fixture terminal has an open checkout/;
    assert.match((await cache.inventory()).blockers.join("; "), reason);
    await assert.rejects(cache.evict(f.worktreeId, true), reason);
    assert.equal(existsSync(resolve(f.root, CACHE_LOCK)), false);
    assert.ok(existsSync(f.worktree));
    await assertSentinels(f);
  });
}

test("Git-locked worktrees are preserved", async (t) => {
  const f = await fixture(t);
  await cacheGit(["worktree", "lock", "--reason", "keep for user", f.worktree], f.repo);
  await assertRefused(f, f.worktreeId, /missing, locked, or prunable Git worktree registration/);
  assert.match(await cacheGit(["worktree", "list", "--porcelain"], f.repo), /locked keep for user/);
});

test("symlinked worktrees are not followed or removed", async (t) => {
  const f = await fixture(t);
  const target = resolve(f.directory, "moved-worktree");
  await rename(f.worktree, target);
  await symlink(target, f.worktree, "dir");
  await assertRefused(f, f.worktreeId, /Symlinked checkout paths require manual handling/);
  await assert.rejects(f.service.preparePrWorktree(ref, f.origin, f.head, "reset"), /offline maintenance/);
  assert.equal(await realpath(f.worktree), target);
  assert.equal(await readFile(resolve(target, "README.md"), "utf8"), "PR content\n");
});

test("worktrees linked to the wrong clone are preserved", async (t) => {
  const f = await fixture(t);
  await f.cache.evict(f.worktreeId, true);
  await cacheGit(["worktree", "add", "--detach", f.worktree, f.head], f.origin);
  await assertRefused(f, f.worktreeId, /Git linkage points outside its expected cache clone/);
  await assert.rejects(f.service.preparePrWorktree(ref, f.origin, f.head, "reset"), /offline maintenance/);
  assert.ok((await cacheGit(["worktree", "list", "--porcelain"], f.origin)).includes(`worktree ${f.worktree}`));
  assert.equal(await readFile(resolve(f.worktree, "README.md"), "utf8"), "PR content\n");
});

test("failed Git removal never falls back to recursive deletion", async (t) => {
  const f = await fixture(t);
  const cache = createCheckoutCache(f.root, {
    ...runtime,
    async git(args, cwd) {
      if (args[0] === "worktree" && args[1] === "remove") throw new Error("Git refused removal");
      return cacheGit(args, cwd);
    },
  });
  await assert.rejects(cache.evict(f.worktreeId, true), /Git refused removal/);
  assert.ok(existsSync(f.worktree));
  await assertSentinels(f);
});

test("clean commits do not justify deleting custom worktree metadata or local tag annotations", async (t) => {
  const f = await fixture(t);
  const gitDir = await cacheGit(["rev-parse", "--absolute-git-dir"], f.worktree);
  await writeFile(resolve(gitDir, "user-notes"), "keep these notes");
  await assertRefused(f, f.worktreeId, /worktree-specific Git state/);
  await rm(resolve(gitDir, "user-notes"));
  await f.cache.evict(f.worktreeId, true);
  await cacheGit([...commitOptions, "tag", "-a", "local-note", "-m", "unpublished annotation"], f.repo);
  await assertRefused(f, f.repoId, /tags\/notes\/stashes\/replace refs/);
});

test("opening a changed PR HEAD preserves a dirty checkout; safe eviction permits the new revision", async (t) => {
  const f = await fixture(t);
  await writeFile(resolve(f.origin, "README.md"), "updated upstream\n");
  await cacheGit(["add", "README.md"], f.origin);
  const nextHead = await commit(f.origin, "Update PR");
  await cacheGit(["update-ref", "refs/pull/1/head", nextHead], f.origin);
  await writeFile(resolve(f.worktree, "README.md"), "local changes\n");
  await assert.rejects(f.service.preparePrWorktree(ref, f.origin, nextHead), /Use Refresh/);
  assert.equal(await readFile(resolve(f.worktree, "README.md"), "utf8"), "local changes\n");
  assert.equal(await cacheGit(["rev-parse", "HEAD"], f.worktree), f.head);
  await writeFile(resolve(f.worktree, "README.md"), "PR content\n");
  await f.cache.evict(f.worktreeId, true);
  assert.equal(await f.service.preparePrWorktree(ref, f.origin, nextHead), f.worktree);
  assert.equal(await cacheGit(["rev-parse", "HEAD"], f.worktree), nextHead);
  await assertSentinels(f);
});

test("refresh preserves untracked nested Git repositories", async (t) => {
  const f = await fixture(t);
  const nested = resolve(f.worktree, "nested");
  await initRepository(nested);
  await f.service.preparePrWorktree(ref, f.origin, f.head, "reset");
  assert.equal(await readFile(resolve(nested, "README.md"), "utf8"), "base content\n");
  assert.equal(await cacheGit(["status", "--porcelain"], f.worktree), "?? nested/");
});

test("refresh accepts a canonical alias of the cache root", async (t) => {
  const f = await fixture(t);
  const alias = resolve(f.directory, "cache-alias");
  await symlink(f.root, alias, "dir");
  const service = createWorktreeService({ exists: existsSync, realpath, git: (args, cwd) => cacheGit(args, cwd!), mkdir: async (path) => { await mkdir(path, { recursive: true }); } }, alias);
  await writeFile(resolve(f.worktree, "README.md"), "local edit\n");
  await service.preparePrWorktree(ref, f.origin, f.head, "reset");
  assert.equal(await readFile(resolve(f.worktree, "README.md"), "utf8"), "PR content\n");
  await assertSentinels(f);
});

for (const changedHead of [false, true]) {
  test(`explicit refresh resets a dirty checkout (changed HEAD: ${changedHead}) without deleting review state`, async (t) => {
    const f = await fixture(t);
    let head = f.head;
    if (changedHead) {
      await writeFile(resolve(f.origin, "README.md"), "updated upstream\n");
      await cacheGit(["add", "README.md"], f.origin);
      head = await commit(f.origin, "Update PR");
      await cacheGit(["update-ref", "refs/pull/1/head", head], f.origin);
    }
    await cacheGit(["checkout", "-b", "local-work"], f.worktree);
    await writeFile(resolve(f.worktree, "README.md"), "local commit\n");
    await cacheGit(["add", "README.md"], f.worktree);
    const localHead = await commit(f.worktree, "Local work");
    await writeFile(resolve(f.worktree, "README.md"), "staged edit\n");
    await cacheGit(["add", "README.md"], f.worktree);
    await writeFile(resolve(f.worktree, "README.md"), "unstaged edit\n");
    await mkdir(resolve(f.worktree, "scratch"));
    await writeFile(resolve(f.worktree, "scratch", "notes.txt"), "untracked\n");
    await writeFile(resolve(f.worktree, "ignored.log"), "keep ignored files\n");

    assert.equal(await f.service.preparePrWorktree(ref, f.origin, head, "reset"), f.worktree);
    assert.equal(await cacheGit(["rev-parse", "HEAD"], f.worktree), head);
    assert.equal(await cacheGit(["status", "--porcelain"], f.worktree), "");
    assert.equal(await cacheGit(["rev-parse", "local-work"], f.repo), localHead);
    await assert.rejects(cacheGit(["symbolic-ref", "-q", "HEAD"], f.worktree));
    assert.equal(await readFile(resolve(f.worktree, "README.md"), "utf8"), changedHead ? "updated upstream\n" : "PR content\n");
    assert.equal(existsSync(resolve(f.worktree, "scratch")), false);
    assert.equal(await readFile(resolve(f.worktree, "ignored.log"), "utf8"), "keep ignored files\n");
    await assertSentinels(f);
  });
}

for (const problem of ["fetch failure", "remote moved", "locked worktree", "missing index", "rebase in progress"] as const) {
  test(`explicit refresh leaves files intact on ${problem}`, async (t) => {
    const f = await fixture(t);
    await writeFile(resolve(f.worktree, "README.md"), "keep local edit\n");
    if (problem === "fetch failure") await cacheGit(["remote", "set-url", "origin", resolve(f.directory, "missing")], f.repo);
    if (problem === "locked worktree") await cacheGit(["worktree", "lock", f.worktree], f.repo);
    if (problem === "missing index") await rm(await cacheGit(["rev-parse", "--git-path", "index"], f.worktree));
    if (problem === "rebase in progress") await mkdir(await cacheGit(["rev-parse", "--git-path", "rebase-merge"], f.worktree));
    await assert.rejects(f.service.preparePrWorktree(ref, f.origin, problem === "remote moved" ? "0000000000000000000000000000000000000000" : f.head, "reset"));
    assert.equal(await readFile(resolve(f.worktree, "README.md"), "utf8"), "keep local edit\n");
    assert.equal(await cacheGit(["rev-parse", "HEAD"], f.worktree), f.head);
    await assertSentinels(f);
  });
}

test("initialized submodules require manual preservation even when Git status is clean", async (t) => {
  const f = await fixture(t);
  const submoduleOrigin = resolve(f.directory, "submodule-origin");
  await initRepository(submoduleOrigin);
  await cacheGit(["-c", "protocol.file.allow=always", "submodule", "add", submoduleOrigin, "dependency"], f.origin);
  const head = await commit(f.origin, "Add local submodule");
  await cacheGit(["update-ref", "refs/pull/1/head", head], f.origin);
  await f.cache.evict(f.worktreeId, true);
  const release = ownCheckoutCache(f.root);
  try {
    await f.service.preparePrWorktree(ref, f.origin, head);
    await cacheGit(["-c", "protocol.file.allow=always", "submodule", "update", "--init"], f.worktree);
  } finally {
    release();
  }
  assert.equal(await cacheGit(["status", "--porcelain"], f.worktree), "");
  await assertRefused(f, f.worktreeId, /populated or ambiguous submodules require manual handling/);
  await assert.rejects(f.service.preparePrWorktree(ref, f.origin, head, "reset"), /offline maintenance/);
  assert.equal(await readFile(resolve(f.worktree, "dependency", "README.md"), "utf8"), "base content\n");
});

test("a force-pushed PR stays deletable after refresh: the reviewed revision keeps a fetched ref", async (t) => {
  const f = await fixture(t);
  await cacheGit(["checkout", "--detach", "main"], f.origin);
  await writeFile(resolve(f.origin, "README.md"), "Rewritten PR content\n");
  await cacheGit(["add", "README.md"], f.origin);
  const rewritten = await commit(f.origin, "Force-pushed PR commit");
  await cacheGit(["update-ref", "refs/pull/1/head", rewritten], f.origin);
  await cacheGit(["checkout", "main"], f.origin);

  const release = ownCheckoutCache(f.root);
  try {
    await f.service.preparePrWorktree(ref, f.origin, rewritten, "reset");
  } finally { release(); }
  assert.equal(await cacheGit(["rev-parse", `refs/pi-pr-review/pr-1-rev-${f.head.slice(0, 12)}`], f.repo), f.head);
  const entry = (await f.cache.inventory()).entries.find((candidate) => candidate.id === f.worktreeId);
  assert.ok(entry != null);
  assert.ok(!entry.reasons.some((reason) => reason.includes("not covered")), `reviewed revision must stay covered: ${entry.reasons.join("; ")}`);
});

test("reviewed revisions orphaned by an old force-push are re-fetched from origin so deletion can verify them", async (t) => {
  const f = await fixture(t);
  // Simulate the pre-fix state: the PR was force-pushed and the old head kept no ref, only the worktree reflog.
  await cacheGit(["checkout", "--detach", "main"], f.origin);
  await writeFile(resolve(f.origin, "README.md"), "Rewritten\n");
  await cacheGit(["add", "README.md"], f.origin);
  const rewritten = await commit(f.origin, "Force-pushed");
  await cacheGit(["update-ref", "refs/pull/1/head", rewritten], f.origin);
  await cacheGit(["update-ref", "refs/pull/1/old", f.head], f.origin);
  await cacheGit(["checkout", "main"], f.origin);
  await cacheGit(["fetch", "--force", "origin", "pull/1/head:refs/pi-pr-review/pr-1"], f.repo);
  await cacheGit(["update-ref", "-d", `refs/pi-pr-review/pr-1-rev-${f.head.slice(0, 12)}`], f.repo).catch(() => "");
  await cacheGit(["checkout", "--detach", "--force", rewritten], f.worktree);
  const blocked = (await f.cache.inventory()).entries.find((candidate) => candidate.id === f.worktreeId);
  assert.ok(blocked?.reasons.some((reason) => reason.includes("not covered")), "precondition: old revision is uncovered");

  const unpublished = await f.service.preservePublishedRevisions(ref, async () => false);
  assert.deepEqual(unpublished, { preserved: 0, unpublished: [f.head] }, "commits GitHub cannot serve stay uncovered");

  const preserved = await f.service.preservePublishedRevisions(ref, async (sha) => sha === f.head);
  assert.deepEqual(preserved, { preserved: 1, unpublished: [] });
  const entry = (await f.cache.inventory()).entries.find((candidate) => candidate.id === f.worktreeId);
  assert.ok(!entry?.reasons.some((reason) => reason.includes("not covered")), entry?.reasons.join("; "));
});
