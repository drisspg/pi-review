import { defineConfig } from "@playwright/test";
import { resolve } from "node:path";
import { tmpdir } from "node:os";

const port = Number.parseInt(process.env.PI_REVIEW_TEST_PORT ?? process.env.PI_PR_REVIEW_PORT ?? "43134", 10);
const fast = process.env.PI_REVIEW_FAST_TESTS === "1";
const statePath = resolve("test-results", `e2e-state-${port}.json`);
// PR data caching: every test re-opens the same pinned PR, so fetch it from GitHub once instead of ~60 times.
// Playwright wipes test-results, including while reusing a live server: keep its owner lock outside it.
const cachePath = resolve(tmpdir(), `pi-review-e2e-cache-${port}`);
// The server runs these instead of the real Herdr commands (npm run test:server sets the same): a test may never
// open a pane in the developer's window. The specs refuse to click Open Pi unless the server start left this log.
const herdrStub = resolve("tests/e2e/herdr-stub");
const herdrLog = resolve(tmpdir(), `pi-review-e2e-herdr-${port}.jsonl`);
const stateEnv = `PI_REVIEW_HERDR_BIN=${JSON.stringify(herdrStub)} PI_REVIEW_HERDR_STUB_LOG=${JSON.stringify(herdrLog)} PI_REVIEW_STATE_PATH=${JSON.stringify(statePath)} PI_REVIEW_CACHE_DIR=${JSON.stringify(cachePath)} PI_REVIEW_DISABLE_AUTO_REVIEWS=1 PI_REVIEW_PR_CACHE_MS=600000`;
const command = fast
  ? `rm -f ${JSON.stringify(statePath)} && : > ${JSON.stringify(herdrLog)} && ${stateEnv} PI_PR_REVIEW_PORT=${port} npx tsx src/server.ts`
  : `rm -f ${JSON.stringify(statePath)} && : > ${JSON.stringify(herdrLog)} && ${stateEnv} PI_PR_REVIEW_PORT=${port} npm start`;

export default defineConfig({
  testDir: "tests/e2e",
  timeout: fast ? 30_000 : 90_000,
  expect: { timeout: 10_000 },
  workers: fast ? 3 : 1,
  fullyParallel: fast,
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    trace: fast ? "off" : "retain-on-failure",
    screenshot: "only-on-failure",
    video: fast ? "off" : "retain-on-failure",
    // Sandboxed agent shells on macOS deny Chromium's Mach port bootstrap; single-process mode avoids the helper processes.
    ...(process.env.PI_REVIEW_E2E_SINGLE_PROCESS === "1" ? { launchOptions: { args: ["--single-process", "--no-sandbox"] } } : {}),
  },
  webServer: {
    command,
    url: `http://127.0.0.1:${port}/api/health`,
    reuseExistingServer: fast,
    // Default Playwright SIGKILL leaves the lifetime cache lock behind.
    gracefulShutdown: { signal: "SIGTERM", timeout: 10_000 },
    timeout: 30_000,
  },
});
