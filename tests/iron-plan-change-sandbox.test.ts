import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";

it("runs historical sandbox regressions and the separate canonical rule #317 evidence checks on Node 24", () => {
  const result = execFileSync(process.execPath, [
    "--test", "--test-reporter=tap",
    "scripts/test-iron-expiry-simulator.mjs", "scripts/test-iron-plan-change.mjs", "scripts/verify-iron-plan-change.test.mjs",
  ], { encoding: "utf8" });
  expect(result).toContain("# fail 0");
});
