---
name: pi-review-ux
description: Use when changing, testing, or reviewing the Pi Review web UI/UX. Covers running the local app, using agent-browser for exploratory browser checks, and validating with the project test suite.
---

# Pi Review UX

Use this skill for Pi Review web UI changes, exploratory UX checks, accessibility tree inspection, screenshots, and browser-driven bug reproduction.

## Browser automation

Use the installed `agent-browser` CLI for browser work. The source-managed global skill is:

`~/.agents/skills/agent-browser/SKILL.md`

Before invoking `agent-browser`, load the installed version's workflow content:

```bash
agent-browser skills get core
```

Use `agent-browser skills get core --full` when you need the full command reference. Prefer the CLI's current skill content over memorized commands because it matches the installed `agent-browser` version.

## Local app workflow

Run the app from the repo root:

```bash
npm run dev
```

The web app is served by Vite and the API server runs alongside it. Use browser automation against the Vite URL printed by the command, normally `http://127.0.0.1:5173`.

Assume a server on the default ports belongs to the user or another agent. For independent feature work, use an isolated worktree and launch a separate instance with unique ports and state:

```bash
PI_PR_REVIEW_PORT=43135 PI_REVIEW_WEB_PORT=5175 PI_REVIEW_STATE_PATH=/tmp/pi-review-$USER-43135.json npm run dev
```

Such an instance never touches the real Herdr window: with `?embed=herdr`, **Open Pi** refuses unless `HERDR_APP_HOME` and `HC_SESSION` name a test window, or `PI_REVIEW_HERDR_BIN=$PWD/tests/e2e/herdr-stub` and `PI_REVIEW_HERDR_STUB_LOG=<existing file>` select the stand-in.

Choose unused ports for each agent, keep the process in a dedicated terminal, and stop only the process tree you launched. Never use broad `pkill` or `killall` cleanup commands.

### HMR gotcha (rolldown-vite)

This repo runs rolldown-vite (`vite@8.x`), whose dev HMR sometimes serves a **stale transform**: the saved source has your edit but `http://127.0.0.1:5173/web/src/<file>` returns the old code, so the browser renders pre-edit markup. Symptoms: a class/string you just added is missing from the rendered DOM even after a hard reload.

When this happens, do not keep reloading the browser. Instead:

1. Confirm staleness by curling the served module and grepping for your new token, e.g. `curl -s http://127.0.0.1:5173/web/src/main.tsx | rg -c 'my-new-class'`.
2. If it is missing, restart only the dev server you launched, clear that worktree's `node_modules/.vite`, then restart with the same isolated ports.
3. Re-verify the served module contains your token before driving the browser.

Prefer the loop: edit → (batch several edits) → restart dev once → verify served module → drive browser. Avoid relying on HMR for markup/class changes.

## Validation

For behavior changes, run the most targeted command first when possible, then the full validation before handoff:

```bash
npm run typecheck
npm run build
npm run test:e2e
```

The full project validation is:

```bash
npm run validate
```

## Fast inner loop for tests

`npm run test:e2e` cold-starts a freshly-built server every invocation (~30s of overhead before tests even start). For iteration, use the fast path instead:

1. Start a long-running test server in a separate terminal (vite-builds once, then runs the server via `tsx` so no `tsc` step; it runs the Herdr stand-in, never the real one):

   ```bash
   npm run test:server
   ```

2. Run targeted tests in fast mode (reuses the running server, parallelizes with `workers=3`, drops trace/video):

   ```bash
   npm run test:e2e:fast -- -g "pattern"
   npm run test:e2e:fast -- tests/e2e/pr-review.spec.ts -g "Pi review"
   ```

Per-test cost drops from ~7s to ~2.5s; full `pr-review` suite drops from ~1m49s to ~1m13s. After editing `web/src/`, the next fast-mode run rebuilds via `vite build` (~0.8s) automatically; after editing `src/server.ts`, restart `npm run test:server`.

The full `pr-review` e2e suite passes on `HEAD` (25/25). The earlier fixture-drift/stale-selector failures were repaired by making the tests source rows via `openFileWithAddedRows`, assert `>=` file counts, target `.local-comment-timeline` for line-thread messages, and rely on hash-restore after reload. If a pr-review test fails, treat it as a real regression and verify on a clean `HEAD` before assuming it is pre-existing.

## Pi runtime integration checks

- Mocked browser tests do not verify launcher authentication. Run `npm run pi:smoke` for a real background reply, server-owned draft tool, terminal reply/reconnect, and process cleanup.
- Test local launcher configuration with `PI_BIN` and `PI_BINARY_OVERRIDE` unset; otherwise an agent shell can hide a missing app configuration.
- Use an executable launcher path, not an interactive shell per terminal: prompt plugins can leave detached helpers behind. Check for surviving owned processes after teardown, not just the PTY's exit event.
- In terminal probes, wait for the model footer/editor before sending input; a PTY `ready` message only means the process was spawned.
- Diagnose agent tool calls separately from extension-owned subprocesses. Repeated `git status` can be a footer poller, not an LLM action; UI timers must require `ctx.mode === "tui"` (`hasUI` is also true in RPC).
- Keep review workspace/environment guidance in `src/pi-review-workspace.ts` and test both parent prompts and delegated task injection. Missing packages should end bounded local discovery, not trigger a whole-disk search.

## UX review checklist

- Drive the changed flow in the browser instead of only reading code.
- Capture a screenshot or accessibility-tree snapshot for visual or interaction issues.
- Check keyboard/focus behavior for modals, menus, comment threads, and the Pi side panel.
- Verify loading, empty, error, and success states when the change touches data fetching or Pi responses.
- Keep fixes in source files under `src/` and `web/src/`; generated `dist-*` files are build artifacts unless the release flow explicitly requires them.
