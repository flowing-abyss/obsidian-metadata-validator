import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // The development vault symlinks its plugin folder back to the repo root.
    include: ["src/**/*.test.ts"],
    globals: true,
    environment: "jsdom",
    alias: { obsidian: "obsidian-test-mocks/obsidian" },
    setupFiles: ["obsidian-test-mocks/vitest-setup"],
    coverage: {
      provider: "v8",
      reporter: ["text", "lcov", "json-summary"],
      include: ["src/**/*.ts"],
      exclude: ["**/__tests__/**", "src/types.ts"],
      thresholds: {
        lines: 70,
        branches: 65,
        functions: 60,
        statements: 69,
        // Keep the original core thresholds while reporting the UI and lifecycle too.
        "src/{commands,manifest,rules,schema,utils,validation}/**/*.ts": {
          lines: 95,
          branches: 85,
          functions: 95,
          statements: 95,
        },
      },
    },
  },
});
