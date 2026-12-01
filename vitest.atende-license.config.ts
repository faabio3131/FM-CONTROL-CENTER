import { defineConfig } from "vitest/config";

/** Requires both real disposable stores and the native consumer HTTPS router. */
export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/atende-license-cross-runtime.scenario.ts"],
    fileParallelism: false,
    sequence: { concurrent: false },
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
  resolve: { alias: { "@": new URL("./src", import.meta.url).pathname } },
});
