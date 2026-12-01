import { defineConfig } from "vitest/config";

/** Unit tests of the eval harness's pure parts, in plain Node (the root config runs the Workers tests). */
export default defineConfig({
  test: {
    include: ["evals/test/**/*.test.ts"],
    environment: "node",
  },
});
