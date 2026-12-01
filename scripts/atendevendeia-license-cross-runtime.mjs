#!/usr/bin/env node
/** Mandatory synthetic cross-runtime gate; no service or TLS fallback. */
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, readFileSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const fail = code => { throw new Error("ATENDEVENDEIA_C04_" + code); };
const commandRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const consumerRoot = process.env.ATENDEVENDEIA_FIXTURE_ROOT;
if (!consumerRoot || !isAbsolute(consumerRoot) || realpathSync(consumerRoot) !== consumerRoot ||
    !existsSync(join(consumerRoot, "tests/commandLicenseServer.fixture.ts")) ||
    !existsSync(join(consumerRoot, "node_modules/tsx/package.json"))) fail("CONSUMER_CHECKOUT_REQUIRED");
for (const [local, remote] of [
  ["src/domain/integration/atendevendeia-license-contract.ts", "src/command/licenseContract.ts"],
  ["tests/fixtures/command-license-v1/golden.json", "tests/fixtures/command-license-v1/golden.json"],
  ["tests/fixtures/command-license-v1/t12-v1.json", "src/plans/catalogs/t12-v1.json"],
  ["src/domain/billing/atende-license-catalog-v1.json", "src/plans/catalogs/t12-v1.json"],
]) {
  if (!readFileSync(join(commandRoot, local)).equals(readFileSync(join(consumerRoot, remote)))) fail("CONTRACT_OR_CATALOG_DRIFT");
}
let database;
try { database = new URL(process.env.DATABASE_URL ?? ""); } catch { fail("DISPOSABLE_POSTGRES_REQUIRED"); }
if (!["postgres:", "postgresql:"].includes(database.protocol) ||
    !["localhost", "127.0.0.1", "[::1]"].includes(database.hostname) ||
    !/^\/fmcc(?:[_a-z0-9-]*)$/.test(database.pathname) || /prod/i.test(database.pathname)) fail("DISPOSABLE_POSTGRES_REQUIRED");
if (!process.env.BETTER_AUTH_SECRET || process.env.BETTER_AUTH_SECRET.length < 32) fail("SYNTHETIC_AUTH_SECRET_REQUIRED");
if (process.env.GOOGLE_APPLICATION_CREDENTIALS || process.env.GOOGLE_CLOUD_KEYFILE_JSON ||
    process.env.GCLOUD_KEYFILE_PATH || process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0") fail("REAL_CREDENTIAL_OR_TLS_BYPASS_DENIED");
const exact = { NODE_ENV: "test", T10_FIRESTORE_EMULATOR: "true", FIRESTORE_EMULATOR_HOST: "127.0.0.1:8089", FIREBASE_PROJECT_ID: "demo-atendevende-t10" };
for (const [name, value] of Object.entries(exact)) {
  if (process.env[name] && process.env[name] !== value) fail("EMULATOR_SCOPE_INVALID");
}
const java = spawnSync("java", ["-version"], { encoding: "utf8", timeout: 10_000 });
if (java.status !== 0 || !/version\s+"21(?:\.|\")/.test(java.stderr + java.stdout)) fail("JAVA_21_REQUIRED");
if (!existsSync("/tmp/firestore-emulator.jar")) fail("PINNED_EMULATOR_REQUIRED");

process.umask(0o077);
const work = mkdtempSync(join(realpathSync(tmpdir()), "atende-command-c04-"));
chmodSync(work, 0o700);
function openssl(args) {
  const result = spawnSync("openssl", args, { cwd: work, stdio: "pipe", timeout: 15_000 });
  if (result.status !== 0) fail("SYNTHETIC_TLS_SETUP_FAILED");
}
let child;
try {
  openssl(["req", "-x509", "-newkey", "rsa:2048", "-sha256", "-days", "1", "-nodes", "-subj", "/CN=AtendeVendeIA C04 Synthetic CA", "-keyout", "ca.key", "-out", "ca.pem"]);
  openssl(["req", "-newkey", "rsa:2048", "-sha256", "-nodes", "-subj", "/CN=localhost", "-keyout", "server.key", "-out", "server.csr"]);
  writeFileSync(join(work, "server.ext"), "subjectAltName=DNS:localhost,IP:127.0.0.1\nextendedKeyUsage=serverAuth\nbasicConstraints=CA:FALSE\n", { mode: 0o600 });
  openssl(["x509", "-req", "-in", "server.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial", "-days", "1", "-sha256", "-extfile", "server.ext", "-out", "server.pem"]);
  for (const name of ["license"]) {
    writeFileSync(join(work, name + ".key"), randomBytes(32).toString("hex") + "\n", { mode: 0o600 });
  }
  for (const file of readdirSync(work)) chmodSync(join(work, file), 0o600);
  const env = {
    ...process.env, ...exact, NODE_OPTIONS: "", NODE_EXTRA_CA_CERTS: join(work, "ca.pem"),
    ATENDEVENDEIA_C04_WORKDIR: work,
    ATENDEVENDEIA_C04_MANIFEST: join(work, "fixture-manifest.json"),
    ATENDEVENDEIA_C04_TLS_KEY: join(work, "server.key"),
    ATENDEVENDEIA_C04_TLS_CERT: join(work, "server.pem"),
  };
  console.log("ATENDEVENDEIA_C04_BEGIN:real_https_real_firestore_real_postgres");
  child = spawn("bash", [join(consumerRoot, "scripts/t13FirestoreEmulatorHarness.sh"), "command-c04-cross",
    process.execPath, join(commandRoot, "node_modules/vitest/vitest.mjs"), "run", "--root", commandRoot,
    "--config", join(commandRoot, "vitest.atende-license.config.ts")], { cwd: consumerRoot, env, stdio: "inherit" });
  const result = await new Promise((done, reject) => { child.once("error", reject); child.once("exit", (code, signal) => done({ code, signal })); });
  if (result.code !== 0) { process.exitCode = result.code ?? 1; console.error("ATENDEVENDEIA_C04_FAILED"); }
  else console.log("ATENDEVENDEIA_C04_PASS");
} finally {
  if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
  rmSync(work, { recursive: true, force: true });
}
