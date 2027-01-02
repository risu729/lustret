import { defineConfig } from "vitest/config";

const tests = {
  restoreMocks: true,
  setupFiles: "runtime/test-clock.mjs",
  // Some tests start a server or build a Worker first.
  testTimeout: 60_000,
  hookTimeout: 60_000,
};

export default defineConfig({
  test: {
    projects: [
      {
        oxc: { jsx: { runtime: "automatic" } },
        test: {
          ...tests,
          name: "unit",
          include: ["{mcp,mcp/page,runtime,managed,guest,.github/scripts}/*.test.{mjs,ts}"],
        },
      },
      // Needs the built Worker and its image, so only `mise run check:runtime` runs it.
      { test: { ...tests, name: "image", include: ["runtime/built.mjs"] } },
    ],
  },
});
