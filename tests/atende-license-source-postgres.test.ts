import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import pg from "pg";
import { AtendeLicenseSourceService, type AtendePaymentReadbackPort } from "@/application/billing/atende-license-source-service";
import { AsaasAtendePaymentReadOnlyClient } from "@/infrastructure/billing/asaas-atende-payment-readonly-client";
import { AtendeLicenseDispatcher } from "@/application/billing/atende-license-dispatcher";
import type { AtendeLicenseDispatch, PostgresAtendeLicenseSourceRepository } from "@/infrastructure/billing/postgres-atende-license-source-repository";
import { ATENDE_LICENSE_ACK_SCHEMA, ATENDE_LICENSE_RESULT_SCHEMA, canonicalLicenseJson, type AtendeLicenseResult } from "@/domain/billing/atende-license-contract";
import { atendeFixtureConfiguration, clearAtendeLicenseSourceFixture, registerAtendeLicenseSourceFixture, seedAtendeLicenseSource } from "./fixtures/atende-license-source.fixture";

const url = process.env.FMCC_BILLING_INTEGRATION_DATABASE_URL ||
  (process.env.FMCC_ATENDE_SOURCE_PG_TEST === "YES" ? process.env.DATABASE_URL : "");
const tenants = new Set<string>(); let pool: pg.Pool, repository: PostgresAtendeLicenseSourceRepository;
let clock = new Date("2026-12-01T12:00:00.000Z");

async function fixture(options: { gatewayEnvironment?: "production" | "sandbox"; readback?: AtendePaymentReadbackPort } = {}) {
  const f = await seedAtendeLicenseSource(pool, { at: clock, gatewayEnvironment: options.gatewayEnvironment }); tenants.add(f.tenantId);
  vi.stubEnv("FM_COMMAND_PLATFORM_ORGANIZATION_ID", f.tenantId);
  const http = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ id: f.externalPaymentRef, customer: f.providerCustomerRef,
    externalReference: f.invoiceId, value: 10, currency: "BRL", deleted: false, billingType: "PIX", status: "RECEIVED", refunds: [] }), { status: 200 }));
  const configuration = atendeFixtureConfiguration();
  const service = new AtendeLicenseSourceService(repository, { configuration,
    readback: options.readback ?? new AsaasAtendePaymentReadOnlyClient(async () => "synthetic-only-provider-token", http),
    clock: () => clock, readbackEnabled: () => true });
  const registered = await registerAtendeLicenseSourceFixture(service, f);
  return { ...f, ...registered, service, configuration, http };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
async function observe(f: Fixture) { return f.service.observePayment(f.context, { ...f.proof, verifiedAt: clock }, { ...f.selector, observationId: randomUUID() }); }
async function prepare(f: Fixture) { return f.service.prepareFirstGrant(f.context, { ...f.proof, verifiedAt: clock }, f.selector); }
async function dispatch(f: Fixture) {
  await observe(f); const prepared = await prepare(f);
  const [claim] = await repository.claimPending(f.tenantId, 1, clock, 60_000, { productId: f.productId, outboxId: prepared.outboxId });
  expect(claim).toBeDefined(); const send = await repository.loadForDispatch(f.tenantId, claim, clock); expect(send).not.toBeNull();
  return { prepared, claim, send: send! };
}
function acknowledged(send: AtendeLicenseDispatch, appliedAt = clock): AtendeLicenseResult {
  const receipt: AtendeLicenseResult["receipt"] = { schema_version: ATENDE_LICENSE_ACK_SCHEMA, scope: send.command.scope, command_id: send.commandId,
    body_sha256: send.bodySha256, license_id: send.licenseId, revision: 1 as const, applied_at: appliedAt.toISOString(), projection_sha256: "d".repeat(64) };
  return { schema_version: ATENDE_LICENSE_RESULT_SCHEMA, result: send.receiptScope.binding_generation === send.command.scope.binding_generation ? "APPLIED" : "ALREADY_APPLIED",
    scope: send.receiptScope, command_id: send.commandId, body_sha256: send.bodySha256, receipt,
    current: { revision: 1, projection_sha256: receipt.projection_sha256 } };
}

describe.skipIf(!url)("native Atende first paid grant — disposable PostgreSQL", () => {
  beforeAll(async () => {
    const parsed = new URL(url!);
    if (!["localhost", "127.0.0.1"].includes(parsed.hostname) || !["/fmcc", "/fmcc_billing_ci", "/fmcc_c04_test"].includes(parsed.pathname) || process.env.NODE_ENV !== "test") {
      throw new Error("isolated_postgres_required");
    }
    vi.stubEnv("DATABASE_URL", url!);
    if (!process.env.BETTER_AUTH_SECRET) vi.stubEnv("BETTER_AUTH_SECRET", "synthetic-c04-source-auth-not-a-real-secret");
    pool = new pg.Pool({ connectionString: url, max: 10, allowExitOnIdle: true });
    const { PostgresAtendeLicenseSourceRepository: Repository } = await import("@/infrastructure/billing/postgres-atende-license-source-repository");
    repository = new Repository(pool);
    // The CI migration step must have applied the actual additive migration.
    await pool.query("SELECT binding_id,generation FROM fmcc_atende_license_write_binding LIMIT 0");
  });
  afterEach(async () => {
    for (const tenant of tenants) await clearAtendeLicenseSourceFixture(pool, tenant);
    tenants.clear(); clock = new Date("2026-12-01T12:00:00.000Z");
  });
  afterAll(async () => { vi.unstubAllEnvs(); await pool?.end(); });

  it("persists explicit offer/catalog/period and only one first grant under concurrent preparation", async () => {
    const f = await fixture(); await expect(prepare(f)).rejects.toThrow("atende_license_source_denied");
    const evidence = await observe(f); expect(evidence.outcome).toBe("settled_verified"); expect(f.http).toHaveBeenCalledOnce();
    const results = await Promise.all([prepare(f), prepare(f)]);
    expect(results.map(row => row.created).sort()).toEqual([false, true]); expect(results[0].commandId).toBe(results[1].commandId);
    expect(results[0].licenseId).toBe(results[1].licenseId);
    const rows = (await pool.query("SELECT * FROM fmcc_atende_license_outbox WHERE tenant_id=$1", [f.tenantId])).rows;
    expect(rows).toHaveLength(1); const command = JSON.parse(rows[0].raw_body);
    expect(rows[0].raw_body).toBe(canonicalLicenseJson(command));
    expect(command).toMatchObject({ product_code: "ATENDEVENDEIA", revision: 1, expected_revision: 0, expected_projection_sha256: null, adoption_reference: null,
      scope: { command_tenant_id: f.tenantId, command_product_id: f.productId, command_source_id: f.sourceId, customer_id: f.customerId,
        customer_binding_id: f.customerBindingId, subscription_id: f.subscriptionId, local_tenant_id: f.localTenantId, write_binding_id: f.writeBindingId, binding_generation: 1 },
      period_start: f.periodStart, period_end: f.periodEnd, settlement_reference: { evidence_id: evidence.evidenceId, invoice_id: f.invoiceId } });
    expect(rows[0].raw_body).not.toMatch(/cus_|pay_|secret|origin/);
    const mapping = (await pool.query("SELECT canonical_catalog,amount_minor,billing_interval FROM fmcc_atende_license_plan_mapping WHERE id=$1", [f.mappingId])).rows[0];
    expect(mapping.canonical_catalog).toContain('"PREMIUM"'); expect(mapping.amount_minor).toBe("1000"); expect(mapping.billing_interval).toBe("monthly");
    expect((await pool.query("SELECT count(*) FROM fmcc_billing_audit_event WHERE tenant_id=$1 AND action='atende.license.first_grant.prepared'", [f.tenantId])).rows[0].count).toBe("1");
  });

  it("does not reuse sandbox settlement or generic CONFIRMED normalization as production authority", async () => {
    const sandbox = await fixture({ gatewayEnvironment: "sandbox" });
    expect((await observe(sandbox)).outcome).toBe("settled_verified"); await expect(prepare(sandbox)).rejects.toThrow("atende_license_source_denied");
    const f = await fixture(); f.http.mockImplementation(async () => new Response(JSON.stringify({ id: f.externalPaymentRef, customer: f.providerCustomerRef,
      externalReference: f.invoiceId, value: 10, deleted: false, billingType: "PIX", status: "CONFIRMED" }), { status: 200 }));
    expect((await observe(f)).outcome).toBe("needs_attention"); await expect(prepare(f)).rejects.toThrow("atende_license_source_denied");
    expect((await pool.query("SELECT count(*) FROM fmcc_atende_license_outbox")).rows[0].count).toBe("0");
  });

  it("persists the requesting human and correlation before delivery or receipt without claiming an outcome", async () => {
    const f = await fixture(); await observe(f); const prepared = await prepare(f);
    const input = { productId: f.productId, outboxId: prepared.outboxId };
    const operator = { ...f.context, userId: "synthetic-second-operator", correlationId: "synthetic-manual-request" };
    for (const operation of ["dispatch", "receipt"] as const) await repository.recordOperatorRequest(operator, input, operation, clock);
    const { rows } = await pool.query(`SELECT actor_id,action,subject_id,correlation_id FROM fmcc_billing_audit_event
      WHERE tenant_id=$1 AND action IN ('atende.license.delivery.requested','atende.license.receipt.requested') ORDER BY action`, [f.tenantId]);
    expect(rows).toEqual(["atende.license.delivery.requested", "atende.license.receipt.requested"].map(action => ({
      actor_id: operator.userId, action, subject_id: prepared.commandId, correlation_id: operator.correlationId,
    })));
    expect((await pool.query("SELECT state,attempts FROM fmcc_atende_license_outbox WHERE id=$1", [prepared.outboxId])).rows)
      .toEqual([{ state: "pending", attempts: 0 }]);
    await expect(repository.recordOperatorRequest(operator, { ...input, productId: randomUUID() }, "dispatch", clock)).rejects.toThrow("denied");
  });

  it("does not claim or send when the durable operator audit fails", async () => {
    const f = await fixture(); await observe(f); const prepared = await prepare(f);
    await pool.query(`CREATE FUNCTION synthetic_atende_operator_audit_failure() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.correlation_id='synthetic-deny-audit' THEN RAISE EXCEPTION 'synthetic operator audit failure'; END IF; RETURN NEW; END $$`);
    await pool.query("CREATE TRIGGER synthetic_atende_operator_audit_failure BEFORE INSERT ON fmcc_billing_audit_event FOR EACH ROW EXECUTE FUNCTION synthetic_atende_operator_audit_failure()");
    const transport = { apply: vi.fn(async () => { throw new Error("unexpected external call"); }), receipt: vi.fn(async () => { throw new Error("unexpected external call"); }) };
    const dispatcher = new AtendeLicenseDispatcher(repository, transport, { clock: () => clock, enabled: () => true });
    const operator = { ...f.context, correlationId: "synthetic-deny-audit" };
    try {
      const input = { productId: f.productId, outboxId: prepared.outboxId };
      await expect(dispatcher.processOne(operator, f.proof, input)).rejects.toThrow("synthetic operator audit failure");
      await expect(dispatcher.reconcile(operator, f.proof, input)).rejects.toThrow("synthetic operator audit failure");
      expect(transport.apply).not.toHaveBeenCalled(); expect(transport.receipt).not.toHaveBeenCalled();
      expect((await pool.query("SELECT state,attempts FROM fmcc_atende_license_outbox WHERE id=$1", [prepared.outboxId])).rows)
        .toEqual([{ state: "pending", attempts: 0 }]);
    } finally {
      await pool.query("DROP TRIGGER synthetic_atende_operator_audit_failure ON fmcc_billing_audit_event");
      await pool.query("DROP FUNCTION synthetic_atende_operator_audit_failure()");
    }
  });

  it("rejects foreign IDs, legacy aliases, pending payer mappings and unsupported source state", async () => {
    const a = await fixture(), b = await fixture(); vi.stubEnv("FM_COMMAND_PLATFORM_ORGANIZATION_ID", a.tenantId);
    await expect(a.service.prepareFirstGrant(a.context, a.proof, b.selector)).rejects.toThrow("atende_license_source_denied");
    await expect(a.service.registerContract(a.context, a.proof, { ...a.contractInput, mappingId: b.mappingId })).rejects.toThrow("atende_license_source_denied");
    await pool.query("UPDATE fmcc_billing_customer SET external_customer_id=$1 WHERE id=$2", ["pending:" + randomUUID(), a.customerId]);
    await expect(observe(a)).rejects.toThrow("atende_license_source_denied");
    await pool.query("UPDATE fmcc_billing_customer SET external_customer_id=$1 WHERE id=$2", [a.providerCustomerRef, a.customerId]);
    await pool.query("UPDATE fmcc_product_definition SET slug='vendeatendeia' WHERE id=$1", [a.productId]);
    await expect(observe(a)).rejects.toThrow("atende_license_source_denied");
    await pool.query("UPDATE fmcc_product_definition SET slug='atendevendeia' WHERE id=$1", [a.productId]);
    await pool.query("UPDATE fmcc_source_definition SET status='disabled' WHERE id=$1", [a.sourceId]);
    await expect(observe(a)).rejects.toThrow("atende_license_source_denied");
    expect(a.http).not.toHaveBeenCalled();
  });

  it("keeps immutable offer, approved window and serialized command bytes enforced in PostgreSQL", async () => {
    const f = await fixture(); await observe(f); const prepared = await prepare(f);
    await expect(pool.query("UPDATE fmcc_atende_license_plan_mapping SET amount_minor=1001 WHERE id=$1", [f.mappingId])).rejects.toThrow("immutable_source");
    await expect(pool.query("UPDATE fmcc_atende_license_contract SET period_start=period_start-interval '1 day' WHERE id=$1", [f.contractId])).rejects.toThrow("immutable_source");
    await expect(pool.query("UPDATE fmcc_atende_license_outbox SET raw_body='{}' WHERE id=$1", [prepared.outboxId])).rejects.toThrow("payload_immutable");
    await expect(f.service.registerPlanMapping(f.context, f.proof, { ...f.mappingInput, planCode: "PRO" })).rejects.toThrow("atende_license_source_conflict");
    await expect(f.service.registerContract(f.context, f.proof, { ...f.contractInput, periodStart: new Date(Date.parse(f.periodStart) - 1000).toISOString() })).rejects.toThrow("atende_license_source_conflict");
    await pool.query("UPDATE fmcc_billing_product_plan SET amount_minor=1100 WHERE id=$1", [f.planId]);
    const [claim] = await repository.claimPending(f.tenantId, 1, clock);
    await expect(repository.loadForDispatch(f.tenantId, claim, clock)).resolves.toBeNull();
    expect((await pool.query("SELECT state FROM fmcc_atende_license_outbox WHERE id=$1", [prepared.outboxId])).rows[0].state).toBe("needs_attention");
  });

  it("invalidates older settlement before network and revalidates the payer after network", async () => {
    let resolveRead!: () => void, started!: () => void;
    const readStarted = new Promise<void>(resolve => { started = resolve; }), readRelease = new Promise<void>(resolve => { resolveRead = resolve; });
    let count = 0;
    const f = await fixture({ readback: { read: async () => { count++; if (count > 1) { started(); await readRelease; } return "settled_verified"; } } });
    await observe(f);
    const next = observe(f); await readStarted;
    await expect(prepare(f)).rejects.toThrow("atende_license_source_denied");
    await expect(observe(f)).rejects.toThrow("atende_license_source_conflict");
    await pool.query("UPDATE fmcc_billing_customer SET external_customer_id='cus_changed' WHERE id=$1", [f.customerId]);
    resolveRead(); expect((await next).outcome).toBe("needs_attention"); expect(count).toBe(2);
    await pool.query("UPDATE fmcc_billing_customer SET external_customer_id=$1 WHERE id=$2", [f.providerCustomerRef, f.customerId]);
    await expect(prepare(f)).rejects.toThrow("atende_license_source_denied");
    const rows = (await pool.query("SELECT outcome,state FROM fmcc_atende_license_payment_evidence WHERE tenant_id=$1 ORDER BY sequence", [f.tenantId])).rows;
    expect(rows).toEqual([{ outcome: "settled_verified", state: "recorded" }, { outcome: "needs_attention", state: "recorded" }]);
  });

  it("quarantines abandoned observations, rejects late writers and does not refresh evidence on replay", async () => {
    const f = await fixture(); const observationId = randomUUID();
    const first = await repository.beginObservation(f.context, { ...f.selector, observationId }, clock);
    clock = new Date(clock.getTime() + 30_001);
    const second = await observe(f); expect(second.outcome).toBe("settled_verified");
    const late = await repository.finishObservation(f.context, { ...f.selector, evidenceId: first.result.evidenceId }, "settled_verified", clock);
    expect(late.outcome).toBe("needs_attention"); expect(late.replayed).toBe(true);
    const replay = await f.service.observePayment(f.context, { ...f.proof, verifiedAt: clock }, { ...f.selector, observationId });
    expect(replay.outcome).toBe("needs_attention"); expect(f.http).toHaveBeenCalledOnce();
    clock = new Date(clock.getTime() + 900_000); await expect(prepare(f)).rejects.toThrow("atende_license_source_denied");
  });

  it("locks exact invoice/payment gateway scope and does not treat read health as write authorization", async () => {
    const f = await fixture(); await observe(f);
    await pool.query("UPDATE fmcc_source_definition SET status='healthy' WHERE id=$1", [f.sourceId]);
    await expect(prepare(f)).resolves.toMatchObject({ state: "pending" });
    const other = randomUUID(); await pool.query("INSERT INTO fmcc_billing_gateway_account(id,tenant_id,provider,environment,label,secret_ref,status) VALUES($1,$2,'asaas','production','Other synthetic','env:FMCC_ASAAS_OTHER','enabled')", [other, f.tenantId]);
    await pool.query("UPDATE fmcc_billing_provider_payment SET gateway_account_id=$1 WHERE id=$2", [other, f.paymentId]);
    await expect(observe(f)).rejects.toThrow("atende_license_source_denied");
    const [claim] = await repository.claimPending(f.tenantId, 1, clock); expect(await repository.loadForDispatch(f.tenantId, claim, clock)).toBeNull();
  });

  it("leases one exact immutable command concurrently, fences stale workers and never automatically resends", async () => {
    const f = await fixture(); await observe(f); const prepared = await prepare(f);
    const batches = await Promise.all([repository.claimPending(f.tenantId, 1, clock, 1000, { productId: f.productId, outboxId: prepared.outboxId }),
      repository.claimPending(f.tenantId, 1, clock, 1000, { productId: f.productId, outboxId: prepared.outboxId })]);
    expect(batches.flat()).toHaveLength(1); const claim = batches.flat()[0];
    const send = await repository.loadForDispatch(f.tenantId, claim, clock); expect(send).not.toBeNull();
    clock = new Date(clock.getTime() + 1001);
    expect(await repository.claimPending(f.tenantId, 1, clock)).toEqual([]);
    expect(await repository.completeApplied(f.tenantId, claim, acknowledged(send!), clock)).toEqual({ state: "uncertain", recorded: false });
    const lookup = await repository.loadForReceipt(f.tenantId, f.productId, prepared.outboxId, clock);
    expect(lookup.rawBody).toEqual(send!.rawBody);
    const absent: AtendeLicenseResult = { schema_version: ATENDE_LICENSE_RESULT_SCHEMA, result: "NOT_FOUND", scope: lookup.receiptScope,
      command_id: lookup.commandId, body_sha256: lookup.bodySha256, receipt: null, current: null };
    expect(await repository.reconcileReceipt(f.tenantId, prepared.outboxId, absent, clock)).toEqual({ state: "uncertain", recorded: true });
    expect(await repository.claimPending(f.tenantId, 1, clock)).toEqual([]);
    expect(await repository.reconcileReceipt(f.tenantId, prepared.outboxId, acknowledged(lookup), clock)).toEqual({ state: "applied", recorded: true });
    expect((await pool.query("SELECT attempts FROM fmcc_atende_license_outbox WHERE id=$1", [prepared.outboxId])).rows[0].attempts).toBe(1);
  });

  it("marks applied only for exact current signed receipt and unchanged financial source", async () => {
    const f = await fixture(), d = await dispatch(f);
    const foreign = acknowledged(d.send); const wrong = { ...foreign, receipt: { ...foreign.receipt!, license_id: randomUUID() } };
    expect(await repository.completeApplied(f.tenantId, d.claim, wrong, clock)).toEqual({ state: "uncertain", recorded: true });
    expect((await pool.query("SELECT receipt FROM fmcc_atende_license_outbox WHERE id=$1", [d.prepared.outboxId])).rows[0].receipt).toBeNull();
    const good = acknowledged(d.send);
    expect(await repository.reconcileReceipt(f.tenantId, d.prepared.outboxId, good, clock)).toEqual({ state: "applied", recorded: true });
    expect((await pool.query("SELECT receipt FROM fmcc_atende_license_outbox WHERE id=$1", [d.prepared.outboxId])).rows[0].receipt).toEqual(good.receipt);
  });

  it("permits an explicit concurrent retry only after NOT_FOUND and preserves original bytes and command identity", async () => {
    const f = await fixture(), d = await dispatch(f), retryInput = { productId: f.productId, outboxId: d.prepared.outboxId };
    await repository.markUncertain(f.tenantId, d.claim, "synthetic_network_loss", clock);
    await expect(f.service.retrySameCommand(f.context, f.proof, retryInput)).rejects.toThrow("atende_license_source_denied");
    const lookup = await repository.loadForReceipt(f.tenantId, f.productId, d.prepared.outboxId, clock);
    const absent: AtendeLicenseResult = { schema_version: ATENDE_LICENSE_RESULT_SCHEMA, result: "NOT_FOUND", scope: lookup.receiptScope,
      command_id: lookup.commandId, body_sha256: lookup.bodySha256, receipt: null, current: null };
    await repository.reconcileReceipt(f.tenantId, d.prepared.outboxId, absent, clock);
    const retries = await Promise.all([f.service.retrySameCommand(f.context, f.proof, retryInput), f.service.retrySameCommand(f.context, f.proof, retryInput)]);
    expect(retries.map(result => result.requeued).sort()).toEqual([false, true]);
    expect(retries.every(result => result.commandId === d.send.commandId && result.bodySha256 === d.send.bodySha256 && result.state === "pending")).toBe(true);
    const [claim] = await repository.claimPending(f.tenantId, 1, clock), second = await repository.loadForDispatch(f.tenantId, claim, clock);
    expect(second?.rawBody).toEqual(d.send.rawBody); expect(second?.licenseId).toBe(d.send.licenseId);
    expect(await repository.completeApplied(f.tenantId, claim, acknowledged(second!), clock)).toEqual({ state: "applied", recorded: true });
    await expect(f.service.retrySameCommand(f.context, f.proof, retryInput)).rejects.toThrow("atende_license_source_denied");
    const rows = (await pool.query("SELECT command_id,attempts FROM fmcc_atende_license_outbox WHERE tenant_id=$1", [f.tenantId])).rows;
    expect(rows).toEqual([{ command_id: d.send.commandId, attempts: 2 }]);
    expect((await pool.query("SELECT subject_id FROM fmcc_billing_audit_event WHERE tenant_id=$1 AND action='atende.license.same_command_retry.requested'", [f.tenantId])).rows).toEqual([{ subject_id: d.send.commandId }]);
  });

  it("keeps an expired original financial proof in needs_attention instead of inventing new retry bytes", async () => {
    const f = await fixture(), d = await dispatch(f);
    await repository.markUncertain(f.tenantId, d.claim, "synthetic_network_loss", clock);
    const absent: AtendeLicenseResult = { schema_version: ATENDE_LICENSE_RESULT_SCHEMA, result: "NOT_FOUND", scope: d.send.receiptScope,
      command_id: d.send.commandId, body_sha256: d.send.bodySha256, receipt: null, current: null };
    await repository.reconcileReceipt(f.tenantId, d.prepared.outboxId, absent, clock);
    clock = new Date(clock.getTime() + 900_001);
    expect(await f.service.retrySameCommand(f.context, { ...f.proof, verifiedAt: clock }, { productId: f.productId, outboxId: d.prepared.outboxId }))
      .toMatchObject({ state: "needs_attention", requeued: false, commandId: d.send.commandId, bodySha256: d.send.bodySha256 });
    expect(await repository.claimPending(f.tenantId, 1, clock)).toEqual([]);
    expect((await pool.query("SELECT raw_body FROM fmcc_atende_license_outbox WHERE id=$1", [d.prepared.outboxId])).rows[0].raw_body).toBe(d.send.rawBody.toString());
  });

  it("preserves durable ACK as needs_attention after an in-flight financial reversal", async () => {
    const f = await fixture(), d = await dispatch(f), response = acknowledged(d.send);
    await pool.query("UPDATE fmcc_billing_invoice SET status='refunded' WHERE id=$1", [f.invoiceId]);
    expect(await repository.completeApplied(f.tenantId, d.claim, response, clock)).toEqual({ state: "needs_attention", recorded: true });
    const row = (await pool.query("SELECT receipt,raw_body,state FROM fmcc_atende_license_outbox WHERE id=$1", [d.prepared.outboxId])).rows[0];
    expect(row.receipt).toEqual(response.receipt); expect(row.raw_body).toBe(d.send.rawBody.toString());
    expect(await repository.claimPending(f.tenantId, 1, clock)).toEqual([]);
  });

  it("revokes by generation CAS, keeps logical binding identity and recovers historical receipts after rotation", async () => {
    const f = await fixture(), d = await dispatch(f), response = acknowledged(d.send);
    await f.service.revokeWriteBinding(f.context, f.proof, { productId: f.productId, writeBindingId: f.writeBindingId, expectedGeneration: 1, sourceRef: "synthetic:revocation" });
    expect(await repository.completeApplied(f.tenantId, d.claim, response, clock)).toEqual({ state: "needs_attention", recorded: true });
    await expect(repository.loadForReceipt(f.tenantId, f.productId, d.prepared.outboxId, clock)).rejects.toThrow("atende_license_source_denied");
    const next = await f.service.registerWriteBinding(f.context, f.proof, { ...f.bindingInput, generation: 2, sourceRef: "synthetic:rotation" });
    expect(next.writeBindingId).toBe(f.writeBindingId); expect(next.generation).toBe(2);
    await expect(f.service.revokeWriteBinding(f.context, f.proof, { productId: f.productId, writeBindingId: f.writeBindingId, expectedGeneration: 1, sourceRef: "synthetic:stale-revoke" })).rejects.toThrow("atende_license_source_conflict");
    const lookup = await repository.loadForReceipt(f.tenantId, f.productId, d.prepared.outboxId, clock);
    expect(lookup.receiptScope.binding_generation).toBe(2); expect(lookup.command.scope.binding_generation).toBe(1); expect(lookup.rawBody).toEqual(d.send.rawBody);
    clock = new Date(clock.getTime() + 900_001);
    const historical = acknowledged(lookup, f.at);
    expect(await repository.reconcileReceipt(f.tenantId, d.prepared.outboxId, historical, clock)).toEqual({ state: "needs_attention", recorded: true });
    expect((await pool.query("SELECT receipt FROM fmcc_atende_license_outbox WHERE id=$1", [d.prepared.outboxId])).rows[0].receipt).toEqual(historical.receipt);
  });

  it("rolls back first-grant queue creation if its audit insert fails", async () => {
    const f = await fixture(); await observe(f);
    await pool.query(`CREATE FUNCTION synthetic_atende_audit_failure() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.action='atende.license.first_grant.prepared' THEN RAISE EXCEPTION 'synthetic audit failure'; END IF; RETURN NEW; END $$`);
    await pool.query("CREATE TRIGGER synthetic_atende_audit_failure BEFORE INSERT ON fmcc_billing_audit_event FOR EACH ROW EXECUTE FUNCTION synthetic_atende_audit_failure()");
    try {
      await expect(prepare(f)).rejects.toThrow("synthetic audit failure");
      expect((await pool.query("SELECT count(*) FROM fmcc_atende_license_outbox WHERE tenant_id=$1", [f.tenantId])).rows[0].count).toBe("0");
    } finally {
      await pool.query("DROP TRIGGER synthetic_atende_audit_failure ON fmcc_billing_audit_event");
      await pool.query("DROP FUNCTION synthetic_atende_audit_failure()");
    }
  });
});
