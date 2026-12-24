import { describe, it, expect } from "vitest";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

describe("Cakto scheduled workers: safe transport failure and no replay", () => {
  for (const name of ["credit-delivery","entitlement-delivery","readback"]) {
    it.skipIf(process.platform === "win32")(name + " classifies transport errors and never retries a POST", () => {
      const workflow=readFileSync(".github/workflows/fmcc-iron-cakto-"+name+".yml","utf8");
      expect(workflow).toContain("if: github.ref == 'refs/heads/main'");
      const script=workflow.split("        run: |\n").at(-1)!.trimEnd().split("\n").map(l=>l.slice(10)).join("\n");
      const dir=mkdtempSync(join(tmpdir(),"fmcc-cakto-transport-"));
      try {
        for (const [code,category] of [[6,"dns"],[7,"connection"],[28,"timeout"],[60,"tls"],[56,"transport"]]) {
          const count=join(dir,"calls");
          rmSync(count,{force:true});
          const stub='curl() { printf "x" >> "$CALLS"; printf "000"; return "$CURL_CODE"; }\n';
          const result=spawnSync("bash",["-c",stub+script],{
            encoding:"utf8",
            env:{PATH:process.env.PATH,CALLS:count,CURL_CODE:String(code),GITHUB_RUN_ID:"123",GITHUB_RUN_ATTEMPT:"1",
              FMCC_AUTOMATION_BASE_URL:"https://app.fmcommand.com.br",
              FMCC_IRON_CREDIT_WORKER_SECRET:"synthetic-fixture",FMCC_IRON_ENTITLEMENT_WORKER_SECRET:"synthetic-fixture",
              FMCC_IRON_CAKTO_READBACK_WORKER_SECRET:"synthetic-fixture",NODE_ENV:"test"}
          });
          expect(result.error).toBeUndefined();
          expect(result.status).toBe(code);
          expect(result.stdout).toContain("transport failed: "+category);
          expect(result.stdout+result.stderr).not.toContain("synthetic-fixture");
          expect(readFileSync(count,"utf8")).toBe("x");
        }
      } finally {rmSync(dir,{recursive:true,force:true});}
    });
  }
});
