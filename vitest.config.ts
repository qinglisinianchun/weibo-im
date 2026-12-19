import { defineConfig } from "vitest/config";
import path from "node:path";

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    exclude: ["tests/e2e/**", "node_modules/**"],
    // Every test worker gets its own throwaway SQLite database (ADR-0003 D3).
    env: {
      WEIBO_IM_DB: ":memory:",
      // Pairs with any WEIBO_COOKIE a test stubs; a credential without its account is no session.
      WEIBO_ACCOUNT_ID: "9001",
    },
  },
  resolve: {
    alias: [
      {
        find: "@",
        replacement: path.resolve(__dirname, "./src"),
      },
    ],
  },
});
