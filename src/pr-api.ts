import { safeDiffPath, type GitInterdiffResult } from "./interdiff-git.js";
import { parsePullRequestRef, prKey } from "./pr.js";
import type { PrepareMode } from "./worktrees.js";
import type { AiReviewRecord, CommitChecks, DraftReview, FileReviewState, FocusScanRecord, GuideReviewRecord, PullFile, PullRequestRef, PullRequestReviewData, PullRequestReviewResponse, StoredPullRequest } from "./types.js";

export type PrApiDeps = {
  cleanupPrWorktree: (ref: PullRequestRef) => Promise<string>;
  deletePrWorktree: (ref: PullRequestRef) => Promise<string>;
  compareCommits: (ref: PullRequestRef, baseSha: string, headSha: string) => Promise<{ files: PullFile[]; totalCommits: number }>;
  compareCommitsLocally: (ref: PullRequestRef, sinceSha: string, headSha: string, currentFiles: PullFile[]) => Promise<GitInterdiffResult>;
  disposePiSession: (prKey: string) => Promise<void>;
  fetchCommitChecks: (ref: PullRequestRef, sha: string) => Promise<CommitChecks>;
  fetchPullRequestReviewData: (ref: PullRequestRef) => Promise<PullRequestReviewData>;
  fetchFreshPullRequestReviewData: (ref: PullRequestRef) => Promise<PullRequestReviewData>;
  recoverMissingPatches: (data: PullRequestReviewData, cwd: string) => Promise<PullRequestReviewData>;
  getDraftReview: (prKey: string) => Promise<DraftReview | null>;
  listAiReviews: (prKey: string) => Promise<AiReviewRecord[]>;
  listFileReviews: (prKey: string) => Promise<FileReviewState[]>;
  listFocusScans: (prKey: string) => Promise<FocusScanRecord[]>;
  listGuideReviews: (prKey: string) => Promise<GuideReviewRecord[]>;
  listOverviews: (prKey: string) => Promise<GuideReviewRecord[]>;
  listExplains: (prKey: string) => Promise<GuideReviewRecord[]>;
  parsePullRequestRef: (input: string) => PullRequestRef;
  preparePrWorktree: (ref: PullRequestRef, cloneUrl: string, headSha: string, mode?: PrepareMode) => Promise<string>;
  /** Whether Pi is open on the PR in a Herdr terminal, which this server cannot stop, so the checkout must stay as it is. */
  piOpenInHerdr: (prKey: string) => Promise<boolean>;
  /** Optional: begin fetching the PR head while GitHub is queried (must never reject). */
  prefetchPrHead?: (ref: PullRequestRef) => Promise<void>;
  prewarmPiSession: (prKey: string, purposes: string[]) => void;
  registerPiSessionContext: (prKey: string, cwd: string, context: { headSha: string; files: PullRequestReviewData["files"] }) => Promise<void>;
  removePullRequest: (prKey: string) => Promise<void>;
  upsertPullRequest: (pr: StoredPullRequest) => Promise<StoredPullRequest>;
};

export type PrApi = {
  parse: (input: string) => { ref: PullRequestRef };
  cleanup: (input: string) => Promise<{ ok: true; prKey: string; worktreeDir: string }>;
  deleteCheckout: (input: string) => Promise<{ ok: true; prKey: string; worktreeDir: string }>;
  activity: (input: string) => Promise<PullRequestReviewResponse>;
  refresh: (input: string) => Promise<PullRequestReviewResponse>;
  open: (input: string) => Promise<PullRequestReviewResponse>;
  interdiff: (payload: Record<string, unknown>) => Promise<{ files: PullFile[]; totalCommits: number; sinceSha: string; headSha: string; source: "github" | "local-git"; rewritten: boolean }>;
  checks: (payload: Record<string, unknown>) => Promise<{ checks: CommitChecks }>;
};

function shaFromPayload(payload: Record<string, unknown>, key: string): string {
  const value = payload[key];
  if (typeof value !== "string" || !/^[0-9a-f]{7,40}$/i.test(value)) throw new Error(`Expected ${key} to be a commit SHA`);
  return value;
}

function prUrlFromPayload(payload: Record<string, unknown>): string {
  if (typeof payload.prUrl !== "string" || payload.prUrl.length === 0) throw new Error("Expected prUrl");
  return payload.prUrl;
}

function isCheckoutResetRequired(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === "CHECKOUT_RESET_REQUIRED";
}

export const defaultPrApiDeps = (deps: Omit<PrApiDeps, "parsePullRequestRef">): PrApiDeps => ({ ...deps, parsePullRequestRef });

export function createPrApi(deps: PrApiDeps): PrApi {
  const transitions = new Map<string, Promise<unknown>>();
  const registeredHeads = new Map<string, string>();

  /** Serialize checkout transitions, including fetching the snapshot they publish. */
  function transition<T>(ref: PullRequestRef, operation: () => Promise<T>): Promise<T> {
    const key = prKey(ref);
    const pending = (transitions.get(key) ?? Promise.resolve()).catch(() => undefined).then(operation);
    transitions.set(key, pending);
    void pending.finally(() => {
      if (transitions.get(key) === pending) transitions.delete(key);
    }).catch(() => undefined);
    return pending;
  }

  /** Before anything that replaces or removes a checkout, and before stopping the Pi work this server does own. */
  async function refuseWhileOpenInHerdr(key: string): Promise<void> {
    if (await deps.piOpenInHerdr(key)) throw new Error("Pi is open in a Herdr terminal on this pull request's checkout. Close that terminal (its conversation is saved), then try again.");
  }

  async function hydrateReviewResponse(data: PullRequestReviewData, pr: StoredPullRequest, extra: Partial<Pick<PullRequestReviewResponse, "worktreeDir">> = {}): Promise<PullRequestReviewResponse> {
    const [draftReview, focusScans, aiReviews, guideReviews, overviews, explains, storedFileReviews] = await Promise.all([deps.getDraftReview(pr.key), deps.listFocusScans(pr.key), deps.listAiReviews(pr.key), deps.listGuideReviews(pr.key), deps.listOverviews(pr.key), deps.listExplains(pr.key), deps.listFileReviews(pr.key)]);
    // Viewed flags live in local state and the PR fetch may be cached, so resolve them here; a fingerprint mismatch means the file changed and the viewed mark no longer applies.
    const fileReviews = data.fileReviews.map((review) => storedFileReviews.find((stored) => stored.path === review.path && stored.fingerprint === review.fingerprint) ?? review);
    return { ...data, fileReviews, pr, draftReview, focusScan: focusScans.find((scan) => scan.headSha === pr.headSha) ?? null, focusScans, aiReview: aiReviews.find((review) => review.headSha === pr.headSha) ?? null, aiReviews, guideReview: guideReviews.find((review) => review.headSha === pr.headSha) ?? null, overview: overviews.find((record) => record.headSha === pr.headSha) ?? null, explain: explains.find((record) => record.headSha === pr.headSha) ?? null, ...extra };
  }

  function parse(input: string): { ref: PullRequestRef } {
    return { ref: deps.parsePullRequestRef(input) };
  }

  async function cleanup(input: string): Promise<{ ok: true; prKey: string; worktreeDir: string }> {
    const ref = deps.parsePullRequestRef(input);
    const key = prKey(ref);
    return transition(ref, async () => {
      await refuseWhileOpenInHerdr(key);
      const worktreeDir = await deps.cleanupPrWorktree(ref);
      registeredHeads.delete(key);
      await deps.disposePiSession(key);
      await deps.removePullRequest(key);
      return { ok: true, prKey: key, worktreeDir };
    });
  }

  /** Explicit checkout deletion stops live Pi consumers but never removes durable review state. */
  async function deleteCheckout(input: string): Promise<{ ok: true; prKey: string; worktreeDir: string }> {
    const ref = deps.parsePullRequestRef(input);
    const key = prKey(ref);
    return transition(ref, async () => {
      await refuseWhileOpenInHerdr(key);
      registeredHeads.delete(key);
      await deps.disposePiSession(key);
      const worktreeDir = await deps.deletePrWorktree(ref);
      return { ok: true, prKey: key, worktreeDir };
    });
  }

  /**
   * Refresh resets local files. Opening a PR whose checkout is behind advances it with a fresh
   * snapshot after Pi teardown (agents and terminals; their history persists), but only when the
   * checkout is clean and on a fetched PR revision; otherwise the user must Refresh. Review state
   * lives outside the checkout, so advancing loses nothing. Implicit activity updates never reset.
   */
  function load(input: string, mode: "open" | "activity" | "refresh"): Promise<PullRequestReviewResponse> {
    const ref = deps.parsePullRequestRef(input);
    return transition(ref, async () => {
      if (mode !== "refresh") void deps.prefetchPrHead?.(ref);
      let snapshot = await (mode === "refresh" ? deps.fetchFreshPullRequestReviewData(ref) : deps.fetchPullRequestReviewData(ref));
      const key = prKey(ref);
      const prepare = (prepareMode: PrepareMode) => deps.preparePrWorktree(ref, snapshot.raw.base.repo.clone_url, snapshot.pr.headSha, prepareMode);
      const disposeAndPrepare = async (prepareMode: PrepareMode): Promise<string> => {
        await refuseWhileOpenInHerdr(key);
        registeredHeads.delete(key);
        await deps.disposePiSession(key);
        return prepare(prepareMode);
      };
      let worktreeDir: string;
      if (mode === "refresh") worktreeDir = await disposeAndPrepare("reset");
      else {
        try {
          worktreeDir = await prepare("reuse");
        } catch (error) {
          if (mode !== "open" || !isCheckoutResetRequired(error)) throw error;
          // The first snapshot may be cached; only a fresh head is safe to move the checkout to.
          snapshot = await deps.fetchFreshPullRequestReviewData(ref);
          worktreeDir = await prepare("reuse").catch(async (retryError: unknown) => {
            if (!isCheckoutResetRequired(retryError)) throw retryError;
            // Read-only eligibility first: a refused advance must not tear down Pi work.
            await prepare("check-advance");
            // Advance re-runs the checks after teardown, in case a terminal changed files meanwhile.
            return disposeAndPrepare("advance");
          });
        }
      }
      if (mode !== "refresh" && registeredHeads.get(key) !== snapshot.pr.headSha) {
        registeredHeads.delete(key);
        await deps.disposePiSession(key);
      }
      const data = await deps.recoverMissingPatches(snapshot, worktreeDir);
      const pr = await deps.upsertPullRequest(data.pr);
      await deps.registerPiSessionContext(pr.key, worktreeDir, { headSha: pr.headSha, files: data.files });
      registeredHeads.set(key, pr.headSha);
      if (mode === "open") deps.prewarmPiSession(pr.key, ["main-review", "focus-review"]);
      return hydrateReviewResponse(data, pr, { worktreeDir });
    });
  }

  function activity(input: string): Promise<PullRequestReviewResponse> {
    return load(input, "activity");
  }

  function refresh(input: string): Promise<PullRequestReviewResponse> {
    return load(input, "refresh");
  }

  function open(input: string): Promise<PullRequestReviewResponse> {
    return load(input, "open");
  }

  /** The current PR file list (with GitHub patches) the client already holds, for the rewritten-history signature compare. */
  function currentFilesFromPayload(payload: Record<string, unknown>): PullFile[] {
    if (!Array.isArray(payload.files)) return [];
    return payload.files.slice(0, 400).flatMap((entry) => {
      if (typeof entry !== "object" || entry == null) return [];
      const file = entry as Record<string, unknown>;
      if (!safeDiffPath(file.filename)) return [];
      return [{
        filename: file.filename,
        status: typeof file.status === "string" ? file.status : "modified",
        additions: typeof file.additions === "number" ? file.additions : 0,
        deletions: typeof file.deletions === "number" ? file.deletions : 0,
        changes: typeof file.changes === "number" ? file.changes : 0,
        ...(typeof file.patch === "string" ? { patch: file.patch } : {}),
        ...(typeof file.previous_filename === "string" ? { previous_filename: file.previous_filename } : {}),
        ...(file.generated === true ? { generated: true } : {}),
      }];
    });
  }

  /**
   * Diff of what changed since the reviewer's last look. Local git first: it
   * distinguishes appended commits (exact delta) from rewritten history
   * (ghstack/rebase), where GitHub's compare would report every upstream
   * commit the rebase pulled in. The compare API is only a fallback for when
   * the old head is unavailable locally.
   */
  async function interdiff(payload: Record<string, unknown>): Promise<{ files: PullFile[]; totalCommits: number; sinceSha: string; headSha: string; source: "github" | "local-git"; rewritten: boolean }> {
    const ref = deps.parsePullRequestRef(prUrlFromPayload(payload));
    const sinceSha = shaFromPayload(payload, "sinceSha");
    const headSha = shaFromPayload(payload, "headSha");
    const currentFiles = currentFilesFromPayload(payload);
    try {
      const { files, totalCommits, rewritten } = await deps.compareCommitsLocally(ref, sinceSha, headSha, currentFiles);
      return { files, totalCommits, sinceSha, headSha, source: "local-git", rewritten };
    } catch (localError) {
      const { files, totalCommits } = await deps.compareCommits(ref, sinceSha, headSha).catch(() => {
        throw localError;
      });
      // A compare spanning far more files than the PR itself means the history
      // was rewritten and this is rebase noise, not the reviewer's delta.
      if (currentFiles.length > 0 && files.length > currentFiles.length * 2) throw localError;
      return { files, totalCommits, sinceSha, headSha, source: "github", rewritten: false };
    }
  }

  async function checks(payload: Record<string, unknown>): Promise<{ checks: CommitChecks }> {
    const ref = deps.parsePullRequestRef(prUrlFromPayload(payload));
    return { checks: await deps.fetchCommitChecks(ref, shaFromPayload(payload, "sha")) };
  }

  return { parse, cleanup, deleteCheckout, activity, refresh, open, interdiff, checks };
}
