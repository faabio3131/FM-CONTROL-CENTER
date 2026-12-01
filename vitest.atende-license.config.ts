import { defineConfig } from "vitest/config";

/** Deliberately excluded from npm test: this gate requires both real disposable
 * persistence engines and the other repository's actual HTTPS router. */
export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/atendevendeia-license-cross-runtime.scenario.ts"],
    fileParallelism: false,
    sequence: { concurrent: false },
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
  resolve: { alias: { "@": new URL("./src", import.meta.url).pathname } },
});
