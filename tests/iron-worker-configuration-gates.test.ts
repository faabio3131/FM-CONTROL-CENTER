import { describe, it, expect } from "vitest";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const workers = [
  ["asaas-webhook-reconciliation", "FMCC_IRON_ASAAS_RECONCILER_BASE_URL", "FMCC_IRON_ASAAS_WEBHOOK_WORKER_SECRET", ""],
  ["outbox-delivery", "FMCC_IRON_OUTBOX_WORKER_BASE_URL", "FMCC_IRON_OUTBOX_WORKER_SECRET", ""],
  ["cakto-credit-delivery", "FMCC_AUTOMATION_BASE_URL", "FMCC_IRON_CREDIT_WORKER_SECRET", "FMCC_CAKTO_CREDITS_OUTBOX_ENABLED"],
  ["cakto-entitlement-delivery", "FMCC_AUTOMATION_BASE_URL", "FMCC_IRON_ENTITLEMENT_WORKER_SECRET", "FMCC_CAKTO_OUTBOX_ENABLED"],
  ["cakto-readback", "FMCC_AUTOMATION_BASE_URL", "FMCC_IRON_CAKTO_READBACK_WORKER_SECRET", "FMCC_CAKTO_READBACK_ENABLED"],
] as const;

function gate(name: string) {
  const text = readFileSync(".github/workflows/fmcc-iron-" + name + ".yml", "utf8");
  const match = text.match(/id: gate\n        shell: bash\n        run: \|\n([\s\S]*?)(?=\n      - name:)/);
  if (!match) throw new Error("Missing worker gate: " + name);
  return match[1].trimEnd().split("\n").map(line => line.slice(10)).join("\n");
}

describe("INFRA-04: worker configuration cannot silently pass", () => {
  for (const [name, url, secret, flag] of workers) {
    it(name + " has explicit fail-closed configuration", () => {
      const script = gate(name);
      expect(script).toContain("::error::");
      expect(script).toContain("exit 1");
      expect(script).toContain("https://app.fmcommand.com.br");
      if (flag) {
        expect(script).toContain('"' + "$" + flag + '" == "false"');
        expect(script).toContain("activation must be explicitly true or false");
      } else {
        expect(script).not.toContain("exit 0");
      }
    });
    // Real gate execution in the Linux CI runner, with synthetic variables
    // only. Never run the delivery step or make a provider/network request.
    it.skipIf(process.platform === "win32")(name + " rejects missing/invalid activation or credentials", () => {
      const dir = mkdtempSync(join(tmpdir(), "iron-worker-gate-"));
      try {
        const run = (values: Record<string, string>) => {
          const output = join(dir, "output");
          rmSync(output, { force: true });
          const result = spawnSync("bash", ["-c", gate(name)], {
            env: { PATH: process.env.PATH, GITHUB_OUTPUT: output, [url]: "", [secret]: "", ...(flag ? { [flag]: "" } : {}), ...values, NODE_ENV: "test" },
            encoding: "utf8",
          });
          expect(result.error).toBeUndefined();
          return { status: result.status, output: result.status === 0 ? readFileSync(output, "utf8") : "" };
        };
        expect(run({}).status).toBe(1);
        if (flag) {
          expect(run({ [flag]: "invalid" }).status).toBe(1);
          expect(run({ [flag]: "false" })).toEqual({ status: 0, output: "ready=false\n" });
        }
        const enabled = flag ? { [flag]: "true" } : {};
        expect(run(enabled).status).toBe(1);
        expect(run({ ...enabled, [url]: "https://other.invalid", [secret]: "synthetic-test-only" }).status).toBe(1);
        expect(run({ ...enabled, [url]: "https://app.fmcommand.com.br", [secret]: "synthetic-test-only" })).toEqual({ status: 0, output: "ready=true\n" });
      } finally { rmSync(dir, { recursive: true, force: true }); }
    });
  }
});
