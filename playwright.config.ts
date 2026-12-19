import { defineConfig, devices } from "@playwright/test";
import { prepareFakeAgentRuntime } from "./tests/e2e/helpers/fake-adapters";

const agentRuntime = prepareFakeAgentRuntime();

export default defineConfig({
  testDir: "./tests/e2e",
  timeout: 45000,
  expect: {
    timeout: 5000,
  },
  fullyParallel: false,
  workers: 1,
  reporter: [
    ["list"],
    ["html", { open: "never", outputFolder: "test-results/html-report" }],
  ],
  outputDir: "test-results/artifacts",
  use: {
    baseURL: "http://127.0.0.1:3107",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    video: "retain-on-failure",
  },
  webServer: {
    command: "pnpm exec next dev -p 3107 --hostname 127.0.0.1",
    url: "http://127.0.0.1:3107",
    // Browser-level mocks cover every IM route, but a missed one must never create a database
    // inside the repository: keep the dev server on a throwaway store.
    env: {
      WEIBO_COOKIE: "",
      WEIBO_SESSION_FILE: "nonexistent-session-file-for-tests.json",
      WEIBO_IM_DB: ":memory:",
      WEIBO_IM_DATA_DIR: agentRuntime.dataDir,
      // No `weibo-im` shim is built for the browser suite; keep the fake agent's PATH inert.
      WEIBO_IM_CLI_DIR: agentRuntime.dataDir,
    },
    reuseExistingServer: false,
    timeout: 60000,
  },
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] },
    },
  ],
});
