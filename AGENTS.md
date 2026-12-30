# Pi Review Agent Guidance

Pi Review is a local PR-review cockpit: a React web app (left: GitHub-style diff, right: review/Pi
panel) served by a local Node server that talks to GitHub via `gh` + `git`, manages per-PR
worktrees, and runs Pi agent sessions/terminals. Paste a PR URL, review the diff, draft comments,
ask Pi at line/file/PR scope, and submit the review back to GitHub.

## Repo map

```
src/                    Node server (TypeScript, ESM, run via tsx)
  server.ts             Dependency wiring + lifecycle ONLY — no logic
  server-router.ts      Route dispatch (createServerRoute / createRequestListener)
  *-api.ts              One injectable module per feature contract (pr, comment, draft-review,
                        review-prompt, review-submit, review-memory, saved-analysis, file,
                        gpu-workspace, pi, pi-terminal, ask-stream, review-archive, shell,
                        usage, blame, inbox, …)
  inbox-api.ts          Home-page inbox: pure `rankInbox` (GitHub notifications → tiers
                        needs-you / review-requests / your-prs / fyi / resolved, scored by
                        reason + recency + PR state) and `applyLatestActivity` (bot chatter
                        sinks, direct pings float). Stale-while-revalidate: `GET /api/inbox`
                        always answers instantly from a persisted snapshot
                        (`<state>.inbox.json`, survives restarts) and refreshes in the
                        background when older than 60s (`?refresh=1` forces; clients poll while
                        `refreshing`/`backlog`). Refresh cycles are incremental AND budgeted
                        (`REFRESH_BUDGET`: ≤1 GraphQL batch of 40 subjects, ≤6 latest-comment
                        fetches at concurrency 2, ≤1 viewer-PR search per cycle; the list itself
                        is re-read at most once per staleMs) because GitHub's secondary rate
                        limit is per account and shared with the browser. Leftover work is a
                        backlog drained by 10s continuation cycles; a rate-limit error pauses all
                        inbox GitHub traffic for 10 min (`pausedUntil`). Never add a burst here.
                        `POST /api/inbox/done|mute` write through to GitHub
  inbox-agent.ts        Jarvis, the start page's notification assistant: a Pi terminal under key
                        `pi-review:inbox` with its own profile (scratch cwd under the session root,
                        pi-review-inbox-extension.ts, system prompt) via the terminal manager's
                        `profileFor`, so it gets no PR workspace env/guidance, and a `--tools` allowlist with no
                        bash/edit/write and `--no-mcp`. Tools: read_inbox (`POST /api/inbox/digest`, pure
                        `formatInboxDigest` over the served inbox snapshot + PyTorch queues; no traffic beyond the
                        inbox's own budgeted refresh), github_read (`/api/inbox/github-read`: allowlisted read-only
                        `gh` argv, 30 calls / 10 min shared, refused while the inbox is rate-limit paused) and
                        inbox_mark_done (≤25 threads; the prompt allows it only when asked). Keep it that way:
                        never give Jarvis a shell or a GitHub write. Opened only on request (remembered in localStorage)
  pytorch-workflow-api.ts  PyTorch label-driven PR/issue workflow (maintainer guide): pure
                        `classifyPullRequestStage` (labels + draft + review state → stage, next
                        actor; `in progress`/`ready for review` are bot-managed, never written here),
                        queue queries copied verbatim from the guide (review, per-module issue
                        triage; the review queue also drops PRs you requested changes on until the
                        author re-requests you directly), and validated triage label writes (won't-fix requires a reason).
                        Queues are 1 + modules sequential searches, cached 5 min in `<state>.pytorch.json`
                        with the tracked module list; viewer PRs in the inbox carry `pytorchStage`.
                        Inbox routing (`routeInboxItems`): pytorch/pytorch PR review requests leave
                        the inbox (the Review queue owns them), pytorch/pytorch issue notifications move to
                        the panel's Issues tab, mentions/your-PR activity stay in normal tiers.
  stack-api.ts          Stacked PRs: pure `parseStack` (sp/stack-pr "Stacked PRs:" and ghstack blocks, both
                        top-first with __->__ current) + one batched member query (landed incl. merge-bot
                        label, review decision, viewer review vs head); feeds the header StackStrip and
                        the terminal `read_stack` tool
  activity-api.ts       Review activity: append-only JSONL ledger of focused-time heartbeats (client
                        counts only visible + focused + activity within 5 min: input, input inside the
                        overview frame via its bridge, or Pi terminal/analysis output being watched;
                        <=2 min per beat) and server-recorded workflow actions; `summary(range)` adds
                        the reviewer's turns in a PR's Pi sessions (pi-session-activity.ts: app terminals
                        + Pi runs in the PR checkout; 5 min per turn, only time the app wasn't counting),
                        merges reviewMemory with the viewer's GitHub review contributions (daily sync,
                        1-year backfill) as one review per PR per day, adds weekly trend, and labels
                        pre-ledger time as estimated
  discussion-api.ts     The PR's GitHub discussion as agent text (`read_discussion` terminal tool,
                        `/api/pr/discussion`, fresh `fetchDiscussion`, never the TTL cache): one review
                        thread by any comment id, or unresolved threads + conversation/review bodies.
                        Bodies are "> "-quoted (never posing as structure); budgets drop oldest first.
                        Read-only; a thread's Ask Pi opens a terminal that reads it this way.
                        Threads are reply chains (`review-threads.ts`), shared with the UI cards
  schematic.ts          Shared JSON graph contract for the overview and review figures.
  analysis-api.ts       Either General or Focus starts one coordinated review for the current HEAD:
                        independent maintainer/investigator passes (`reviewFanout`, default 3 per side
                        with a 15-minute deadline), verification, then one verdict;
                        with `distillModel` set, an editor pass (review-distill.ts) rewrites only
                        the verdict and finding prose, never locations, Repro or Evidence. Persist
                        both final projections atomically; never copy provisional or refuted claims. Keep paired history/progress attached to the matching generation.
                        `run.progress` (stages + per-pass state) drives the panel's pipeline view.
                        The pipeline's emergency stop (`/api/analysis/stop`) cancels the
                        pair and aborts its sessions; it sticks for the revision until a forced start.
                        See docs/analysis.md for lifecycle and output contracts.
  state.ts              StateStore: JSON persistence of AppState (PRs, drafts, viewed files,
                        AI/guide/focus-scan records, reviewer memory) at PI_REVIEW_STATE_PATH
  github.ts             gh api / GraphQL calls (PR data, pending reviews, comments,
                        notifications + batched PR/issue snapshots + viewer open PRs)
  worktrees.ts          Per-PR git worktree reuse (never force-replaces existing checkouts)
  checkout-cache.ts     Read-only inventory, offline CLI eviction, and server-owned worktree deletion;
                        lifetime cache ownership excludes servers/maintenance from sharing a root
  checkout-metadata.ts  Bounded, verified durable copies of Sapling metadata and ignored agent_space/
                        before UI deletion
  storage-paths.ts      Separate checkout cache and durable state/session paths
  shell-api.ts          Saved-PR list overlays runtime checkoutPresent; home defaults to Local
                        checkouts, with absent checkouts kept under Saved only. Never persist this flag.
  pi-session.ts         Pi agent sessions (ask, prewarm, activity, diagnostics, model select).
                        `releaseIdlePiSessions` (server.ts sweep) stops the processes of sessions unused for
                        `PI_REVIEW_SESSION_IDLE_MS`; the stopped session stays readable in the map and the next
                        `getSession` resumes its file and model. Never hold a session across idle time:
                        call `getSession` again
  pi-terminal*.ts       Native Pi terminals (node-pty + WebSocket), persisted across reloads
                        One pty per session, shared by all attached views: the view sending input owns
                        the pty size. Late views get a bounded output replay prefixed with the DEC modes
                        (alt screen, mouse, paste) set by trimmed output; Pi enables them only once, so
                        dropping that preamble leaves a dead wheel and a stuck "Jump to latest".
                        Pi is launched with PI_IMAGE_PROTOCOL=iterm2 (the views draw inline images with
                        xterm's image addon); each image is one OSC string of base64, which the replay
                        trim drops whole, since a split one replays as text
  herdr-terminals.ts    The PR's main Pi in a terminal of the Herdr app, for a page opened with
                        `?embed=herdr[&pane=<pane id>]` (only a click launches it; inline Pi stays in the page).
                        Its sessions are named `herdr-*` and no browser terminal may open them, so a page here
                        and one in a browser never share a session file. Pi itself holds a kernel lock on
                        `<session dir>/herdr.lock` until it exits: that lock, not a record of ours, decides
                        whether Pi is running, and while it is held nothing may advance, reset or delete the
                        checkout. The `pi-review.session` label only finds the terminal to focus; check its
                        argv too, since Herdr restarts a crashed terminal as a shell with the same labels.
                        A PR that cannot open because of that lock (`PI_OPEN_IN_HERDR`, or `PI_WORKING_IN_HERDR`
                        when Pi reports that it is working) offers **Close Pi and open**; nothing else ends that Pi.
                        A server with a custom `PI_REVIEW_STATE_PATH` never runs the real `hc` or `herdr-app` unless
                        HERDR_APP_HOME and HC_SESSION name its window
  draft-review-api.ts   Private drafts. Every page of a PR, in a browser or in Herdr, watches
                        `/api/draft-review/watch` and merges what Pi or another page changed
                        (web/src/lib/draft-sync.ts). A page's save lists the drafts it removed (`deletedIds`);
                        any other stored draft is kept, as the page may not have seen it. Publishing and archiving
                        end only what the page sent, in any version it knows the server has (`known`), so what is
                        written meanwhile stays. State keeps fingerprints of ended drafts (`endedDrafts`): a late save
                        cannot bring one back, and none is published twice. Route every save and clear through this
                        module so open pages hear of it
  types.ts              Shared backend types
web/src/                React frontend (Vite)
  main.tsx              Almost all screens/components: App, AppToolbar, StartPage/PrCard,
                        ReviewPage, PrHeaderStrip, PrSummary, GuideReview (always opens on the
                        explanation: what the PR does, why and how, as show-me markdown (explain,
                        EXPLAIN_VERSION, the only Guide analysis warmed on open). Its prompt gives a goal and
                        a length, never a list of sections: a prescribed shape made every PR read the same.
                        On request only: the walkthrough (guide-review; route rail + stops, reviewed stops
                        persist via guide stepStates) and, in the options menu, a model-written show-me HTML
                        page (code-walk, OVERVIEW_VERSION)),
                        FileNavigator, FileDiff/DiffRowView (files marked viewed-and-unchanged
                        start collapsed), ThreadBox, FocusAreaInline,
                        GitHubDraftReviewPanel, ReviewSummary, AiReviewPanel, and the modals
                        (Pi settings, memory, GPU workspace, sessions, logs)
  styles.css            Single stylesheet, ~5k lines. Order: design tokens + 3 theme blocks →
                        base/reset/focus → toolbar/panels → review layout → PR header/mode tabs →
                        guide → file navigator → diff table → threads/composers →
                        markdown → review summary/drafts → start page → Pi panel → modals →
                        media queries → mermaid/schematic/file snippets
  components/           Small shared pieces (Button→.ui-button, Modal→ModalShell, ActionMenu,
                        Tabs, Threads (resolved GitHub threads start collapsed), Markdown*,
                        Mermaid (a plain figure in text; pan/zoom only in its enlarged view), SchematicDiagram, PiTerminal, OverviewPage (the overview in a
                        sandbox="allow-scripts" frame, CSP blocking all network; its bridge themes it
                        and forwards chip clicks/`j` only on user activation; the new tab frames it in
                        the same sandbox, since a blob URL has the app's origin), PytorchWorkflow (start-page
                        PyTorch queues + PR-header stage strip), Inbox (start-page triage list +
                        "Your PRs" board grouped per collapsible repo, newest first, Open / Closed
                        (last 14 days) tabs; j/k ← → m g keyboard triage; opening a PR row marks its thread
                        done))
                        PaneStack: the Pi tab's findings, general review and terminal, with draggable dividers;
                        default sizes are in styles.css, the reader's in localStorage (weights: lib/pane-split.ts)
                        UnfinishedComments: text being written (line comments, replies, GitHub comment edits),
                        saved per comment in localStorage as it is typed and synced between tabs. Never part
                        of a review or copied feedback. Folded line markers are derived from it
                        (`placeLineComments` in lib/comments.ts), so never keep a text without one; the bar's
                        "Unsent N" menu lists them all, and texts whose line is gone show above the diff
  lib/                  diff parsing, comment helpers, guide steps, overview-page (frame/tab
                        documents for the overview), focus areas, highlight, dom
tests/unit/             node:test suites for backend api modules (run via tsx)
tests/e2e/              Playwright suite (pr-review.spec.ts, ~55 tests). herdr-stub/ stands in for `herdr-app`
                        and `hc` through PI_REVIEW_HERDR_BIN, which the Playwright config and
                        `npm run test:server` both set, so no test opens a pane in a real window; without it a
                        test server refuses. For a real launch, set HERDR_APP_HOME=/tmp/... and
                        HC_SESSION=test-... for both the window and the Pi Review server
scripts/                start.mjs + smoke scripts (gpu-workspace, chat latency)
docs/screenshots/       README images
vscode-extension/       Generated artifacts only (dist/), no source here
.agents/skills/         Project skills (pi-review-ux: browser-driven UX iteration)
```

## Running and iterating

| Command | What it does |
| --- | --- |
| `npm run dev` | Vite at `:5173` + API server at `:43133` (watch mode) |
| `npm run typecheck` | Server + web tsc |
| `npm run test:unit` | All unit tests (fast, no network) |
| `npm run build` | tsc + vite build into `dist-web`/`dist-server` |
| `npm run test:e2e:fast` | Build once, 3 workers, mocked-Pi e2e on port 43134 |
| `npm run test:e2e` | Full e2e (slower, traces/videos on failure) |
| `npm run validate` | typecheck + build + unit + e2e |
| `npm run usage:report` | Summarize the local usage JSONL (feature counts, latency, errors) |

Env vars: `PI_PR_REVIEW_PORT` (API), `PI_REVIEW_WEB_PORT` (Vite), `PI_REVIEW_STATE_PATH` (state
JSON; custom state also isolates session records and defaults checkouts to `<state>.cache`),
`PI_REVIEW_CACHE_DIR` (checkout root override; production default on macOS is
`~/Library/Caches/pi-review`), `PI_REVIEW_USAGE_LOG_PATH` (usage JSONL; defaults to `<state>.usage.jsonl` next to the
state file so test/dev instances never pollute the real log), `PI_REVIEW_ACTIVITY_PATH` (review activity
ledger; else `.pi-review.local.json` `activityLedgerPath`, honored only without a custom state path;
else `<state>.activity.jsonl`; GitHub review sync + `<ledger>.md` year report run only for the default
state unless `PI_REVIEW_ACTIVITY_SYNC=1`, `=0` disables), `PI_REVIEW_TEST_PORT` (Playwright
port override), `PI_REVIEW_FAST_TESTS=1` (fast e2e mode),
`PI_REVIEW_DISABLE_AUTO_REVIEWS=1` (suppress the on-open review/explanation warmup — REQUIRED for
any test or probe server, or PR opens will start real Pi jobs),
`PI_REVIEW_HERDR_BIN` (directory holding the `herdr-app` and `hc` to run instead of the installed ones),
`PI_REVIEW_SESSION_IDLE_MS` (idle time before a background Pi session's processes stop; default 10 minutes);
`PI_REVIEW_API_URL` / `PI_REVIEW_PR_KEY` / `PI_REVIEW_HEAD_SHA` / `PI_REVIEW_TARGET` are injected
into spawned Pi terminal sessions and smoke scripts, not something you set by hand.

Assume a running default-port server belongs to the user or another agent. Do not stop or restart
a dev server you did not launch. For separate feature work, use an isolated worktree plus unique
ports and state, for example:
`PI_PR_REVIEW_PORT=43135 PI_REVIEW_WEB_PORT=5175 PI_REVIEW_STATE_PATH=/tmp/pi-review-$USER-43135.json npm run dev`.
Stop only that process tree; never broad `pkill`/`killall`.

CLI checkout eviction is offline-only: `npm run cache -- inventory [--legacy]`, then after operator
confirmation and closing checkout users, `npm run cache -- evict [--legacy] --offline <id>`.
The explicit `/api/pr/checkout/delete` action may delete a clean worktree while its server owns
the cache: first await PR agent/terminal teardown, serialize with preparation and file users,
and run the same Git/data safety checks plus an external-user check. Keep the saved PR, drafts,
reviews, and session history; the shared clone stays cached. `/api/pr/checkout/prune` (Local checkouts -> Prune landed...)
batches that delete for landed PRs (merged, or closed with the merge bot's `Merged` label), skips PRs with a
live Pi terminal, and first re-fetches force-pushed reviewed revisions from GitHub (`preservePublishedRevisions`;
unpublished commits stay protected). Refetching a PR keeps its previous head as `refs/pi-pr-review/pr-N-rev-<sha>`. UI deletion must not call the
legacy saved-review removal contract `/api/pr/cleanup`. Ordinary worktree `sl/` metadata and an
ignored top-level `agent_space/` (agent review scratch) may be preserved in durable
`checkout-metadata/<worktree id>/<uuid>/` before server-owned deletion. Ignored Python bytecode in
`__pycache__/` (`*.pyc`/`*.pyo`) is regenerable and never blocks deletion or eviction; any other changed,
untracked, or ignored file still blocks it, and the refusal names the paths. Verify source and copied
manifests, keep recovery outside the deleted checkout, and refuse symlinks/special files or copy
failures. Do not treat this as permission to discard unknown metadata or unpublished commits.
Never remove saved PRs to reclaim cache space, bypass safety checks, steal a live ownership lock,
or move linked worktrees with a plain rename. Git cleanliness alone is not deletion evidence:
inspect detached HEAD reflogs, ignored files, Git linkage and administrative state too.
Keep Playwright cache roots outside `test-results/` (which it wipes) and use graceful SIGTERM
shutdown so test runs release lifetime ownership locks. Shutdown signal handlers must remain
installed throughout asynchronous startup/teardown; terminate owned WebSocket clients rather than
waiting for dead browsers to acknowledge closure. The npm launcher must forward signals and await
server exit. See `tests/unit/server-shutdown.test.ts` for the stale-lock regression. Never send
SIGKILL from a PTY/RPC exit callback: a reaped leader's numeric process group can be reused.
Contain signal/probe errors in awaited teardown, verify group absence with signal 0, and retain
failed terminal barriers across retries/session eviction. Unknown cleanup must block Refresh,
checkout/session deletion, and cache release—not crash the server or count as successful exit.
Explicit Refresh fetches uncached PR data,
awaits Pi session/terminal teardown, then resets the linked checkout to the matching remote PR HEAD
and cleans ordinary non-ignored untracked files. Opening a PR (`/api/pr/open`) whose existing
checkout is behind advances it automatically (fresh snapshot, Pi teardown first, worktree mode
`advance`) only when the checkout is clean and has no unpublished commits (both checked again after
teardown); a live Pi terminal is stopped for it (session history and review state persist). Otherwise
the open fails with `CHECKOUT_RESET_REQUIRED` and the explicit reset button. Opens fire on reload
and new tabs, so never let them discard local work. `/api/pr/activity` (used after comment/review actions) stays
non-destructive. Never wire those implicit activity callbacks to reset mode. Refresh preserves ignored environments, nested repos,
branch refs, and durable review state; full-clone eviction remains offline-only. See README for protected-entry handling. Production legacy
cleanup needs a read-only inventory and user confirmation; tests must use temporary Git repos.

## Backend-first feature workflow

When implementing or prototyping a new Pi Review feature, prove the behavior through the backend
contract before relying on the frontend.

- Put durable feature behavior in an injectable `src/*-api.ts` module with focused unit tests.
- Keep `src/server.ts` as dependency wiring and lifecycle only; route dispatch belongs in
  `src/server-router.ts` or a feature API module.
- Add or extend typed backend contracts before wiring UI text/protocols into React. Use
  `/api/pi/prompt` modes for durable agent prompts instead of constructing long prompts in the
  frontend. Feedback handoffs must distinguish requester-authored private drafts from GitHub
  discussion and AI suggestions using explicit provenance and source IDs. Own drafts are review
  instructions/questions, not threads needing replies. The copied feedback prompt (`review-feedback`)
  acts: clear notes are implemented without a sign-off round, and the agent asks short option-style
  questions only for ambiguous or wrong notes, answering in Done / Questions / Not changed lines.
- For "test this PR" or "have an agent try this out" flows, use the `test-pr` prompt contract via
  `/api/pi/prompt` with `{ mode: "test-pr", prKey, testIntent, files?, gpuRequired? }`.
- Validate backend behavior from the CLI first: targeted unit tests, direct module calls, local
  HTTP requests, or command-line repros against the checked-out PR/worktree.
- Only move to frontend/browser checks after the backend behavior is proven, or when the change is
  specifically UI wiring/interaction.

Backend contract endpoints should stay cheap enough for iterative agent prototyping. If a new
route adds filesystem, GitHub, Pi/LLM, GPU, or subprocess work, keep the expensive part explicit
in the contract and test the pure transformation/validation layer separately.

`fetchPullRequestReviewData` may be served from the TTL cache (`PI_REVIEW_PR_CACHE_MS`), so it
must stay a pure GitHub snapshot: local mutable state (e.g. viewed-file flags) is overlaid at
request time in `pr-api.ts` `hydrateReviewResponse`, keyed by file fingerprint so a changed file
drops its stale viewed mark.

## Frontend / UX iteration workflow

For CSS/markup work, drive the running app with `agent-browser` (see
`.agents/skills/pi-review-ux/SKILL.md`) instead of only reading code. The reliable loop:

- `npm run dev`, then open a real PR — the e2e default is
  `https://github.com/Dao-AILab/flash-attention/pull/2542` — to reach the review surfaces.
- Reproduce inline-thread state by clicking an added diff row. A single dispatched `click` opens
  the thread; do NOT also dispatch mousedown+mouseup, because the row's drag handlers + click
  toggle the thread back closed.
- Guard every `agent-browser` call with a `timeout` (e.g. `timeout 15 agent-browser ...`); if the
  dev server dies, an unguarded call blocks the whole session.

### rolldown-vite stale-transform gotcha (important)

This repo runs rolldown-vite (`vite@8.x`), whose dev HMR sometimes serves a **stale transform**:
the saved source has your edit but `http://127.0.0.1:5173/web/src/<file>` returns the old code, so
the browser renders pre-edit markup even after a hard reload.

- Confirm with `curl -s http://127.0.0.1:5173/web/src/main.tsx | rg -c 'my-new-token'`.
- If stale, restart only the `npm run dev` tree you launched, clear that worktree's
  `node_modules/.vite`, and restart with the same isolated ports.
- Prefer the loop: batch several edits → restart dev once → verify the served module contains your
  token → drive the browser. Do not rely on HMR for markup/class changes.

## Design system (styles.css)

Themes are selected via `:root[data-theme=…]` and registered in `web/src/lib/theme.ts` (name,
label, light/dark — the light flag drives Primer colorMode and mermaid darkMode). Seven ship:
`github-dark` (default), `github-dimmed`, `github-light`, `catppuccin-mocha`, `gruvbox-dark`,
`nord`, `solarized-light`. Every theme-able value must route through a CSS custom property; theme
blocks override only what differs. A Primer `[data-component="ThemeProvider"]` block re-maps the
core vars for Primer-rendered subtrees from Primer's own scheme — which suits the GitHub themes
only, so non-GitHub themes also define immutable `--app-*` palette aliases and a provider-scoped
block re-asserts both app tokens and Primer core vars from them (see the block after the bridge).
`--on-success` exists for themes whose success green needs dark text (Nord).

Token layer (defined once in `:root`; use these, never re-hardcode):

- Spacing: `--space-1..6` (4/8/12/16/20/24px). No ad-hoc 5/7/9/10/14px values.
- Type: `--text-xs/sm/md/lg/xl` (11/12/13/14/16px); `tabular-nums` for line numbers/counters;
  mono (`--font-mono`) only for code/diff/paths, `--font-system` for chrome.
- Radius: `--radius-sm/md/lg/xl` (4/6/8/12px) — controls md, cards lg, modals/popovers xl.
- Controls: `--control-h` (32px) and `--control-h-sm` (28px) button/input heights.
- Motion: `transition: background-color/border-color/color/box-shadow var(--dur-fast) var(--ease)`
  (120ms) on interactive elements. Never `transition: all`; never transitions on `.diff-row*`.
- Color/borders: hierarchy from background shifts (`--bg` → `--panel` → `--panel2`), not nested
  borders; `--border-soft` for internal dividers; `--hover-bg` / `--selected-bg` for states;
  `--on-accent` for text on filled buttons; `--add`/`--del` for diff tints (additions are
  deliberately slightly stronger than deletions — keep that asymmetry).
- Depth: `--shadow-raised` / `--shadow-popover` / `--shadow-modal` + `--overlay-bg`; shadows only
  on floating layers, all theme-aware.
- One sticky surface: with a PR open, the `.review-bar` (`π` home link + mode tabs + files chip + View menu +
  panel buttons + trailing "Tools" kebab menu holding New review / Open on GitHub / Refresh /
  Tools items / Theme select; class also `files-toolbar` for e2e) sticks at top 0, exactly
  `--sticky-toolbar-h` tall. The app toolbar renders only on the start page. The
  `--sticky-mode-tabs-h`/`--sticky-files-toolbar-h` vars are 0px so downstream `calc()` chains
  (file headers, guide stop card, side panel) keep deriving from `--sticky-toolbar-h`. Never
  reintroduce literal 48/83/127.

Component conventions:

- Modals: render through `ModalShell` (shared `.modal-close-button`, `.review-modal-card` flex
  column). Use `.pi-modal-head` / `.pi-modal-body` / `.pi-modal-foot`; the body is the single
  `flex:1; min-height:0; overflow:auto` scroll region — do not add `max-height: calc(90vh - Npx)`.
- Buttons: one system — `.ui-button` variants plus `.pi-primary`/`.composer-submit` for the rare
  accent-filled primary. The green `.review-changes-button` is the
  single deliberate GitHub-convention primary; don't add more saturated buttons.
- Tabs: flat underline idiom (`.side-tab` active = `box-shadow: inset 0 -2px 0 var(--accent)`),
  not pill treatments.
- Status: only the review-status badge is a colored pill; other metadata is plain muted text with
  `·` separators (see `.pr-header-meta` / `.pr-card-meta`).
- Uppercase micro-labels use the shared `.kicker` utility; keyboard hints use the shared `kbd`
  style; collapsible `<details>` get a `.disclosure-chevron` span.
- Auto-growing textareas: `autoGrowTextarea` from `web/src/lib/dom.ts` (`rows={1}` + `onInput`).
- Text inputs rely on the global soft `:focus-visible` ring (border tint + 3px accent glow); other
  interactive elements get the global 2px accent outline. Don't override either per-component.

## Validation expectations

- Run the most relevant targeted unit tests for the changed backend contract.
- Run `npm run typecheck` and `npm run build` before handoff.
- Run `npm run test:e2e:fast` (or targeted Playwright tests) when frontend/server wiring changes
  materially. E2e opens the pinned flash-attention PR through the real server + `gh`, and mocks Pi
  endpoints/terminal WebSocket in-page — so it needs network + `gh` auth but no Pi backend.
- E2e class names and geometry are load-bearing (e.g. `.review-bar` sticks at viewport top with
  the mode tabs inside it; `.focus-area-link-row`, `.draft-card`, `.composer-submit`, terminal
  textbox roles; the diff-view/threads toggles live in the review bar's View menu). When
  restyling, add classes rather than renaming, and keep rendered sticky offsets identical unless
  you update the spec.
- Pi terminals render with xterm's WebGL addon (canvas, no `.xterm-rows`), falling back to DOM;
  `data-renderer` on `.pi-native-terminal-surface` says which. E2e tests that read terminal text
  force DOM via `localStorage["pi-review-terminal-renderer"] = "dom"` (spec `beforeEach`); only
  the WebGL test keeps the GPU path.
- Treat e2e failures as real regressions; verify against a clean `HEAD` worktree
  (`git worktree add /tmp/pi-review-head HEAD` + symlinked `node_modules`) before assuming a
  failure is pre-existing. Known machine caveat: on hosts where agent shells cannot spawn Chromium
  (`bootstrap_check_in … Permission denied`), set `PI_REVIEW_E2E_SINGLE_PROCESS=1` (adds
  `--single-process --no-sandbox` launch args in playwright.config.ts) and run one test per
  invocation — start the server once yourself and use `PI_REVIEW_FAST_TESTS=1` per-test runs so
  it's reused;
  under that harness, "minimizes focus area links" fails on `HEAD` too — everything else must pass.
  The feedback-copy test now checks focus findings inline, not in the Pi panel, and passes in
  single-process mode. Never store wrapper configs or state you care about in `test-results/`
  (Playwright wipes it at startup).

## Skills

- `.agents/skills/pi-review-ux/SKILL.md` — browser-driven UX iteration for this repo
  (agent-browser workflow, isolated instances, validation loop). Load it before UI work.
