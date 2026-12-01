import { createHash, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { pool as defaultPool } from "@/infrastructure/db/client";
import { requirePermission, type TenantContext } from "@/domain/security/tenant-context";
import {
  AtendeLicenseSourceConflict, AtendeLicenseSourceDenied,
  type AtendeContractInput, type AtendeContractSelector, type AtendeFirstGrantResult,
  type AtendeLicenseIdentity, type AtendeLicenseSourceRepository, type AtendeLicenseRetryResult, type AtendeObservationClaim,
  type AtendePaymentObservationResult, type AtendePaymentOutcome, type AtendePlanMappingInput,
  type AtendeWriteBindingInput, type AtendeWriteTarget,
} from "@/application/billing/atende-license-source-service";
import {
  ATENDE_LICENSE_APPLY_SCHEMA, ATENDE_LICENSE_PRODUCT_CODE, assertAtendeLicenseAdmissionWindow,
  canonicalLicenseJson, hashLicenseBody, isAtendeLicenseUuid, parseAtendeLicenseApply, validateAtendeLicenseApply, validateAtendeLicenseResult,
  type AtendeLicenseApplyCommand, type AtendeLicenseResult, type AtendeLicenseScope,
} from "@/domain/billing/atende-license-contract";

type Invoice = { id: string; tenant_id: string; product_id: string; subscription_id: string; customer_id: string;
  gateway_account_id: string; amount_minor: number; currency: string; status: string; period_end: string | null };
type Binding = { id: string; binding_id: string; tenant_id: string; product_id: string; source_id: string;
  customer_id: string; customer_binding_id: string; subscription_id: string; local_tenant_id: string; generation: number;
  origin: string; key_id: string; secret_ref: string; configuration_version: string; source_ref: string; status: string };
type Mapping = { id: string; tenant_id: string; product_id: string; source_id: string; commercial_plan_id: string;
  commercial_plan_code: string; mapping_revision: number; offer_revision: number; billing_interval: string; amount_minor: number;
  currency: string; plan_code: AtendePlanMappingInput["planCode"]; catalog_version: string; catalog_sha256: string; canonical_catalog: string; source_ref: string };
type Contract = { id: string; tenant_id: string; product_id: string; source_id: string; subscription_id: string;
  customer_id: string; customer_binding_id: string; invoice_id: string; gateway_account_id: string; provider_payment_id: string;
  write_binding_id: string; binding_generation: number; mapping_id: string; external_payment_ref: string;
  provider_customer_ref: string; amount_minor: number; currency: string; period_start: string; period_end: string; source_ref: string };
type Evidence = { id: string; sequence: string; tenant_id: string; product_id: string; contract_id: string; invoice_id: string;
  observation_id: string; scope_fingerprint: string; state: "observing" | "recorded"; outcome: AtendePaymentOutcome;
  actor_id: string; started_at: Date; observed_at: Date | null; expires_at: Date | null };
type Outbox = { id: string; tenant_id: string; product_id: string; source_id: string; subscription_id: string;
  invoice_id: string; contract_id: string; write_binding_id: string; binding_generation: number; evidence_id: string;
  command_id: string; license_id: string; raw_body: string; body_sha256: string; state: AtendeFirstGrantResult["state"];
  claim_token: string | null; lease_until: Date | null; receipt: unknown; created_at: Date; attempts: number; last_error: string | null };
type Chain = {
  product: { id: string; tenant_id: string; slug: string; status: string };
  source: { id: string; tenant_id: string; product_id: string };
  customer: { id: string; tenant_id: string; external_customer_id: string };
  customer_binding: { id: string; tenant_id: string; product_id: string; customer_id: string; external_tenant_id: string };
  subscription: { id: string; tenant_id: string; product_id: string; customer_id: string; plan_code: string; status: string; paid_through: string | null };
  plan: { id: string; tenant_id: string; product_id: string; plan_code: string; interval: string; amount_minor: number; currency: string; status: string };
  invoice: Invoice;
  gateway: { id: string; tenant_id: string; provider: string; environment: "sandbox" | "production"; status: string; secret_ref: string };
  payment: { id: string; tenant_id: string; invoice_id: string; gateway_account_id: string; external_payment_id: string; status: string };
  binding: Binding; mapping: Mapping;
};
type ContractChain = Chain & { contract: Contract; fingerprint: string };
export type AtendeLicenseClaim = Readonly<{ outboxId: string; claimToken: string; leaseUntil: Date }>;
export type AtendeLicenseDispatch = Readonly<{
  outboxId: string; commandId: string; licenseId: string; bodySha256: string; rawBody: Buffer;
  command: AtendeLicenseApplyCommand; target: AtendeWriteTarget; receiptScope: AtendeLicenseScope;
}>;
export type AtendeLicenseDeliveryUpdate = Readonly<{ state: AtendeFirstGrantResult["state"]; recorded: boolean }>;

function assert(value: unknown): asserts value { if (!value) throw new AtendeLicenseSourceDenied(); }
function conflict(): never { throw new AtendeLicenseSourceConflict(); }
function corporate(tenantId: string) { assert(process.env.FM_COMMAND_PLATFORM_ORGANIZATION_ID && tenantId === process.env.FM_COMMAND_PLATFORM_ORGANIZATION_ID); }
function hash(value: unknown) { return createHash("sha256").update(canonicalLicenseJson(value)).digest("hex"); }
function iso(value: string | Date) { return new Date(value).toISOString(); }
function scopeOf(binding: Binding): AtendeLicenseScope {
  return { command_tenant_id: binding.tenant_id, command_product_id: binding.product_id,
    command_source_id: binding.source_id, customer_id: binding.customer_id, customer_binding_id: binding.customer_binding_id,
    subscription_id: binding.subscription_id, local_tenant_id: binding.local_tenant_id,
    write_binding_id: binding.binding_id, binding_generation: binding.generation };
}
function targetOf(binding: Binding): AtendeWriteTarget {
  return { origin: binding.origin, keyId: binding.key_id, secretRef: binding.secret_ref, configurationVersion: binding.configuration_version };
}
function resultOf(row: Outbox, created = false): AtendeFirstGrantResult {
  return { outboxId: row.id, commandId: row.command_id, licenseId: row.license_id, bodySha256: row.body_sha256, state: row.state, created };
}
function evidenceResult(row: Evidence, replayed: boolean): AtendePaymentObservationResult {
  return { evidenceId: row.id, state: row.state, outcome: row.outcome, observedAt: row.observed_at?.toISOString() ?? null,
    expiresAt: row.expires_at?.toISOString() ?? null, replayed };
}
function parseOutbox(row: Outbox) {
  const rawBody = Buffer.from(row.raw_body, "utf8");
  assert(hashLicenseBody(rawBody) === row.body_sha256);
  const command = parseAtendeLicenseApply(rawBody);
  assert(command.command_id === row.command_id && command.license_id === row.license_id &&
    command.scope.command_tenant_id === row.tenant_id && command.scope.command_product_id === row.product_id &&
    command.scope.command_source_id === row.source_id && command.scope.subscription_id === row.subscription_id &&
    command.scope.write_binding_id === row.write_binding_id && command.scope.binding_generation === row.binding_generation &&
    command.settlement_reference.invoice_id === row.invoice_id && command.settlement_reference.evidence_id === row.evidence_id);
  return { rawBody, command };
}

/** All source reads which can authorize a write lock every canonical relation.
 * These transactions are short; no external HTTP runs while a SQL lock is held. */
async function canonicalInvoice(client: PoolClient, tenantId: string, productId: string, invoiceId: string,
  bindingId: string, mappingId: string, generation?: number): Promise<Chain> {
  const { rows } = await client.query<Chain>(`SELECT
    jsonb_build_object('id',p.id,'tenant_id',p.tenant_id,'slug',p.slug,'status',p.status) AS product,
    jsonb_build_object('id',src.id,'tenant_id',src.tenant_id,'product_id',src.product_id,
      'source_type',src.source_type,'authoritative_domain',src.authoritative_domain,'mapping_version',src.mapping_version) AS source,
    jsonb_build_object('id',cu.id,'tenant_id',cu.tenant_id,'external_customer_id',cu.external_customer_id) AS customer,
    row_to_json(cb) AS customer_binding, row_to_json(s) AS subscription, row_to_json(pl) AS plan,
    row_to_json(i) AS invoice, row_to_json(g) AS gateway, row_to_json(pay) AS payment,
    row_to_json(wb) AS binding, row_to_json(m) AS mapping
    FROM fmcc_billing_invoice i
    JOIN fmcc_product_definition p ON p.tenant_id=i.tenant_id AND p.id=i.product_id
    JOIN fmcc_billing_subscription s ON s.tenant_id=i.tenant_id AND s.id=i.subscription_id AND s.product_id=i.product_id AND s.customer_id=i.customer_id
    JOIN fmcc_billing_customer cu ON cu.tenant_id=i.tenant_id AND cu.id=i.customer_id
    JOIN fmcc_billing_customer_binding cb ON cb.tenant_id=i.tenant_id AND cb.product_id=i.product_id AND cb.customer_id=i.customer_id
    JOIN fmcc_billing_product_plan pl ON pl.tenant_id=s.tenant_id AND pl.product_id=s.product_id AND pl.plan_code=s.plan_code
    JOIN fmcc_billing_gateway_account g ON g.tenant_id=i.tenant_id AND g.id=i.gateway_account_id
    JOIN fmcc_billing_provider_payment pay ON pay.tenant_id=i.tenant_id AND pay.invoice_id=i.id AND pay.gateway_account_id=i.gateway_account_id
    JOIN fmcc_atende_license_write_binding wb ON wb.tenant_id=i.tenant_id AND wb.product_id=i.product_id AND wb.subscription_id=i.subscription_id
      AND wb.customer_id=i.customer_id AND wb.customer_binding_id=cb.id AND wb.local_tenant_id=cb.external_tenant_id AND wb.binding_id=$4 AND wb.status='active'
    JOIN fmcc_source_definition src ON src.tenant_id=wb.tenant_id AND src.product_id=wb.product_id AND src.id=wb.source_id
      AND src.status IN ('configured','healthy','degraded','unavailable') AND src.source_type='atendevendeia-commercial-v1'
      AND src.authoritative_domain='commercial' AND src.mapping_version='atendevendeia-commercial-v1'
    JOIN fmcc_atende_license_plan_mapping m ON m.tenant_id=i.tenant_id AND m.product_id=i.product_id AND m.source_id=wb.source_id
      AND m.commercial_plan_id=pl.id AND m.commercial_plan_code=s.plan_code AND m.id=$5
    WHERE i.tenant_id=$1 AND i.product_id=$2 AND i.id=$3 AND ($6::integer IS NULL OR wb.generation=$6)
    FOR SHARE OF p,src,cu,cb,s,pl,i,g,pay,wb,m`, [tenantId, productId, invoiceId, bindingId, mappingId, generation ?? null]);
  assert(rows.length === 1); const c = rows[0];
  assert(c.product.slug === "atendevendeia" && c.product.status === "active" &&
    c.subscription.status === "active" && c.invoice.status === "paid" && c.payment.status === "received" &&
    c.gateway.provider === "asaas" && c.gateway.status === "enabled" && ["sandbox", "production"].includes(c.gateway.environment) &&
    c.gateway.secret_ref && c.plan.status === "active" && c.plan.currency === "BRL" && c.invoice.currency === "BRL" && c.mapping.currency === "BRL" &&
    Number.isSafeInteger(c.invoice.amount_minor) && c.invoice.amount_minor > 0 && c.invoice.amount_minor === c.mapping.amount_minor &&
    c.plan.amount_minor === c.mapping.amount_minor && c.plan.interval === c.mapping.billing_interval &&
    /^cus_[A-Za-z0-9_-]{1,128}$/.test(c.customer.external_customer_id) && /^pay_[A-Za-z0-9_-]{1,128}$/.test(c.payment.external_payment_id) &&
    /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(c.binding.local_tenant_id) &&
    hashLicenseBody(Buffer.from(c.mapping.canonical_catalog)) === c.mapping.catalog_sha256);
  return c;
}

async function audit(client: PoolClient, context: TenantContext, action: string, subjectId: string) {
  await client.query("INSERT INTO fmcc_billing_audit_event(tenant_id,actor_id,action,subject_id,correlation_id) VALUES($1,$2,$3,$4,$5)",
    [context.tenantId, context.userId, action, subjectId, context.correlationId]);
}
async function lockSubscription(client: PoolClient, tenantId: string, productId: string, subscriptionId: string) {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [JSON.stringify(["atende.native-license.v1", tenantId, productId, subscriptionId])]);
}
async function contractLocator(client: PoolClient, tenantId: string, input: AtendeContractSelector): Promise<Contract> {
  const { rows } = await client.query<{ contract: Contract }>("SELECT row_to_json(c) AS contract FROM fmcc_atende_license_contract c WHERE tenant_id=$1 AND product_id=$2 AND id=$3", [tenantId, input.productId, input.contractId]);
  assert(rows.length === 1); return rows[0].contract;
}
async function canonicalContract(client: PoolClient, tenantId: string, input: AtendeContractSelector): Promise<ContractChain> {
  const contract = await contractLocator(client, tenantId, input);
  const c = await canonicalInvoice(client, tenantId, input.productId, contract.invoice_id, contract.write_binding_id, contract.mapping_id, contract.binding_generation);
  assert(contract.source_id === c.source.id && contract.customer_id === c.customer.id && contract.customer_binding_id === c.customer_binding.id &&
    contract.subscription_id === c.subscription.id && contract.provider_payment_id === c.payment.id && contract.gateway_account_id === c.gateway.id &&
    contract.external_payment_ref === c.payment.external_payment_id && contract.provider_customer_ref === c.customer.external_customer_id &&
    contract.amount_minor === c.invoice.amount_minor && contract.currency === c.invoice.currency &&
    c.invoice.period_end && iso(c.invoice.period_end) === iso(contract.period_end) && c.subscription.paid_through &&
    Date.parse(c.subscription.paid_through) >= Date.parse(contract.period_end) && Date.parse(contract.period_start) < Date.parse(contract.period_end));
  return { ...c, contract, fingerprint: hash({ ...c, contract }) };
}
async function latestEvidence(client: PoolClient, tenantId: string, contractId: string): Promise<Evidence | undefined> {
  const { rows } = await client.query<Evidence>("SELECT * FROM fmcc_atende_license_payment_evidence WHERE tenant_id=$1 AND contract_id=$2 ORDER BY sequence DESC LIMIT 1 FOR SHARE", [tenantId, contractId]);
  return rows[0];
}
function currentEvidence(evidence: Evidence | undefined, chain: ContractChain, at: Date): asserts evidence is Evidence {
  assert(evidence && evidence.state === "recorded" && evidence.outcome === "settled_verified" &&
    evidence.tenant_id === chain.contract.tenant_id && evidence.product_id === chain.product.id && evidence.invoice_id === chain.invoice.id &&
    evidence.contract_id === chain.contract.id && evidence.scope_fingerprint === chain.fingerprint &&
    evidence.observed_at && evidence.expires_at && evidence.observed_at.getTime() <= at.getTime() && evidence.expires_at.getTime() > at.getTime() &&
    evidence.expires_at.getTime() - evidence.observed_at.getTime() <= 900_000 && at.getTime() - evidence.observed_at.getTime() <= 900_000);
}

export class PostgresAtendeLicenseSourceRepository implements AtendeLicenseSourceRepository {
  constructor(private readonly connectionPool: Pool = defaultPool) {}

  private async transaction<T>(tenantId: string, work: (client: PoolClient) => Promise<T>): Promise<T> {
    corporate(tenantId); const client = await this.connectionPool.connect();
    try { await client.query("BEGIN"); await client.query("SET LOCAL lock_timeout='5s'");
      const result = await work(client); await client.query("COMMIT"); return result;
    } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
  }

  async registerWriteBinding(context: TenantContext, input: AtendeWriteBindingInput, target: AtendeWriteTarget, at: Date) {
    return this.transaction(context.tenantId, async client => {
      await lockSubscription(client, context.tenantId, input.productId, input.subscriptionId);
      const { rows } = await client.query<{ customer_id: string; customer_binding_id: string; local_tenant_id: string }>(`
        SELECT s.customer_id, cb.id AS customer_binding_id, cb.external_tenant_id AS local_tenant_id
        FROM fmcc_billing_subscription s JOIN fmcc_product_definition p ON p.tenant_id=s.tenant_id AND p.id=s.product_id
        JOIN fmcc_billing_customer_binding cb ON cb.tenant_id=s.tenant_id AND cb.product_id=s.product_id AND cb.customer_id=s.customer_id
        JOIN fmcc_source_definition src ON src.tenant_id=s.tenant_id AND src.product_id=s.product_id AND src.id=$4
          AND src.status IN ('configured','healthy','degraded','unavailable') AND src.source_type='atendevendeia-commercial-v1'
          AND src.authoritative_domain='commercial' AND src.mapping_version='atendevendeia-commercial-v1'
        WHERE s.tenant_id=$1 AND s.product_id=$2 AND s.id=$3 AND p.slug='atendevendeia' AND p.status='active'
        FOR SHARE OF s,p,cb,src`, [context.tenantId, input.productId, input.subscriptionId, input.sourceId]);
      assert(rows.length === 1 && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(rows[0].local_tenant_id)); const linked = rows[0];
      const prior = (await client.query<Binding>("SELECT * FROM fmcc_atende_license_write_binding WHERE tenant_id=$1 AND product_id=$2 AND subscription_id=$3 ORDER BY generation DESC LIMIT 1 FOR UPDATE", [context.tenantId, input.productId, input.subscriptionId])).rows[0];
      if (prior?.generation === input.generation) {
        if (prior.status !== "active" || prior.source_id !== input.sourceId || prior.customer_id !== linked.customer_id ||
          prior.customer_binding_id !== linked.customer_binding_id || prior.local_tenant_id !== linked.local_tenant_id || prior.source_ref !== input.sourceRef ||
          canonicalLicenseJson(targetOf(prior)) !== canonicalLicenseJson(target)) conflict();
        return { writeBindingId: prior.binding_id, generation: prior.generation, created: false };
      }
      if ((prior && (prior.status !== "revoked" || input.generation !== prior.generation + 1 || prior.source_id !== input.sourceId ||
        prior.customer_id !== linked.customer_id || prior.customer_binding_id !== linked.customer_binding_id || prior.local_tenant_id !== linked.local_tenant_id)) ||
        (!prior && input.generation !== 1)) conflict();
      const id = randomUUID(), bindingId = prior?.binding_id ?? randomUUID();
      await client.query(`INSERT INTO fmcc_atende_license_write_binding(id,binding_id,tenant_id,product_id,source_id,customer_id,customer_binding_id,subscription_id,
        local_tenant_id,generation,origin,key_id,secret_ref,configuration_version,source_ref,actor_id,created_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
      [id, bindingId, context.tenantId, input.productId, input.sourceId, linked.customer_id, linked.customer_binding_id, input.subscriptionId,
        linked.local_tenant_id, input.generation, target.origin, target.keyId, target.secretRef, target.configurationVersion, input.sourceRef, context.userId, at]);
      await audit(client, context, "atende.license.write_binding.registered", id);
      return { writeBindingId: bindingId, generation: input.generation, created: true };
    });
  }

  async revokeWriteBinding(context: TenantContext, input: AtendeLicenseIdentity & { writeBindingId: string; expectedGeneration: number; sourceRef: string }, at: Date) {
    return this.transaction(context.tenantId, async client => {
      const row = (await client.query<Binding>("SELECT * FROM fmcc_atende_license_write_binding WHERE tenant_id=$1 AND product_id=$2 AND binding_id=$3 AND generation=$4", [context.tenantId, input.productId, input.writeBindingId, input.expectedGeneration])).rows[0];
      assert(row); await lockSubscription(client, context.tenantId, input.productId, row.subscription_id);
      const latest = (await client.query<Binding>("SELECT * FROM fmcc_atende_license_write_binding WHERE tenant_id=$1 AND binding_id=$2 ORDER BY generation DESC LIMIT 1 FOR UPDATE", [context.tenantId, input.writeBindingId])).rows[0];
      if (!latest || latest.generation !== input.expectedGeneration) conflict();
      if (latest.status === "active") {
        await client.query("UPDATE fmcc_atende_license_write_binding SET status='revoked',revoked_at=$1,revocation_ref=$2 WHERE id=$3 AND status='active'", [at, input.sourceRef, latest.id]);
        await audit(client, context, "atende.license.write_binding.revoked", latest.id);
      }
      return { writeBindingId: latest.binding_id, generation: latest.generation, status: "revoked" as const };
    });
  }

  async registerPlanMapping(context: TenantContext, input: AtendePlanMappingInput, canonicalCatalog: string, at: Date) {
    return this.transaction(context.tenantId, async client => {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [JSON.stringify(["atende.native-map.v1", context.tenantId, input.productId, input.sourceId, input.commercialPlanCode])]);
      const plan = (await client.query<Chain["plan"]>(`SELECT pl.* FROM fmcc_billing_product_plan pl
        JOIN fmcc_product_definition p ON p.tenant_id=pl.tenant_id AND p.id=pl.product_id
        JOIN fmcc_source_definition src ON src.tenant_id=p.tenant_id AND src.product_id=p.id AND src.id=$4
          AND src.status IN ('configured','healthy','degraded','unavailable') AND src.source_type='atendevendeia-commercial-v1'
          AND src.authoritative_domain='commercial' AND src.mapping_version='atendevendeia-commercial-v1'
        WHERE pl.tenant_id=$1 AND pl.product_id=$2 AND pl.plan_code=$3 AND p.slug='atendevendeia' AND p.status='active'
        FOR SHARE OF pl,p,src`, [context.tenantId, input.productId, input.commercialPlanCode, input.sourceId])).rows[0];
      assert(plan && Number.isSafeInteger(Number(plan.amount_minor)) && Number(plan.amount_minor) > 0 && plan.currency === "BRL");
      const existing = (await client.query<Mapping>("SELECT * FROM fmcc_atende_license_plan_mapping WHERE tenant_id=$1 AND product_id=$2 AND source_id=$3 AND commercial_plan_code=$4 ORDER BY mapping_revision DESC LIMIT 1 FOR SHARE", [context.tenantId, input.productId, input.sourceId, input.commercialPlanCode])).rows[0];
      if (existing?.mapping_revision === input.mappingRevision) {
        if (existing.offer_revision !== input.offerRevision || existing.plan_code !== input.planCode || existing.catalog_version !== input.catalogVersion ||
          existing.catalog_sha256 !== input.catalogSha256 || existing.canonical_catalog !== canonicalCatalog || existing.source_ref !== input.sourceRef ||
          existing.commercial_plan_id !== plan.id || Number(existing.amount_minor) !== Number(plan.amount_minor) || existing.currency !== plan.currency || existing.billing_interval !== plan.interval) conflict();
        return { mappingId: existing.id, mappingRevision: existing.mapping_revision, created: false };
      }
      if (input.mappingRevision !== (existing?.mapping_revision ?? 0) + 1 ||
        (existing && input.offerRevision <= existing.offer_revision)) conflict();
      const id = randomUUID();
      await client.query(`INSERT INTO fmcc_atende_license_plan_mapping(id,tenant_id,product_id,source_id,commercial_plan_id,commercial_plan_code,mapping_revision,
        offer_revision,billing_interval,amount_minor,currency,plan_code,catalog_version,catalog_sha256,canonical_catalog,source_ref,actor_id,created_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)`,
      [id, context.tenantId, input.productId, input.sourceId, plan.id, input.commercialPlanCode, input.mappingRevision, input.offerRevision,
        plan.interval, plan.amount_minor, plan.currency, input.planCode, input.catalogVersion, input.catalogSha256, canonicalCatalog, input.sourceRef, context.userId, at]);
      await audit(client, context, "atende.license.plan_mapping.registered", id);
      return { mappingId: id, mappingRevision: input.mappingRevision, created: true };
    });
  }

  async registerContract(context: TenantContext, input: AtendeContractInput, at: Date) {
    return this.transaction(context.tenantId, async client => {
      const invoice = (await client.query<Invoice>("SELECT * FROM fmcc_billing_invoice WHERE tenant_id=$1 AND product_id=$2 AND id=$3", [context.tenantId, input.productId, input.invoiceId])).rows[0];
      assert(invoice); await lockSubscription(client, context.tenantId, input.productId, invoice.subscription_id);
      const c = await canonicalInvoice(client, context.tenantId, input.productId, input.invoiceId, input.writeBindingId, input.mappingId);
      assert(c.invoice.period_end && iso(c.invoice.period_end) === input.periodEnd && c.subscription.paid_through &&
        Date.parse(c.subscription.paid_through) >= Date.parse(input.periodEnd) && Date.parse(input.periodStart) < Date.parse(input.periodEnd));
      const prior = (await client.query<{ contract: Contract }>("SELECT row_to_json(c) AS contract FROM fmcc_atende_license_contract c WHERE tenant_id=$1 AND invoice_id=$2", [context.tenantId, input.invoiceId])).rows[0]?.contract;
      if (prior) {
        if (prior.write_binding_id !== input.writeBindingId || prior.binding_generation !== c.binding.generation || prior.mapping_id !== input.mappingId ||
          iso(prior.period_start) !== input.periodStart || iso(prior.period_end) !== input.periodEnd || prior.source_ref !== input.sourceRef ||
          prior.external_payment_ref !== c.payment.external_payment_id || prior.provider_customer_ref !== c.customer.external_customer_id) conflict();
        return { contractId: prior.id, created: false };
      }
      const id = randomUUID();
      await client.query(`INSERT INTO fmcc_atende_license_contract(id,tenant_id,product_id,source_id,subscription_id,customer_id,customer_binding_id,invoice_id,
        gateway_account_id,provider_payment_id,write_binding_id,binding_generation,mapping_id,external_payment_ref,provider_customer_ref,amount_minor,currency,
        period_start,period_end,source_ref,actor_id,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22)`,
      [id, context.tenantId, input.productId, c.source.id, c.subscription.id, c.customer.id, c.customer_binding.id, c.invoice.id,
        c.gateway.id, c.payment.id, c.binding.binding_id, c.binding.generation, c.mapping.id, c.payment.external_payment_id, c.customer.external_customer_id,
        c.invoice.amount_minor, c.invoice.currency, input.periodStart, input.periodEnd, input.sourceRef, context.userId, at]);
      await audit(client, context, "atende.license.paid_contract.registered", id);
      return { contractId: id, created: true };
    });
  }

  async beginObservation(context: TenantContext, input: AtendeContractSelector & { observationId: string }, at: Date): Promise<AtendeObservationClaim> {
    return this.transaction(context.tenantId, async client => {
      const locator = await contractLocator(client, context.tenantId, input);
      await lockSubscription(client, context.tenantId, input.productId, locator.subscription_id);
      const prior = (await client.query<Evidence>("SELECT * FROM fmcc_atende_license_payment_evidence WHERE tenant_id=$1 AND observation_id=$2", [context.tenantId, input.observationId])).rows[0];
      if (prior) { assert(prior.product_id === input.productId && prior.contract_id === input.contractId); return { result: evidenceResult(prior, true), request: null }; }
      const c = await canonicalContract(client, context.tenantId, input), latest = await latestEvidence(client, context.tenantId, input.contractId);
      if (latest?.state === "observing") {
        if (at.getTime() - latest.started_at.getTime() <= 30_000) conflict();
        await client.query("UPDATE fmcc_atende_license_payment_evidence SET state='recorded',outcome='needs_attention',observed_at=$1,expires_at=$2 WHERE id=$3 AND state='observing'",
          [at, new Date(at.getTime() + 900_000), latest.id]);
      }
      const evidence = (await client.query<Evidence>(`INSERT INTO fmcc_atende_license_payment_evidence(tenant_id,product_id,contract_id,invoice_id,observation_id,
        scope_fingerprint,actor_id,started_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [context.tenantId, input.productId, input.contractId, c.invoice.id, input.observationId, c.fingerprint, context.userId, at])).rows[0];
      await audit(client, context, "atende.license.payment_observation.started", evidence.id);
      return { result: evidenceResult(evidence, false), request: { scope: { tenantId: context.tenantId, gatewayAccountId: c.gateway.id,
        provider: "asaas", environment: c.gateway.environment, secretRef: c.gateway.secret_ref }, expected: { paymentId: c.payment.external_payment_id,
        providerCustomerRef: c.customer.external_customer_id, invoiceId: c.invoice.id, amountMinor: c.invoice.amount_minor, currency: "BRL" } } };
    });
  }

  async finishObservation(context: TenantContext, input: AtendeContractSelector & { evidenceId: string }, outcome: AtendePaymentOutcome, at: Date) {
    return this.transaction(context.tenantId, async client => {
      const locator = await contractLocator(client, context.tenantId, input);
      await lockSubscription(client, context.tenantId, input.productId, locator.subscription_id);
      const evidence = (await client.query<Evidence>("SELECT * FROM fmcc_atende_license_payment_evidence WHERE tenant_id=$1 AND product_id=$2 AND contract_id=$3 AND id=$4 FOR UPDATE", [context.tenantId, input.productId, input.contractId, input.evidenceId])).rows[0];
      assert(evidence && evidence.actor_id === context.userId);
      if (evidence.state !== "observing") return evidenceResult(evidence, true);
      let finalOutcome = outcome;
      try {
        const c = await canonicalContract(client, context.tenantId, input), latest = await latestEvidence(client, context.tenantId, input.contractId);
        if (c.fingerprint !== evidence.scope_fingerprint || latest?.id !== evidence.id ||
          at.getTime() < evidence.started_at.getTime() || at.getTime() - evidence.started_at.getTime() > 30_000) finalOutcome = "needs_attention";
      } catch (error) { if (!(error instanceof AtendeLicenseSourceDenied)) throw error; finalOutcome = "needs_attention"; }
      const recorded = (await client.query<Evidence>("UPDATE fmcc_atende_license_payment_evidence SET state='recorded',outcome=$1,observed_at=$2,expires_at=$3 WHERE id=$4 AND state='observing' RETURNING *", [finalOutcome, at, new Date(at.getTime() + 900_000), evidence.id])).rows[0];
      assert(recorded); await audit(client, context, "atende.license.payment_observation.recorded", evidence.id);
      return evidenceResult(recorded, false);
    });
  }

  async prepareFirstGrant(context: TenantContext, input: AtendeContractSelector, at: Date): Promise<AtendeFirstGrantResult> {
    return this.transaction(context.tenantId, async client => {
      const locator = await contractLocator(client, context.tenantId, input);
      await lockSubscription(client, context.tenantId, input.productId, locator.subscription_id);
      const c = await canonicalContract(client, context.tenantId, input);
      const prior = (await client.query<Outbox>("SELECT * FROM fmcc_atende_license_outbox WHERE tenant_id=$1 AND product_id=$2 AND subscription_id=$3 FOR UPDATE", [context.tenantId, input.productId, c.subscription.id])).rows[0];
      if (prior) { if (prior.contract_id !== c.contract.id) conflict(); parseOutbox(prior); return resultOf(prior); }
      assert(c.gateway.environment === "production");
      const evidence = await latestEvidence(client, context.tenantId, input.contractId); currentEvidence(evidence, c, at);
      const command = validateAtendeLicenseApply({ schema_version: ATENDE_LICENSE_APPLY_SCHEMA, product_code: ATENDE_LICENSE_PRODUCT_CODE,
        command_id: randomUUID(), license_id: randomUUID(), scope: scopeOf(c.binding), revision: 1, expected_revision: 0,
        expected_projection_sha256: null, adoption_reference: null,
        plan_binding: { mapping_id: c.mapping.id, mapping_revision: c.mapping.mapping_revision, offer_code: c.mapping.commercial_plan_code,
          offer_revision: c.mapping.offer_revision, plan_code: c.mapping.plan_code, catalog_version: c.mapping.catalog_version, catalog_sha256: c.mapping.catalog_sha256 },
        period_start: iso(c.contract.period_start), period_end: iso(c.contract.period_end),
        settlement_reference: { evidence_id: evidence.id, invoice_id: c.invoice.id, observed_at: evidence.observed_at!.toISOString(), expires_at: evidence.expires_at!.toISOString() } });
      assertAtendeLicenseAdmissionWindow(command, at.getTime());
      const raw = canonicalLicenseJson(command), digest = hashLicenseBody(Buffer.from(raw));
      const row = (await client.query<Outbox>(`INSERT INTO fmcc_atende_license_outbox(tenant_id,product_id,source_id,subscription_id,invoice_id,contract_id,
        write_binding_id,binding_generation,evidence_id,command_id,license_id,raw_body,body_sha256,created_at,updated_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$14) RETURNING *`,
      [context.tenantId, input.productId, c.source.id, c.subscription.id, c.invoice.id, c.contract.id, c.binding.binding_id, c.binding.generation,
        evidence.id, command.command_id, command.license_id, raw, digest, at])).rows[0];
      await audit(client, context, "atende.license.first_grant.prepared", row.id);
      return resultOf(row, true);
    });
  }

  /** Persist the human request before a lease or network attempt. This record
   * describes intent, not a successful send or a currently valid entitlement. */
  async recordOperatorRequest(context: TenantContext, input: { productId: string; outboxId: string },
    operation: "dispatch" | "receipt", at: Date): Promise<void> {
    requirePermission(context, "billing:write");
    assert(["owner", "admin"].includes(context.role) && context.userId.trim() && context.correlationId.trim() &&
      isAtendeLicenseUuid(input.productId) && isAtendeLicenseUuid(input.outboxId) && Number.isFinite(at.getTime()) &&
      (operation === "dispatch" || operation === "receipt"));
    await this.transaction(context.tenantId, async client => {
      const row = await this.lockedOutbox(client, context.tenantId, input.outboxId, input.productId);
      parseOutbox(row);
      const { rows } = await client.query(`SELECT p.id FROM fmcc_product_definition p
        JOIN fmcc_source_definition src ON src.tenant_id=p.tenant_id AND src.product_id=p.id AND src.id=$3
        WHERE p.tenant_id=$1 AND p.id=$2 AND p.slug='atendevendeia' AND p.status='active'
          AND src.source_type='atendevendeia-commercial-v1' AND src.authoritative_domain='commercial'
          AND src.mapping_version='atendevendeia-commercial-v1' FOR SHARE OF p,src`,
      [context.tenantId, input.productId, row.source_id]);
      assert(rows.length === 1);
      await audit(client, context, operation === "dispatch" ? "atende.license.delivery.requested" : "atende.license.receipt.requested", row.command_id);
    });
  }

  async claimPending(tenantId: string, limit: number, at: Date, leaseMs = 60_000,
    selector: { productId?: string; outboxId?: string } = {}): Promise<AtendeLicenseClaim[]> {
    assert(Number.isSafeInteger(limit) && limit >= 1 && limit <= 20 && Number.isSafeInteger(leaseMs) && leaseMs >= 1000 && leaseMs <= 300_000);
    return this.transaction(tenantId, async client => {
      // Expired claims are quarantined, never returned to the send queue. A
      // previous worker may already have sent the immutable command remotely.
      await client.query(`UPDATE fmcc_atende_license_outbox SET state='uncertain',claim_token=NULL,lease_until=NULL,
        last_error='lease_expired',updated_at=$2 WHERE tenant_id=$1 AND state='leased' AND lease_until<=$2
        AND ($3::uuid IS NULL OR product_id=$3) AND ($4::uuid IS NULL OR id=$4)`,
      [tenantId, at, selector.productId ?? null, selector.outboxId ?? null]);
      const { rows } = await client.query<{ id: string; claim_token: string; lease_until: Date }>(`WITH ready AS (
        SELECT id FROM fmcc_atende_license_outbox WHERE tenant_id=$1 AND state='pending'
        AND ($4::uuid IS NULL OR product_id=$4) AND ($5::uuid IS NULL OR id=$5)
        ORDER BY created_at,id FOR UPDATE SKIP LOCKED LIMIT $3
      ) UPDATE fmcc_atende_license_outbox o SET state='leased',claim_token=gen_random_uuid(),lease_until=$6,
        attempts=o.attempts+1,updated_at=$2 FROM ready WHERE o.id=ready.id AND o.tenant_id=$1
        RETURNING o.id,o.claim_token,o.lease_until`,
      [tenantId, at, limit, selector.productId ?? null, selector.outboxId ?? null, new Date(at.getTime() + leaseMs)]);
      return rows.map(row => ({ outboxId: row.id, claimToken: row.claim_token, leaseUntil: row.lease_until }));
    });
  }

  private async lockedOutbox(client: PoolClient, tenantId: string, outboxId: string, productId?: string) {
    const locator = (await client.query<Outbox>("SELECT * FROM fmcc_atende_license_outbox WHERE tenant_id=$1 AND id=$2 AND ($3::uuid IS NULL OR product_id=$3)", [tenantId, outboxId, productId ?? null])).rows[0];
    assert(locator); await lockSubscription(client, tenantId, locator.product_id, locator.subscription_id);
    const row = (await client.query<Outbox>("SELECT * FROM fmcc_atende_license_outbox WHERE tenant_id=$1 AND id=$2 FOR UPDATE", [tenantId, outboxId])).rows[0];
    assert(row); return row;
  }

  private async changeState(client: PoolClient, row: Outbox, state: AtendeFirstGrantResult["state"], at: Date,
    reason: string | null, receipt?: AtendeLicenseResult["receipt"]) {
    await client.query(`UPDATE fmcc_atende_license_outbox SET state=$1,claim_token=NULL,lease_until=NULL,
      last_error=$2,updated_at=$3,receipt=COALESCE($4::jsonb,receipt),applied_at=CASE WHEN $4::jsonb IS NOT NULL THEN ($4::jsonb->>'applied_at')::timestamptz ELSE applied_at END
      WHERE tenant_id=$5 AND id=$6`, [state, reason, at, receipt ? JSON.stringify(receipt) : null, row.tenant_id, row.id]);
  }

  private async deliveryAuthority(client: PoolClient, row: Outbox, at: Date) {
    const c = await canonicalContract(client, row.tenant_id, { productId: row.product_id, contractId: row.contract_id });
    assert(c.gateway.environment === "production" && c.contract.invoice_id === row.invoice_id && c.contract.subscription_id === row.subscription_id &&
      c.binding.binding_id === row.write_binding_id && c.binding.generation === row.binding_generation);
    const evidence = await latestEvidence(client, row.tenant_id, row.contract_id); currentEvidence(evidence, c, at);
    assert(evidence.id === row.evidence_id);
    const parsed = parseOutbox(row); assertAtendeLicenseAdmissionWindow(parsed.command, at.getTime());
    assert(canonicalLicenseJson(parsed.command.scope) === canonicalLicenseJson(scopeOf(c.binding)) &&
      parsed.command.plan_binding.mapping_id === c.mapping.id && parsed.command.plan_binding.mapping_revision === c.mapping.mapping_revision &&
      parsed.command.plan_binding.offer_code === c.mapping.commercial_plan_code && parsed.command.plan_binding.offer_revision === c.mapping.offer_revision &&
      parsed.command.plan_binding.plan_code === c.mapping.plan_code && parsed.command.plan_binding.catalog_version === c.mapping.catalog_version &&
      parsed.command.plan_binding.catalog_sha256 === c.mapping.catalog_sha256 &&
      parsed.command.period_start === iso(c.contract.period_start) && parsed.command.period_end === iso(c.contract.period_end) &&
      parsed.command.settlement_reference.observed_at === evidence.observed_at!.toISOString() &&
      parsed.command.settlement_reference.expires_at === evidence.expires_at!.toISOString());
    return { ...parsed, c };
  }

  async loadForDispatch(tenantId: string, claim: AtendeLicenseClaim, at: Date): Promise<AtendeLicenseDispatch | null> {
    return this.transaction(tenantId, async client => {
      const row = await this.lockedOutbox(client, tenantId, claim.outboxId);
      if (row.state !== "leased" || row.claim_token !== claim.claimToken) return null;
      if (!row.lease_until || row.lease_until.getTime() <= at.getTime()) {
        await this.changeState(client, row, "uncertain", at, "lease_expired"); return null;
      }
      try {
        const { rawBody, command, c } = await this.deliveryAuthority(client, row, at);
        return { outboxId: row.id, commandId: row.command_id, licenseId: row.license_id, bodySha256: row.body_sha256,
          rawBody, command, target: targetOf(c.binding), receiptScope: command.scope };
      } catch (error) {
        if (!(error instanceof AtendeLicenseSourceDenied) && !(error instanceof Error && error.name === "AtendeLicenseContractError")) throw error;
        await this.changeState(client, row, "needs_attention", at, "source_revalidation_failed"); return null;
      }
    });
  }

  async markUncertain(tenantId: string, claim: AtendeLicenseClaim, reason: string, at: Date): Promise<AtendeLicenseDeliveryUpdate> {
    return this.transaction(tenantId, async client => {
      const row = await this.lockedOutbox(client, tenantId, claim.outboxId);
      if (row.state !== "leased" || row.claim_token !== claim.claimToken) return { state: row.state, recorded: false };
      // Only bounded codes are persisted. Never keep network errors, bodies,
      // credentials, provider payment references or arbitrary exception text.
      const code = /^[a-z][a-z0-9_]{0,63}$/.test(reason) ? reason : "delivery_unconfirmed";
      await this.changeState(client, row, "uncertain", at, code);
      return { state: "uncertain", recorded: true };
    });
  }

  async loadForReceipt(tenantId: string, productId: string, outboxId: string, _at: Date): Promise<AtendeLicenseDispatch> {
    assert(Number.isFinite(_at.getTime()));
    return this.transaction(tenantId, async client => {
      const row = await this.lockedOutbox(client, tenantId, outboxId, productId), parsed = parseOutbox(row);
      const { rows } = await client.query<{ binding: Binding }>(`SELECT row_to_json(wb) AS binding FROM fmcc_atende_license_write_binding wb
        JOIN fmcc_product_definition p ON p.tenant_id=wb.tenant_id AND p.id=wb.product_id
        JOIN fmcc_source_definition src ON src.tenant_id=wb.tenant_id AND src.product_id=wb.product_id AND src.id=wb.source_id
      AND src.status IN ('configured','healthy','degraded','unavailable') AND src.source_type='atendevendeia-commercial-v1'
      AND src.authoritative_domain='commercial' AND src.mapping_version='atendevendeia-commercial-v1'
        JOIN fmcc_billing_subscription s ON s.tenant_id=wb.tenant_id AND s.product_id=wb.product_id AND s.id=wb.subscription_id AND s.customer_id=wb.customer_id
        JOIN fmcc_billing_customer_binding cb ON cb.tenant_id=wb.tenant_id AND cb.product_id=wb.product_id AND cb.id=wb.customer_binding_id
          AND cb.customer_id=wb.customer_id AND cb.external_tenant_id=wb.local_tenant_id
        WHERE wb.tenant_id=$1 AND wb.product_id=$2 AND wb.binding_id=$3 AND wb.status='active' AND p.slug='atendevendeia' AND p.status='active'
        FOR SHARE OF wb,p,src,s,cb`, [tenantId, productId, row.write_binding_id]);
      assert(rows.length === 1); const binding = rows[0].binding, receiptScope = scopeOf(binding);
      assert(canonicalLicenseJson({ ...receiptScope, binding_generation: parsed.command.scope.binding_generation }) === canonicalLicenseJson(parsed.command.scope));
      return { outboxId: row.id, commandId: row.command_id, licenseId: row.license_id, bodySha256: row.body_sha256,
        rawBody: parsed.rawBody, command: parsed.command, target: targetOf(binding), receiptScope };
    });
  }

  private async recordRemoteResult(client: PoolClient, row: Outbox, result: AtendeLicenseResult, at: Date): Promise<AtendeLicenseDeliveryUpdate> {
    const parsed = parseOutbox(row); let response: AtendeLicenseResult;
    try { response = validateAtendeLicenseResult(result); } catch {
      await this.changeState(client, row, "uncertain", at, "receipt_invalid"); return { state: "uncertain", recorded: true };
    }
    const originalScope = parsed.command.scope;
    if (response.command_id !== row.command_id || response.body_sha256 !== row.body_sha256 ||
      canonicalLicenseJson({ ...response.scope, binding_generation: originalScope.binding_generation }) !== canonicalLicenseJson(originalScope)) {
      await this.changeState(client, row, "uncertain", at, "receipt_mismatch"); return { state: "uncertain", recorded: true };
    }
    const configured = (await client.query<Binding>("SELECT * FROM fmcc_atende_license_write_binding WHERE tenant_id=$1 AND binding_id=$2 AND generation=$3 FOR SHARE", [row.tenant_id, row.write_binding_id, response.scope.binding_generation])).rows[0];
    if (!configured || canonicalLicenseJson(scopeOf(configured)) !== canonicalLicenseJson(response.scope)) {
      await this.changeState(client, row, "uncertain", at, "receipt_scope_unknown"); return { state: "uncertain", recorded: true };
    }
    if (!response.receipt) {
      // Authenticated absence can race with an in-flight application. It never
      // creates a new command and does not authorize another POST.
      await this.changeState(client, row, "uncertain", at, "receipt_not_found"); return { state: "uncertain", recorded: true };
    }
    const receipt = response.receipt;
    if (canonicalLicenseJson(receipt.scope) !== canonicalLicenseJson(originalScope) || receipt.command_id !== row.command_id ||
      receipt.license_id !== row.license_id || receipt.body_sha256 !== row.body_sha256 || receipt.revision !== 1 ||
      Date.parse(receipt.applied_at) > at.getTime() + 15_000 || Date.parse(receipt.applied_at) < row.created_at.getTime() - 15_000) {
      await this.changeState(client, row, "uncertain", at, "receipt_mismatch"); return { state: "uncertain", recorded: true };
    }
    // Preserve exact durable acknowledgement even when the current projection
    // or local financial authority changed while the remote call was in flight.
    let current = configured.status === "active" && response.current?.revision === receipt.revision &&
      response.current.projection_sha256 === receipt.projection_sha256;
    if (current) {
      try { await this.deliveryAuthority(client, row, at); }
      catch (error) {
        if (!(error instanceof AtendeLicenseSourceDenied) && !(error instanceof Error && error.name === "AtendeLicenseContractError")) throw error;
        current = false;
      }
    }
    const state = current ? "applied" : "needs_attention";
    await this.changeState(client, row, state, at, current ? null : "applied_source_or_projection_changed", receipt);
    await audit(client, { tenantId: row.tenant_id, userId: "atende-license-worker", role: "admin", correlationId: row.command_id },
      current ? "atende.license.delivery.applied" : "atende.license.delivery.risk_recorded", row.id);
    return { state, recorded: true };
  }

  async completeApplied(tenantId: string, claim: AtendeLicenseClaim, result: AtendeLicenseResult, at: Date): Promise<AtendeLicenseDeliveryUpdate> {
    return this.transaction(tenantId, async client => {
      const row = await this.lockedOutbox(client, tenantId, claim.outboxId);
      if (row.state !== "leased" || row.claim_token !== claim.claimToken) return { state: row.state, recorded: false };
      if (!row.lease_until || row.lease_until.getTime() <= at.getTime()) {
        await this.changeState(client, row, "uncertain", at, "lease_expired");
        return { state: "uncertain", recorded: false };
      }
      return this.recordRemoteResult(client, row, result, at);
    });
  }

  async reconcileReceipt(tenantId: string, outboxId: string, result: AtendeLicenseResult, at: Date): Promise<AtendeLicenseDeliveryUpdate> {
    return this.transaction(tenantId, async client => {
      const row = await this.lockedOutbox(client, tenantId, outboxId);
      // Do not steal a currently live lease from an active worker. The exact
      // same durable command can be inspected after that lease is quarantined.
      if (row.state === "leased" && row.lease_until && row.lease_until.getTime() > at.getTime()) return { state: row.state, recorded: false };
      return this.recordRemoteResult(client, row, result, at);
    });
  }

  async retrySameCommand(context: TenantContext, input: AtendeLicenseIdentity & { outboxId: string }, at: Date): Promise<AtendeLicenseRetryResult> {
    return this.transaction(context.tenantId, async client => {
      const row = await this.lockedOutbox(client, context.tenantId, input.outboxId, input.productId);
      const identity = { outboxId: row.id, commandId: row.command_id, bodySha256: row.body_sha256 };
      if (row.state === "pending" && row.last_error === "manual_retry_requested" && row.receipt === null) {
        parseOutbox(row); return { ...identity, state: "pending", requeued: false };
      }
      assert(row.state === "uncertain" && row.receipt === null && row.last_error === "receipt_not_found" && !row.claim_token && !row.lease_until);
      try { await this.deliveryAuthority(client, row, at); }
      catch (error) {
        if (!(error instanceof AtendeLicenseSourceDenied) && !(error instanceof Error && error.name === "AtendeLicenseContractError")) throw error;
        await this.changeState(client, row, "needs_attention", at, "same_command_retry_source_invalid");
        await audit(client, context, "atende.license.same_command_retry.blocked", row.command_id);
        return { ...identity, state: "needs_attention", requeued: false };
      }
      // Explicit human recovery after authenticated NOT_FOUND. The immutable
      // original bytes, IDs, evidence, digest and attempt history stay intact.
      // NOT_FOUND is not evidence of no in-flight send; receiver inbox CAS must
      // make this exact command idempotent if the earlier send later commits.
      await this.changeState(client, row, "pending", at, "manual_retry_requested");
      await audit(client, context, "atende.license.same_command_retry.requested", row.command_id);
      return { ...identity, state: "pending", requeued: true };
    });
  }
}
