import { describe, it, expect } from "vitest";
import { readFileSync, mkdtempSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const FILE = ".github/workflows/fmcc-nfcore-commerce-worker.yml";
const text = readFileSync(FILE, "utf8");

function step(id: "gate" | "drain") {
  const pattern = id === "gate"
    ? /id: gate\n        shell: bash\n        run: \|\n([\s\S]*?)(?=\n      - name:)/
    : /if: steps\.gate\.outputs\.ready == 'true'\n        shell: bash\n        run: \|\n([\s\S]*)$/;
  const match = text.match(pattern);
  if (!match) throw new Error("Missing NFCore worker step: " + id);
  return match[1].trimEnd().split("\n").map(line => line.slice(10)).join("\n");
}

const BASE = { FMCC_NFCORE_COMMERCE_WORKER_ENABLED: "", FMCC_AUTOMATION_BASE_URL: "", FMCC_NFCORE_COMMERCE_WORKER_SECRET: "" };

describe("NFCore commerce worker schedule is born OFF", () => {
  it("the scheduled job only runs when the owner sets the variable to true", () => {
    expect(text).toContain("vars.FMCC_NFCORE_COMMERCE_WORKER_ENABLED == 'true'");
    expect(text).toContain("github.ref == 'refs/heads/main'");
    expect(text).toContain("secrets.FMCC_NFCORE_COMMERCE_WORKER_SECRET");
  });

  it.skipIf(process.platform === "win32")("gate: unset or false is off, anything else fails closed", () => {
    const dir = mkdtempSync(join(tmpdir(), "nfcore-worker-gate-"));
    try {
      const run = (values: Record<string, string>) => {
        const output = join(dir, "output");
        rmSync(output, { force: true });
        const result = spawnSync("bash", ["-c", step("gate")], {
          env: { PATH: process.env.PATH, GITHUB_OUTPUT: output, ...BASE, ...values, NODE_ENV: "test" }, encoding: "utf8",
        });
        return { status: result.status, output: result.status === 0 ? readFileSync(output, "utf8") : "" };
      };
      expect(run({})).toEqual({ status: 0, output: "ready=false\n" });
      expect(run({ FMCC_NFCORE_COMMERCE_WORKER_ENABLED: "false" })).toEqual({ status: 0, output: "ready=false\n" });
      expect(run({ FMCC_NFCORE_COMMERCE_WORKER_ENABLED: "YES" }).status).toBe(1);
      expect(run({ FMCC_NFCORE_COMMERCE_WORKER_ENABLED: "true" }).status).toBe(1);
      expect(run({ FMCC_NFCORE_COMMERCE_WORKER_ENABLED: "true", FMCC_AUTOMATION_BASE_URL: "https://other.invalid",
        FMCC_NFCORE_COMMERCE_WORKER_SECRET: "synthetic-test-only" }).status).toBe(1);
      expect(run({ FMCC_NFCORE_COMMERCE_WORKER_ENABLED: "true", FMCC_AUTOMATION_BASE_URL: "https://app.fmcommand.com.br",
        FMCC_NFCORE_COMMERCE_WORKER_SECRET: "synthetic-test-only" })).toEqual({ status: 0, output: "ready=true\n" });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it.skipIf(process.platform === "win32")("drain confirms the inbox before delivering the outbox, with a stub transport", () => {
    const dir = mkdtempSync(join(tmpdir(), "nfcore-worker-drain-"));
    try {
      // Stub curl: never touches the network. Answers from a per-stage script.
      const log = join(dir, "calls");
      const curl = join(dir, "curl");
      writeFileSync(curl, [
        "#!/usr/bin/env bash",
        "out=''; url=''",
        "while [[ $# -gt 0 ]]; do case \"$1\" in --output) out=\"$2\"; shift 2;; http*) url=\"$1\"; shift;; *) shift;; esac; done",
        "stage=inbox; [[ \"$url\" == */outbox/* ]] && stage=outbox",
        "echo \"$stage\" >> " + JSON.stringify(log),
        "n=$(grep -c \"^$stage$\" " + JSON.stringify(log) + ")",
        "var=ANSWERS_${stage^^}; read -ra answers <<< \"${!var}\"",
        "state=${answers[$((n-1))]:-idle}",
        "printf '{\"result\":\"%s\"}' \"$state\" > \"$out\"",
        "printf 200",
      ].join("\n"));
      chmodSync(curl, 0o755);
      const run = (inbox: string, outbox: string) => {
        rmSync(log, { force: true });
        const result = spawnSync("bash", ["-c", step("drain")], {
          env: { PATH: dir + ":" + process.env.PATH, ANSWERS_INBOX: inbox, ANSWERS_OUTBOX: outbox,
            FMCC_AUTOMATION_BASE_URL: "https://app.fmcommand.com.br", FMCC_NFCORE_COMMERCE_WORKER_SECRET: "synthetic-test-only",
            GITHUB_RUN_ID: "1", GITHUB_RUN_ATTEMPT: "1", NODE_ENV: "test" },
          encoding: "utf8",
        });
        return { status: result.status, calls: readFileSync(log, "utf8").trim().split("\n") };
      };
      expect(run("applied idle", "delivered idle")).toEqual({ status: 0, calls: ["inbox", "inbox", "outbox", "outbox"] });
      expect(run("retry idle", "idle")).toEqual({ status: 1, calls: ["inbox", "inbox", "outbox"] });
      expect(run("bogus", "idle").status).toBe(1);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
