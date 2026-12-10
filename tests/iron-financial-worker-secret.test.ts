import { describe, expect, it } from "vitest";
import { ironFinancialWorkerSecret } from "../src/config/env";
import { verifyScheduledWorkerBearer } from "../src/application/security/verify-scheduled-worker-bearer";

const env = {
  FMCC_IRON_CREDIT_WORKER_SECRET: "a".repeat(40),
  FMCC_IRON_ENTITLEMENT_WORKER_SECRET: "b".repeat(40),
  FMCC_IRON_CAKTO_READBACK_WORKER_SECRET: "c".repeat(40),
  FMCC_ALERT_AUTOMATION_SCHEDULER_SECRET: "d".repeat(40),
};
const capabilities = ["credits", "entitlements", "readback"] as const;
describe("IRON financial worker capability isolation", () => {
  it("accepts only the capability-specific token", () => {
    for (const capability of capabilities) {
      const secret = ironFinancialWorkerSecret(capability, env);
      for (const candidate of capabilities) {
        const submitted = ironFinancialWorkerSecret(candidate, env);
        expect(verifyScheduledWorkerBearer("Bearer " + submitted, secret)).toBe(candidate === capability);
      }
      expect(verifyScheduledWorkerBearer("Bearer " + env.FMCC_ALERT_AUTOMATION_SCHEDULER_SECRET, secret)).toBe(false);
    }
  });
  it("fails closed without a dedicated token and on shared or malformed tokens", () => {
    expect(() => ironFinancialWorkerSecret("credits", { FMCC_ALERT_AUTOMATION_SCHEDULER_SECRET: env.FMCC_ALERT_AUTOMATION_SCHEDULER_SECRET })).toThrow();
    for (const invalid of ["short", "a ".repeat(20), "a".repeat(256), env.FMCC_IRON_ENTITLEMENT_WORKER_SECRET, env.FMCC_ALERT_AUTOMATION_SCHEDULER_SECRET]) {
      expect(() => ironFinancialWorkerSecret("credits", { ...env, FMCC_IRON_CREDIT_WORKER_SECRET: invalid })).toThrow();
    }
  });
});
