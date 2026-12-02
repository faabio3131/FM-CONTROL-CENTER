import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { lstatSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { and, eq } from "drizzle-orm";
import { db, pool } from "@/infrastructure/db/client";
import { canonicalFacts, productDefinitions, sourceDefinitions, syncExecutions } from "@/infrastructure/db/platform-schema";
import { PostgresSourceRepository, PostgresSyncRepository, PostgresCanonicalFactRepository } from "@/infrastructure/integration/postgres-repositories";
import { PostgresProductRepository } from "@/infrastructure/products/postgres-product-repository";
import { ProductRegistryService } from "@/application/products/product-registry-service";
import { SourceRegistryService } from "@/application/integration/source-registry-service";
import { ConnectorRuntime } from "@/application/integration/connector-runtime";
import type { SourceDefinition } from "@/domain/integration/contracts";
import type { TenantContext } from "@/domain/security/tenant-context";
import {
  ATENDEVENDEIA_BINDINGS_SCHEMA, ATENDEVENDEIA_COMMERCIAL_SOURCE_TYPE, ATENDEVENDEIA_COMMERCIAL_SECRET_REF,
  ATENDEVENDEIA_USAGE_SOURCE_TYPE, ATENDEVENDEIA_USAGE_SECRET_REF, ATENDEVENDEIA_READ_PATH, ATENDEVENDEIA_READ_SCHEMA,
  ATENDEVENDEIA_REQUEST_SIGNATURE_DOMAIN, type AtendeVendeiaReadDomain,
} from "@/domain/integration/atendevendeia-read-contract";
import { AtendeVendeiaCommercialConnector, AtendeVendeiaOperationalUsageConnector } from "@/infrastructure/integration/atendevendeia-read-connectors";
import type { AtendeVendeiaReadBinding } from "@/infrastructure/integration/atendevendeia-read-transport";

const work = process.env.ATENDEVENDEIA_CROSS_RUNTIME_WORKDIR;
const consumerRoot = process.env.ATENDEVENDEIA_FIXTURE_ROOT;
if (!work || !consumerRoot || resolve(work) !== work || realpathSync(work) !== work ||
  (lstatSync(work).mode & 0o777) !== 0o700 || process.env.NODE_ENV !== "test" ||
  process.env.T10_FIRESTORE_EMULATOR !== "true" || process.env.FIRESTORE_EMULATOR_HOST !== "127.0.0.1:8089" ||
  process.env.FIREBASE_PROJECT_ID !== "demo-atendevende-t10" || process.env.GOOGLE_APPLICATION_CREDENTIALS ||
  process.env.NODE_EXTRA_CA_CERTS !== join(work, "ca.pem") || process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0") {
  throw new Error("The real cross-runtime scenario must run through scripts/atendevendeia-cross-runtime.mjs");
}
const workdir: string = work, fixtureRoot: string = consumerRoot;
const commandRegistry = join(workdir, "command-bindings.json"), consumerRegistry = join(workdir, "consumer-bindings.json");
const suffix = randomUUID().replaceAll("-", ""), localTenants = { alpha: "c08_a_" + suffix, beta: "c08_b_" + suffix, forbidden: "c08_x_" + suffix };
const contexts: Record<"a" | "b", TenantContext> = {
  a: { tenantId: "c08_command_a_" + suffix, userId: "synthetic-owner-a", role: "owner", correlationId: "c08-real-a" },
  b: { tenantId: "c08_command_b_" + suffix, userId: "synthetic-owner-b", role: "owner", correlationId: "c08-real-b" },
};
type FixtureSource = { side: "a" | "b"; domain: AtendeVendeiaReadDomain; source: SourceDefinition; binding: AtendeVendeiaReadBinding };
const fixtures: FixtureSource[] = [];
const sourceRepo = new PostgresSourceRepository(), productRepo = new PostgresProductRepository();
const originalEnv = { enabled: process.env.FMCC_ATENDEVENDEIA_READ_ENABLED, registry: process.env.FMCC_ATENDEVENDEIA_READ_BINDINGS_FILE };
let server: ChildProcess | undefined, origin = "";

function message(child: ChildProcess, type: string, id?: string, timeout = 30_000): Promise<Record<string, unknown>> {
  return new Promise((done, reject) => {
    const cleanup = () => { clearTimeout(timer); child.off("message", receive); child.off("exit", exited); child.off("error", failed); };
    const receive = (value: unknown) => {
      if (!value || typeof value !== "object") return;
      const row = value as Record<string, unknown>;
      if (row.type === type && (id === undefined || row.id === id)) { cleanup(); done(row); }
    };
    const exited = () => { cleanup(); reject(new Error("HTTPS fixture exited before IPC evidence")); };
    const failed = () => { cleanup(); reject(new Error("HTTPS fixture process failed")); };
    const timer = setTimeout(() => { cleanup(); reject(new Error("HTTPS fixture IPC deadline")); }, timeout);
    child.on("message", receive); child.once("exit", exited); child.once("error", failed);
  });
}
function fixture(side: "a" | "b", domain: AtendeVendeiaReadDomain): FixtureSource {
  const result = fixtures.find(value => value.side === side && value.domain === domain);
  if (!result) throw new Error("Missing synthetic fixture source");
  return result;
}
function connectorContext(side: "a" | "b") { return { tenantId: contexts[side].tenantId, correlationId: contexts[side].correlationId, timeoutMs: 15_000 }; }
function writeCommandRegistry(bindings = fixtures.map(f => f.binding)) {
  writeFileSync(commandRegistry, JSON.stringify({ schema_version: ATENDEVENDEIA_BINDINGS_SCHEMA, bindings }), { mode: 0o600 });
}
function runtime(fetcher?: typeof fetch) {
  // Only adversarial tests replace the fetch boundary; every replacement still
  // performs actual HTTPS I/O. Binding resolution and source verification are defaults.
  const options = fetcher ? { fetcher } : {};
  return new ConnectorRuntime(sourceRepo, new PostgresSyncRepository(), new PostgresCanonicalFactRepository(),
    [new AtendeVendeiaCommercialConnector(options), new AtendeVendeiaOperationalUsageConnector(options)], 15_000, 1, 0);
}
async function factsFor(side: "a" | "b") {
  return db.select().from(canonicalFacts).where(eq(canonicalFacts.tenantId, contexts[side].tenantId));
}
async function buffered(response: Response): Promise<Response> {
  return new Response(await response.arrayBuffer(), { status: response.status, headers: response.headers });
}

beforeAll(async () => {
  for (const side of ["a", "b"] as const) {
    const product = await new ProductRegistryService(productRepo).register(contexts[side], { slug: "atendevendeia", name: "Synthetic AtendeVendeIA " + side });
    for (const domain of ["commercial", "usage"] as const) {
      const type = domain === "commercial" ? ATENDEVENDEIA_COMMERCIAL_SOURCE_TYPE : ATENDEVENDEIA_USAGE_SOURCE_TYPE;
      const source = await new SourceRegistryService(sourceRepo, productRepo).register(contexts[side], {
        productId: product.id, name: "Synthetic " + side + " " + domain, sourceType: type, mappingVersion: type,
        authoritativeDomain: domain === "commercial" ? "commercial" : "operational-usage", syncMode: "pull",
        secretRef: domain === "commercial" ? ATENDEVENDEIA_COMMERCIAL_SECRET_REF : ATENDEVENDEIA_USAGE_SECRET_REF,
        freshnessSeconds: 300, config: { baseUrl: "https://127.0.0.1:1", ...(domain === "usage" ? { windowDays: 7, quotaEnabled: true } : {}) },
      });
      fixtures.push({ side, domain, source, binding: {
        keyId: "c08_" + side + "_" + domain, commandTenantId: contexts[side].tenantId, commandProductId: product.id,
        commandSourceId: source.id, kind: domain, origin: "https://127.0.0.1:1", secretFile: join(workdir, side + "-" + domain + ".key"),
        enabled: true, expiresAt: new Date(Date.now() + 600_000).toISOString(),
      } });
    }
  }
  writeFileSync(process.env.ATENDEVENDEIA_CROSS_RUNTIME_MANIFEST!, JSON.stringify({
    schema_version: "atendevendeia.command.cross-runtime.fixture.v1", local_tenants: localTenants,
    bindings: fixtures.map(f => ({ keyId: f.binding.keyId, commandTenantId: f.source.tenantId, commandProductId: f.source.productId,
      commandSourceId: f.source.id, localTenantIds: [f.side === "a" ? localTenants.alpha : localTenants.beta], secretFile: f.binding.secretFile,
      enabled: true, expiresAt: f.binding.expiresAt, kinds: f.domain === "usage" ? ["health", "usage", "quota"] : ["health", f.domain] })),
  }), { mode: 0o600, flag: "wx" });
  server = spawn(process.execPath, ["--import", "tsx", join(fixtureRoot, "tests/commandReadServer.fixture.ts")], {
    cwd: fixtureRoot, env: process.env, stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
  const ready = await message(server, "ready");
  if (typeof ready.origin !== "string" || !/^https:\/\/127\.0\.0\.1:\d+$/.test(ready.origin)) throw new Error("Invalid fixture TLS origin");
  origin = ready.origin;
  for (const f of fixtures) {
    await db.update(sourceDefinitions).set({ config: { ...f.source.config, baseUrl: origin } }).where(and(
      eq(sourceDefinitions.tenantId, f.source.tenantId), eq(sourceDefinitions.id, f.source.id),
    ));
    f.source = (await sourceRepo.findById(f.source.tenantId, f.source.id))!;
    f.binding = { ...f.binding, origin };
  }
  writeCommandRegistry();
  process.env.FMCC_ATENDEVENDEIA_READ_ENABLED = "true";
  process.env.FMCC_ATENDEVENDEIA_READ_BINDINGS_FILE = commandRegistry;
});

afterAll(async () => {
  if (server && server.exitCode === null && server.signalCode === null) {
    const exited = new Promise<void>(done => server!.once("exit", () => done()));
    if (server.connected) server.send({ type: "shutdown" }); else server.kill("SIGTERM");
    const timer = setTimeout(() => server!.kill("SIGKILL"), 5000);
    await exited; clearTimeout(timer);
  }
  for (const context of Object.values(contexts)) {
    await db.delete(canonicalFacts).where(eq(canonicalFacts.tenantId, context.tenantId));
    await db.delete(syncExecutions).where(eq(syncExecutions.tenantId, context.tenantId));
    await db.delete(sourceDefinitions).where(eq(sourceDefinitions.tenantId, context.tenantId));
    await db.delete(productDefinitions).where(eq(productDefinitions.tenantId, context.tenantId));
  }
  if (originalEnv.enabled === undefined) delete process.env.FMCC_ATENDEVENDEIA_READ_ENABLED;
  else process.env.FMCC_ATENDEVENDEIA_READ_ENABLED = originalEnv.enabled;
  if (originalEnv.registry === undefined) delete process.env.FMCC_ATENDEVENDEIA_READ_BINDINGS_FILE;
  else process.env.FMCC_ATENDEVENDEIA_READ_BINDINGS_FILE = originalEnv.registry;
  await pool.end();
});

describe("actual Command ↔ AtendeVendeIA authenticated read runtime", () => {
  it("keeps two real tenant/product pairs isolated through TLS, Firestore and atomic PostgreSQL ingestion", async () => {
    const snapshots: unknown[] = [], runtimeInstance = runtime();
    for (const f of fixtures) expect(await runtimeInstance.health(contexts[f.side], f.source.id)).toBe("healthy");
    for (const side of ["a", "b"] as const) {
      const commercial = await new AtendeVendeiaCommercialConnector().snapshot(connectorContext(side), fixture(side, "commercial").source);
      const usage = await new AtendeVendeiaOperationalUsageConnector().snapshot(connectorContext(side), fixture(side, "usage").source);
      snapshots.push(commercial, usage);
      expect(commercial.customers).toEqual([{ external_id: side === "a" ? localTenants.alpha : localTenants.beta, kind: "LOCAL_TENANT" }]);
      expect(commercial.summary.active_subscription_count).toBe(side === "a" ? 1 : 0);
      expect(commercial.entitlements[0].active).toBe(side === "a");
      expect(commercial.billing_transactions).toEqual([]);
      expect(usage.totals).toMatchObject(side === "a" ? {
        event_count: 4, input_tokens_known: 120, output_tokens_known: 40,
        input_tokens_missing_events: 2, output_tokens_missing_events: 2,
        estimated_cost_micro_usd: 123, estimated_cost_events: 1, unknown_cost_events: 2, no_paid_model_events: 1,
      } : { event_count: 1, input_tokens_known: 777, output_tokens_known: 7, estimated_cost_events: 0, unknown_cost_events: 1 });
      expect(usage.coverage.billing).toBe("NOT_A_BILLING_MEASUREMENT");
      expect(usage.quota_enforcement).toBe("NOT_INTEGRATED");
      expect(JSON.stringify(commercial)).not.toContain(side === "a" ? localTenants.beta : localTenants.alpha);
      for (const domain of ["commercial", "usage"] as const) {
        const result = await runtimeInstance.syncPull(contexts[side], { sourceId: fixture(side, domain).source.id, idempotencyKey: "c08-" + domain });
        expect(result).toMatchObject({ status: "completed", inserted: 1, ingested: 1 });
      }
      const rows = await factsFor(side);
      expect(rows).toHaveLength(2);
      expect(rows.every(row => row.productId === fixture(side, "commercial").source.productId)).toBe(true);
      const duplicate = await runtimeInstance.syncPull(contexts[side], { sourceId: fixture(side, "commercial").source.id, idempotencyKey: "c08-commercial-repeat" });
      expect(duplicate).toMatchObject({ status: "completed", inserted: 0, ingested: 1 });
      expect(await factsFor(side)).toHaveLength(2);
    }
    const payload = JSON.stringify(snapshots);
    for (const forbidden of [localTenants.forbidden, "C08_PRIVATE_", "C08_FORBIDDEN_", "example.invalid", "456789", "888888", "999999"]) expect(payload).not.toContain(forbidden);
  });

  it("reads only the signed C05 local quota scope without changing C08 facts",async()=>{
    const connector=new AtendeVendeiaOperationalUsageConnector();
    const alpha=await connector.quotaSnapshot(connectorContext("a"),fixture("a","usage").source);
    const beta=await connector.quotaSnapshot(connectorContext("b"),fixture("b","usage").source);
    expect(alpha.tenants).toHaveLength(1);
    expect(alpha.tenants[0]).toMatchObject({tenantId:localTenants.alpha,active:true,metrics:[{metric:"aiActions",used:7000,limit:10000,remaining:3000,thresholds:[70],blocked:false},{metric:"followUps"},{metric:"recoveryActions"}]});
    expect(beta.tenants).toHaveLength(1);expect(beta.tenants[0]).toMatchObject({tenantId:localTenants.beta,active:false,metrics:[{metric:"aiActions",limit:null,blocked:true},{metric:"followUps"},{metric:"recoveryActions"}]});
    expect(JSON.stringify(alpha)).not.toContain(localTenants.beta);expect(JSON.stringify(alpha)).not.toContain(localTenants.forbidden);
    await expect(connector.quotaSnapshot(connectorContext("b"),fixture("a","usage").source)).rejects.toThrow("scope_invalid");
  });
  it("denies durable nonce replay, another scope/domain, request tampering and an unauthenticated response", async () => {
    let capture: { url: string; init: RequestInit } | undefined;
    const captureFetch: typeof fetch = async (input, init) => {
      // Transport aborts its own controller after completion. Replays must
      // reach the server with identical signed bytes, not reuse that signal.
      capture = { url: String(input), init: { ...init, headers: new Headers(init?.headers), signal: undefined } };
      return fetch(input, init);
    };
    const f = fixture("a", "commercial");
    await new AtendeVendeiaCommercialConnector({ fetcher: captureFetch }).snapshot(connectorContext("a"), f.source);
    expect(capture).toBeDefined();
    const request = capture!;
    expect((await fetch(request.url, request.init)).status).toBe(409);
    const foreign = new Headers(request.init.headers); foreign.set("x-fm-command-tenant", contexts.b.tenantId);
    expect((await fetch(request.url, { ...request.init, headers: foreign })).status).toBe(401);
    expect((await fetch(request.url, { ...request.init, body: JSON.stringify({ schema_version: ATENDEVENDEIA_READ_SCHEMA, kind: "usage" }) })).status).toBe(401);
    // A correctly signed read cannot elevate a commercial credential into usage.
    const nonce = randomBytes(16).toString("hex"), timestamp = String(Math.floor(Date.now() / 1000));
    const body = JSON.stringify({ schema_version: ATENDEVENDEIA_READ_SCHEMA, kind: "usage" });
    const headers = new Headers(request.init.headers); headers.set("x-fm-command-nonce", nonce); headers.set("x-fm-command-timestamp", timestamp);
    const secret = readFileSync(f.binding.secretFile, "utf8").trim();
    headers.set("x-fm-command-signature", createHmac("sha256", secret).update([
      ATENDEVENDEIA_REQUEST_SIGNATURE_DOMAIN, "POST", ATENDEVENDEIA_READ_PATH, f.source.tenantId,
      f.source.productId!, f.source.id, f.binding.keyId, timestamp, nonce, createHash("sha256").update(body).digest("hex"),
    ].join("\n")).digest("hex"));
    expect((await fetch(request.url, { method: "POST", headers, body })).status).toBe(403);
    const tamperFetch: typeof fetch = async (input, init) => {
      const response = await fetch(input, init), bytes = Buffer.from(await response.arrayBuffer());
      bytes[bytes.length - 2] ^= 1;
      return new Response(bytes, { status: response.status, headers: response.headers });
    };
    await expect(new AtendeVendeiaCommercialConnector({ fetcher: tamperFetch }).snapshot(connectorContext("a"), f.source))
      .rejects.toThrow("response_signature_invalid");
  });

  it("refuses data and writes when the persisted product is revoked after the actual network read", async () => {
    const f = fixture("a", "commercial"), before = (await factsFor("a")).length;
    const revokingFetch: typeof fetch = async (input, init) => {
      const response = await buffered(await fetch(input, init));
      await db.update(productDefinitions).set({ status: "inactive" }).where(and(
        eq(productDefinitions.tenantId, contexts.a.tenantId), eq(productDefinitions.id, f.source.productId!),
      ));
      return response;
    };
    try {
      await expect(runtime(revokingFetch).syncPull(contexts.a, { sourceId: f.source.id, idempotencyKey: "c08-revoked-after-io" }))
        .rejects.toThrow("source_binding_denied");
      expect(await factsFor("a")).toHaveLength(before);
      const [execution] = await db.select().from(syncExecutions).where(and(eq(syncExecutions.tenantId, contexts.a.tenantId),
        eq(syncExecutions.idempotencyKey, f.source.id + ":c08-revoked-after-io")));
      expect(execution.status).toBe("failed"); expect(execution.cursorAfter).toBeNull();
    } finally {
      await db.update(productDefinitions).set({ status: "active" }).where(and(eq(productDefinitions.tenantId, contexts.a.tenantId), eq(productDefinitions.id, f.source.productId!)));
    }
  });

  it("rejects expired bindings on both sides and a credential rotated while the response is in flight", async () => {
    const f = fixture("a", "commercial"), commandBefore = readFileSync(commandRegistry), consumerBefore = readFileSync(consumerRegistry);
    try {
      writeCommandRegistry(fixtures.map(item => item === f ? { ...item.binding, expiresAt: new Date(Date.now() - 1000).toISOString() } : item.binding));
      await expect(new AtendeVendeiaCommercialConnector().snapshot(connectorContext("a"), f.source)).rejects.toThrow("binding_denied");
      writeFileSync(commandRegistry, commandBefore);
      const registry = JSON.parse(consumerBefore.toString("utf8")) as { bindings: Array<{ commandSourceId: string; expiresAt: string }> };
      registry.bindings.find(binding => binding.commandSourceId === f.source.id)!.expiresAt = new Date(Date.now() - 1000).toISOString();
      writeFileSync(consumerRegistry, JSON.stringify(registry));
      await expect(new AtendeVendeiaCommercialConnector().snapshot(connectorContext("a"), f.source)).rejects.toThrow("response_denied");
    } finally { writeFileSync(commandRegistry, commandBefore); writeFileSync(consumerRegistry, consumerBefore); }
    const keyBefore = readFileSync(f.binding.secretFile);
    const rotatingFetch: typeof fetch = async (input, init) => {
      const response = await buffered(await fetch(input, init));
      writeFileSync(f.binding.secretFile, randomBytes(32).toString("hex") + "\n");
      return response;
    };
    try {
      await expect(new AtendeVendeiaCommercialConnector({ fetcher: rotatingFetch }).snapshot(connectorContext("a"), f.source)).rejects.toThrow("binding_changed");
    } finally { writeFileSync(f.binding.secretFile, keyBefore); }
    expect(await new AtendeVendeiaCommercialConnector().health(connectorContext("a"), f.source)).toBe("healthy");
  });

  it("proves all seeded business and metering documents were left unchanged", async () => {
    expect(server?.connected).toBe(true);
    const id = randomUUID(), result = message(server!, "read_only_result", id);
    server!.send({ type: "verify_read_only", id });
    expect((await result).unchanged).toBe(true);
  });
});
