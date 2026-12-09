import { defineConfig } from "vitest/config";

/**
 * S-4 real-Postgres integration project. Global setup loads the test-only env
 * files, guards the URL, then migrates and resets the disposable branch before
 * any test deletes rows.
 */
export default defineConfig({
  test: {
    environment: "node",
    globals: false,
    include: ["tests/integration/**/*.test.ts"],
    globalSetup: ["tests/integration/_setup/global-setup.ts"],
    // A shared database and shared fixture rows require serial execution.
    fileParallelism: false,
    sequence: { concurrent: false },
    hookTimeout: 30_000,
    testTimeout: 30_000,
  },
});
