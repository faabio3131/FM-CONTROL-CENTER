import { existsSync } from "node:fs";
import { defineConfig } from "@playwright/test";

/** Isolated browser gate: real React components and mocked same-origin APIs.
 * No application server, database, provider, key or deployed environment. */
export default defineConfig({
  testDir: "./e2e", testMatch: ["atende-license-panel.spec.ts", "atende-license-preflight.spec.ts"], workers: 1, retries: 0,
  timeout: 30_000, expect: { timeout: 5_000 }, reporter: "list",
  use: { browserName: "chromium", headless: true, viewport: { width: 1366, height: 768 },
    launchOptions: { executablePath: process.env.FMCC_C04_BROWSER_EXECUTABLE ??
      (existsSync("/usr/lib/chromium/chromium") ? "/usr/lib/chromium/chromium" : undefined) } },
});
