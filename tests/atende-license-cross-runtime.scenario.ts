import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { lstatSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pool } from "@/infrastructure/db/client";
import { AtendeLicenseSourceService, type AtendeLicenseConfigurationPort } from "@/application/billing/atende-license-source-service";
import { AtendeLicenseDispatcher } from "@/application/billing/atende-license-dispatcher";
import { PostgresAtendeLicenseSourceRepository } from "@/infrastructure/billing/postgres-atende-license-source-repository";
import { AsaasAtendePaymentReadOnlyClient } from "@/infrastructure/billing/asaas-atende-payment-readonly-client";
import { nativeAtendeCatalog, ATENDE_LICENSE_CATALOG_SHA256, ATENDE_LICENSE_CATALOG_VERSION } from "@/domain/billing/atende-license-catalog";
import { canonicalLicenseJson, parseAtendeLicenseApply, type AtendeLicenseApplyCommand } from "@/domain/billing/atende-license-contract";
import { ATENDE_LICENSE_BINDINGS_SCHEMA, ATENDE_LICENSE_WRITE_SECRET_REF, AtendeLicenseTransport, FileLicenseBindingResolver, type AtendeLicenseNetworkPort } from "@/infrastructure/integration/atende-license-transport";
import { LocalTlsLicenseTestNetwork } from "./helpers/atende-license-local-tls";
import { seedAtendeLicenseSource, registerAtendeLicenseSourceFixture, clearAtendeLicenseSourceFixture, type AtendeLicenseSourceFixture } from "./fixtures/atende-license-source.fixture";

const work = process.env.ATENDE_LICENSE_CROSS_WORKDIR, consumerRoot = process.env.ATENDEVENDEIA_FIXTURE_ROOT;
if (!work || !consumerRoot || resolve(work) !== work || realpathSync(work) !== work || (lstatSync(work).mode & 0o777) !== 0o700 ||
  process.env.NODE_ENV !== "test" || process.env.T10_FIRESTORE_EMULATOR !== "true" ||
  process.env.FIRESTORE_EMULATOR_HOST !== "127.0.0.1:8089" || process.env.FIREBASE_PROJECT_ID !== "demo-atendevende-t10" ||
  process.env.GOOGLE_APPLICATION_CREDENTIALS || process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0" ||
  process.env.NODE_EXTRA_CA_CERTS !== join(work, "ca.pem")) throw new Error("Use the isolated native license cross-runtime harness.");
const root: string = work, counterpart: string = consumerRoot;
const registry = join(root, "license-command-bindings.json"), repository = new PostgresAtendeLicenseSourceRepository(pool);
let server: ChildProcess | undefined, origin = "", network: AtendeLicenseNetworkPort;
const resolver = new FileLicenseBindingResolver();
const prior = { corporate: process.env.FM_COMMAND_PLATFORM_ORGANIZATION_ID, enabled: process.env.FMCC_ATENDE_LICENSE_DISPATCH_ENABLED, registry: process.env.FMCC_ATENDE_LICENSE_BINDINGS_FILE };
type Registered = Awaited<ReturnType<typeof registerAtendeLicenseSourceFixture>>;
type Case = { fixture: AtendeLicenseSourceFixture; keyId: string; secretFile: string; registered?: Registered; command?: AtendeLicenseApplyCommand; rawBody?: Buffer; outboxId?: string; service?: AtendeLicenseSourceService };
const cases: Case[] = [];

function receive(child: ChildProcess, type: string, id?: string): Promise<Record<string, unknown>> {
  return new Promise((done, reject) => {
    const cleanup = () => { clearTimeout(timer); child.off("message", listener); child.off("exit", exited); child.off("error", failed); };
    const listener = (data: unknown) => { if (data && typeof data === "object") {
      const message = data as Record<string, unknown>;
      if (message.type === type && (id === undefined || message.id === id)) { cleanup(); done(message); }
    } };
    const exited = () => { cleanup(); reject(new Error("Native HTTPS fixture exited")); };
    const failed = () => { cleanup(); reject(new Error("Native HTTPS fixture failed")); };
    const timer = setTimeout(() => { cleanup(); reject(new Error("Native HTTPS IPC deadline")); }, 30_000);
    child.on("message", listener); child.once("exit", exited); child.once("error", failed);
  });
}
async function ipc(type: string, data: Record<string, unknown>) {
  if (!server?.connected) throw new Error("Fixture not connected");
  const id = randomUUID(), result = receive(server, type + "_result", id);
  server.send({ type, id, ...data });
  const answer = await result; expect(answer.ok).toBe(true); return answer;
}
function select(i: number) {
  const c = cases[i]; process.env.FM_COMMAND_PLATFORM_ORGANIZATION_ID = c.fixture.tenantId;
  if (!c.registered) throw new Error("Incomplete native fixture");
  return { ...c, registered: c.registered };
}
function transport(port: AtendeLicenseNetworkPort = network) { return new AtendeLicenseTransport({ bindings: resolver, network: port }); }
function target(c: Case) {
  const f = c.fixture;
  return resolver.resolve({ tenantId: f.tenantId, productId: f.productId, sourceId: f.sourceId, subscriptionId: f.subscriptionId }).binding;
}
async function queue(c: Case) {
  return (await pool.query("SELECT state,command_id,body_sha256,raw_body,attempts,receipt FROM fmcc_atende_license_outbox WHERE tenant_id=$1 AND id=$2", [c.fixture.tenantId, c.outboxId])).rows[0];
}

beforeAll(async () => {
  for (let i = 0; i < 5; i++) {
    const fixture = await seedAtendeLicenseSource(pool), keyId = "native-license-" + i, secretFile = join(root, keyId + ".key");
    writeFileSync(secretFile, randomBytes(32).toString("hex"), { mode: 0o600, flag: "wx" });
    cases.push({ fixture, keyId, secretFile });
  }
  const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
  const keys = cases.map(c => ({ keyId: c.keyId, commandTenantId: c.fixture.tenantId, commandProductId: c.fixture.productId,
    commandSourceId: c.fixture.sourceId, secretFile: c.secretFile, enabled: true, expiresAt }));
  writeFileSync(process.env.ATENDE_LICENSE_CROSS_MANIFEST!, JSON.stringify({ schema_version: "atendevendeia.command.license.cross-fixture.v1", keys,
    tenants: ["c04-unbound-" + randomUUID()], writeBindings: [] }), { mode: 0o600, flag: "wx" });
  server = spawn(process.execPath, ["--import", "tsx", join(counterpart, "tests/commandLicenseServer.fixture.ts")], {
    cwd: counterpart, env: process.env, stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
  const ready = await receive(server, "ready");
  if (typeof ready.origin !== "string" || !/^https:\/\/127\.0\.0\.1:\d+$/.test(ready.origin)) throw new Error("Invalid native TLS fixture origin");
  origin = ready.origin;
  network = new LocalTlsLicenseTestNetwork(origin, readFileSync(join(root, "ca.pem")));
  writeFileSync(registry, JSON.stringify({ schema_version: ATENDE_LICENSE_BINDINGS_SCHEMA, bindings: cases.map(c => ({
    tenantId: c.fixture.tenantId, productId: c.fixture.productId, sourceId: c.fixture.sourceId, subscriptionId: c.fixture.subscriptionId,
    origin, keyId: c.keyId, secretRef: ATENDE_LICENSE_WRITE_SECRET_REF, secretFile: c.secretFile, environment: "production", enabled: true, expiresAt,
  })) }), { mode: 0o600, flag: "wx" });
  process.env.FMCC_ATENDE_LICENSE_DISPATCH_ENABLED = "true"; process.env.FMCC_ATENDE_LICENSE_BINDINGS_FILE = registry;
  const configuration: AtendeLicenseConfigurationPort = {
    async resolveWriteTarget(scope) { const b = resolver.resolve(scope).binding; return { origin: b.origin, keyId: b.keyId, secretRef: b.secretRef, configurationVersion: b.configurationVersion }; },
    async verifyPublishedCatalog(input) { return nativeAtendeCatalog(input.planCode, input.catalogVersion, input.catalogSha256); },
  };
  for (let i = 0; i < cases.length; i++) {
    const c = cases[i], f = c.fixture; process.env.FM_COMMAND_PLATFORM_ORGANIZATION_ID = f.tenantId;
    const readback = new AsaasAtendePaymentReadOnlyClient(async scope => {
      expect(scope).toMatchObject({ tenantId: f.tenantId, gatewayAccountId: f.gatewayId, provider: "asaas", environment: "production" });
      return "synthetic-provider-authorization-no-real-payment";
    }, async (input, init) => {
      expect(String(input)).toBe("https://api.asaas.com/v3/payments/" + f.externalPaymentRef);
      expect(init?.method).toBe("GET"); expect(init?.redirect).toBe("error");
      return new Response(JSON.stringify({ id: f.externalPaymentRef, customer: f.providerCustomerRef, externalReference: f.invoiceId,
        value: 10, currency: "BRL", billingType: "PIX", deleted: false, status: i === 3 ? "CONFIRMED" : "RECEIVED", refunds: [], chargeback: null }));
    });
    c.service = new AtendeLicenseSourceService(repository, { configuration, readback, readbackEnabled: () => true });
    c.registered = await registerAtendeLicenseSourceFixture(c.service, f);
    const r = c.registered;
    await ipc("seed", { tenant: f.localTenantId, binding: { scope: {
      command_tenant_id: f.tenantId, command_product_id: f.productId, command_source_id: f.sourceId,
      customer_id: f.customerId, customer_binding_id: f.customerBindingId, subscription_id: f.subscriptionId,
      local_tenant_id: f.localTenantId, write_binding_id: r.writeBindingId, binding_generation: 1,
    }, enabled: true, keyIds: [c.keyId], expiresAt } });
    const observed = await c.service.observePayment(r.context, r.proof, { ...r.selector, observationId: randomUUID() });
    expect(observed.outcome).toBe(i === 3 ? "needs_attention" : "settled_verified");
    if (i !== 3) {
      const prepared = await c.service.prepareFirstGrant(r.context, r.proof, r.selector); c.outboxId = prepared.outboxId;
      const row = await queue(c); c.rawBody = Buffer.from(row.raw_body); c.command = parseAtendeLicenseApply(c.rawBody);
    }
  }
}, 60_000);

afterAll(async () => {
  if (server && server.exitCode === null && server.signalCode === null) {
    const exited = new Promise<void>(done => server!.once("exit", () => done()));
    if (server.connected) server.send({ type: "shutdown" }); else server.kill("SIGTERM");
    const timer = setTimeout(() => server!.kill("SIGKILL"), 5000); await exited; clearTimeout(timer);
  }
  for (const c of cases) await clearAtendeLicenseSourceFixture(pool, c.fixture.tenantId);
  const restored = { FM_COMMAND_PLATFORM_ORGANIZATION_ID: prior.corporate, FMCC_ATENDE_LICENSE_DISPATCH_ENABLED: prior.enabled, FMCC_ATENDE_LICENSE_BINDINGS_FILE: prior.registry };
  for (const [key, value] of Object.entries(restored)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  await pool.end();
});

describe("native paid license PostgreSQL → signed HTTPS → Firestore", () => {
  it("delivers exactly once under two workers and pins the immutable T12 rights", async () => {
    const c = select(0), dispatcher = new AtendeLicenseDispatcher(repository, transport()), input = { productId: c.fixture.productId, outboxId: c.outboxId! };
    const results = await Promise.all([dispatcher.processOne(c.registered.context, c.registered.proof, input), dispatcher.processOne(c.registered.context, c.registered.proof, input)]);
    expect(results.filter(r => r.state === "applied")).toHaveLength(1); expect(results.filter(r => r.state === "idle")).toHaveLength(1);
    const stored = await ipc("snapshot", { tenantId: c.fixture.localTenantId });
    expect(stored.inboxCount).toBe(1); expect(stored.subscription).toMatchObject({ tenantId: c.fixture.localTenantId, planCode: "BASIC", status: "ACTIVE",
      commandCatalog: { version: ATENDE_LICENSE_CATALOG_VERSION, sha256: ATENDE_LICENSE_CATALOG_SHA256 } });
    expect(await queue(c)).toMatchObject({ state: "applied", command_id: c.command!.command_id, attempts: 1 });
  });
  it("recovers an ACK lost after remote commit after a dispatcher restart, without another apply", async () => {
    const c = select(1), input = { productId: c.fixture.productId, outboxId: c.outboxId! }; let sends = 0;
    const losingNetwork: AtendeLicenseNetworkPort = { async request(request) { sends++; await network.request(request); throw new Error("Synthetic ACK lost after committed response"); } };
    const first = await new AtendeLicenseDispatcher(repository, transport(losingNetwork)).processOne(c.registered.context, c.registered.proof, input);
    expect(first.state).toBe("uncertain"); expect((await ipc("snapshot", { tenantId: c.fixture.localTenantId })).inboxCount).toBe(1);
    const restarted = new AtendeLicenseDispatcher(new PostgresAtendeLicenseSourceRepository(pool), transport());
    expect((await restarted.reconcile(c.registered.context, c.registered.proof, input)).state).toBe("applied");
    expect(sends).toBe(1); expect((await ipc("snapshot", { tenantId: c.fixture.localTenantId })).inboxCount).toBe(1);
    expect(await queue(c)).toMatchObject({ state: "applied", command_id: c.command!.command_id, raw_body: c.rawBody!.toString(), attempts: 1 });
  });
  it("refuses a first grant after the consumer write binding is revoked", async () => {
    const c = select(2); await ipc("revokeBinding", { tenantId: c.fixture.localTenantId, expectedGeneration: 1 });
    const result = await new AtendeLicenseDispatcher(repository, transport()).processOne(c.registered.context, c.registered.proof, { productId: c.fixture.productId, outboxId: c.outboxId! });
    expect(result.state).toBe("uncertain");
    const stored = await ipc("snapshot", { tenantId: c.fixture.localTenantId });
    expect(stored.subscription).toBeNull(); expect(stored.state).toBeNull(); expect(stored.inboxCount).toBe(0);
  });
  it("never promotes generic paid/received plus provider CONFIRMED into a license", async () => {
    const c = select(3);
    await expect(c.service!.prepareFirstGrant(c.registered.context, c.registered.proof, c.registered.selector)).rejects.toThrow();
    expect((await pool.query("SELECT count(*)::int AS n FROM fmcc_atende_license_outbox WHERE tenant_id=$1", [c.fixture.tenantId])).rows[0].n).toBe(0);
    expect((await ipc("snapshot", { tenantId: c.fixture.localTenantId })).subscription).toBeNull();
  });
  it("rejects a signed source attempting to address another bound tenant", async () => {
    const c = select(0), other = cases[1];
    const before = await ipc("snapshot", { tenantId: other.fixture.localTenantId });
    const changed = { ...c.command!, command_id: randomUUID(), license_id: randomUUID(), scope: { ...c.command!.scope, local_tenant_id: other.fixture.localTenantId } };
    await expect(transport().apply(target(c), Buffer.from(canonicalLicenseJson(changed)))).rejects.toThrow();
    const after = await ipc("snapshot", { tenantId: other.fixture.localTenantId });
    expect(after.subscription).toEqual(before.subscription); expect(after.inboxCount).toBe(before.inboxCount);
  });
  it("retries only the same immutable command after an authenticated missing receipt and fresh source revalidation", async () => {
    const c = select(4), input = { productId: c.fixture.productId, outboxId: c.outboxId! };
    const disconnected: AtendeLicenseNetworkPort = { async request() { throw new Error("Synthetic connection failed before send"); } };
    expect((await new AtendeLicenseDispatcher(repository, transport(disconnected)).processOne(c.registered.context, c.registered.proof, input)).state).toBe("uncertain");
    expect((await ipc("snapshot", { tenantId: c.fixture.localTenantId })).inboxCount).toBe(0);
    const dispatcher = new AtendeLicenseDispatcher(repository, transport());
    expect((await dispatcher.reconcile(c.registered.context, c.registered.proof, input)).state).toBe("uncertain");
    const before = await queue(c);
    const requeued = await c.service!.retrySameCommand(c.registered.context, c.registered.proof, input);
    expect(requeued).toMatchObject({ state: "pending", requeued: true, commandId: before.command_id, bodySha256: before.body_sha256 });
    expect((await dispatcher.processOne(c.registered.context, c.registered.proof, input)).state).toBe("applied");
    expect(await queue(c)).toMatchObject({ command_id: before.command_id, body_sha256: before.body_sha256, raw_body: before.raw_body, attempts: 2 });
    expect((await ipc("snapshot", { tenantId: c.fixture.localTenantId })).inboxCount).toBe(1);
  });
  it("rejects a response tampered after actual HTTPS and keeps historical application singular", async () => {
    const c = select(0);
    const corrupt: AtendeLicenseNetworkPort = { async request(request) { const answer = await network.request(request); const body = Buffer.from(answer.body); body[body.length - 2] ^= 1; return { ...answer, body }; } };
    await expect(transport(corrupt).apply(target(c), c.rawBody!)).rejects.toThrow();
    expect((await ipc("snapshot", { tenantId: c.fixture.localTenantId })).inboxCount).toBe(1);
    expect((await queue(c)).command_id).toBe(c.command!.command_id);
  });
});
