import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import {
  ATENDE_LICENSE_LEASE_MS, ATENDE_LICENSE_PROOF_TTL_MS, ATENDE_T12_SHA256, ATENDE_T12_VERSION,
  ATENDE_LICENSE_MAX_APPLY_ATTEMPTS, ATENDE_LICENSE_MAX_RECEIPT_ATTEMPTS, atendeLicenseBackoff,
  deny, nativeFingerprint, projectAtendePaidPeriod, validateNativeLicenseSource,
  type AtendeMappingInput, type AtendePrepareInput, type NativeLicenseSource,
} from "@/domain/billing/atende-native-license";
import {
  COMMAND_LICENSE_APPLY_SCHEMA, COMMAND_LICENSE_RENEW_SCHEMA, COMMAND_LICENSE_TRANSITION_SCHEMA, commandLicenseCanonicalJson, commandLicenseSha256, licenseId,
  parseCommandLicenseApplyBody, parseCommandLicenseMutationBody, parseCommandLicenseTransitionBody, sameCommandLicenseScope, type CommandLicenseApplyRequest, type CommandLicenseMutationRequest, type CommandLicenseResult,
  type CommandLicensePlanCode, type CommandLicenseKind, isCommandLicenseFenceRecord, type CommandLicenseFenceRecord,
} from "@/domain/integration/atendevendeia-license-contract";
import type { TenantContext } from "@/domain/security/tenant-context";
import { buildAtendeSuspension, type AtendeSuspensionInput, type AtendeSuspensionInvoice, type AtendeSuspensionObservation, type AtendeSuspensionPolicy, type AtendeSuspendDueInput, type AtendeSuspendPolicyInput, type AtendeRetireSuspensionInput } from "@/domain/billing/atende-native-suspension";
import { fmLocalCivilDate, scheduleVendeDelinquency, type FmApprovedBusinessCalendar } from "@/domain/billing/vende-commercial-policy-v1";
import { buildAtendeMigration,freezeAtendeMigration,type AtendeMigrationInvoice,type AtendeMigrationObservation, type AtendeMigrationInput, type AtendeMigrationOffer, type AtendeMigrationPolicy, type AtendeMigrationPolicyInput, type AtendeMigrationTerms,type AtendeMigrationRetireInput,type AtendeMigrationReplaceInput } from "@/domain/billing/atende-native-migration";
import { buildRestoration,freezeRestoration,type RestorationAction,type RestorationInput,type RestorationPolicyInput,type RestorationPolicy,type RestorationTerms,type RestorationPredecessor,type RestorationObservation,type RestorationInvoice,type RestorationRetireInput } from "@/domain/billing/atende-native-restoration";
import { parseLifecycleJob,lifecycleJobBackoff,lifecycleRecoveryUuid,ATENDE_LIFECYCLE_JOB_LEASE_MS,ATENDE_LIFECYCLE_JOB_MAX_ATTEMPTS,ATENDE_LIFECYCLE_JOB_MAX_WINDOW_MS,type LifecycleJobInput,type LifecycleJobCancel } from "@/domain/billing/atende-native-lifecycle-job";
import { buildAtendeCancellation, type AtendeCancellationInput, type AtendeCancellationPolicy, type AtendeCancellationPolicyInput } from "@/domain/billing/atende-native-lifecycle";

export interface AtendeCanonical {
  tenant_id: string; product_id: string; product_slug: string; product_status: string;
  invoice_id: string; invoice_status: string; invoice_amount: string; currency: string; invoice_period_end: Date | null;
  invoice_created_at: Date; subscription_id: string; subscription_status: string; customer_id: string;
  provider_customer_ref: string;
  customer_binding_id: string; local_tenant_id: string; plan_id: string; plan_code: string; plan_name: string;
  plan_amount: string; plan_currency: string; plan_interval: string; plan_status: string;
  gateway_account_id: string; gateway_provider: string; gateway_environment: "sandbox" | "production";
  gateway_status: string; gateway_secret_ref: string; route_status: string; route_gateway_id: string;
  payment_id: string; payment_status: string; payment_gateway_id: string; source: NativeLicenseSource;
}
interface MappingRow {
  id: string; tenant_id: string; product_id: string; plan_id: string; plan_code: string;
  mapping_revision: number; commercial_plan_revision: number; local_plan_code: CommandLicensePlanCode;
  catalog_version: string; catalog_sha256: string; amount_minor: string; currency: string;
  interval: string; plan_name: string; source_ref: string; created_at: Date;
}
interface BindingRow {
  id: string; tenant_id: string; product_id: string; source_id: string; customer_id: string;
  customer_binding_id: string; subscription_id: string; local_tenant_id: string; mapping_id: string;
  last_revision: number; projection_sha256: string | null; period_start: Date | null; period_end: Date | null;
  review_required: string | null; lifecycle_status: "ACTIVE" | "CANCELLED" | "PAST_DUE";
}
interface SuspendPolicyRow {
  policy_id:string; version:number; enabled:boolean; approval_reference:string;
  calendar:FmApprovedBusinessCalendar; calendar_sha256:string;
}
interface SuspendDueRow { invoice_id:string; version:number; due_date:string; approval_reference:string }
interface DecisionTerms extends AtendePrepareInput {
  expectedRevision: number; projectionStart: string; projectionEnd: string;
  expectedFingerprint: string | null;
}
interface DecisionBase {
  id: string; tenant_id: string; product_id: string; license_id: string;
  operation_id: string; command_id: string; input_hash: string; source_snapshot_hash: string;
  canonical_snapshot_hash: string | null; proof_state: string; proof_outcome: string | null;
  proof_claim: string | null; proof_claimed_at: Date | null; verified_at: Date | null;
  proof_revision: number;
}
interface GrantDecisionRow extends DecisionBase { operation_kind: "GRANT"; invoice_id: string; terms: DecisionTerms }
interface CancellationDecisionRow extends DecisionBase { operation_kind: "CANCEL"; invoice_id: null; terms: AtendeCancellationInput }
interface SuspensionDecisionRow extends DecisionBase { operation_kind:"SUSPEND"; invoice_id:string; terms:AtendeSuspensionInput }
interface MigrationPolicyRow extends AtendeCancellationPolicy {source_mapping_id:string;target_mapping_id:string;target_offer_sha256:string}
interface MigrationDecisionRow extends DecisionBase {operation_kind:"MIGRATE_PLAN";invoice_id:string;terms:AtendeMigrationTerms}
type RestorationDecisionRow = (DecisionBase & {operation_kind:"REACTIVATE";invoice_id:string;terms:RestorationTerms}) | (DecisionBase & {operation_kind:"REFUND_REVOKE";invoice_id:string;terms:RestorationTerms});
type DecisionRow = GrantDecisionRow | CancellationDecisionRow | SuspensionDecisionRow | MigrationDecisionRow | RestorationDecisionRow;
export interface RestorationClaim {claim:string;decision:RestorationDecisionRow;canonical:AtendeCanonical;snapshotHash:string}
type RestorationResult={decisionId:string;commandId:string|null;state:string};
type RestorationAdmission={claim:RestorationClaim;result?:never}|{claim?:never;result:RestorationResult};
export interface AtendeSuspendClaim { claim:string; decision:SuspensionDecisionRow; canonical:AtendeCanonical; dueDate:string; snapshotHash:string }
type AtendeSuspendAdmission = {state:string;decisionId:string;commandId:string|null};
type AtendeSuspendClaimResult = {claim:AtendeSuspendClaim;result?:never}|{claim?:never;result:AtendeSuspendAdmission};
export interface AtendeOutboxRow {
  id: string; tenant_id: string; product_id: string; license_id: string; decision_id: string; invoice_id: string | null; operation_kind: "GRANT" | "CANCEL" | "SUSPEND" | "MIGRATE_PLAN" | RestorationAction;
  revision: number; body: string; body_sha256: string; state: string; claim_token: string | null;
  lease_until: Date | null; attempts: number; receipt: CommandLicenseResult["receipt"];
  current_projection: CommandLicenseResult["current"] | null; review_required: string | null;
  fence_attempts:number; next_fence_at:Date|null; fence:CommandLicenseFenceRecord|null;
  apply_attempts: number; readback_attempts: number; next_apply_at: Date | null; next_receipt_at: Date | null;
  last_not_found_at: Date | null; last_not_found_current: CommandLicenseResult["current"] | null;
  last_not_found_proof_revision: number | null;
}
export interface AtendeMigrationClaim { claim:string;decision:MigrationDecisionRow;canonical:AtendeCanonical;snapshotHash:string }
type AtendeMigrationResult={decisionId:string;commandId:string|null;state:string};
type AtendeMigrationAdmission={claim:AtendeMigrationClaim;result?:never}|{claim?:never;result:AtendeMigrationResult};
export interface LifecycleJobRow {
 id:string;tenant_id:string;product_id:string;license_id:string;actor_id:string;input:LifecycleJobInput;input_sha256:string;
 run_at:Date;expires_at:Date;next_at:Date;state:string;attempts:number;claim_token:string|null;lease_until:Date|null;command_id:string|null;last_error:string|null;
}
export interface AtendeProofClaim {
  claim: string; decision: GrantDecisionRow; canonical: AtendeCanonical; snapshotHash: string; renewalRecoveryJobId?:string;
}
export interface AtendeDeliveryClaim {
  outbox: AtendeOutboxRow; apply: CommandLicenseMutationRequest; source: NativeLicenseSource;
  claim: string; kind: CommandLicenseKind;
}
export interface AtendeLicenseOptions {
  plans: { id: string; planCode: string; name: string; amountMinor: string; currency: string; interval: string; status: string }[];
  invoices: { id: string; customerId: string; customerReference: string; subscriptionId: string; planCode: string;
    amountMinor: string; currency: string; status: string; periodEnd: Date | null; provider: string;
    gatewayAccountId: string; paymentStatus: string; providerCustomerRef: string | null; decisionId: string | null }[];
  sources: { id: string; name: string; origin: string }[];
  truncated: { plans: boolean; invoices: boolean; sources: boolean };
}
export interface AtendeLicenseReceiverHandoff {
  readonly scope: CommandLicenseApplyRequest["scope"];
  readonly licenseId: string;
  readonly planBinding: CommandLicenseApplyRequest["plan_binding"];
  readonly expectedProjectionSha256: string | null;
  readonly adoptionReference: CommandLicenseApplyRequest["adoption_reference"];
}

const iso = (value: Date | null) => value?.toISOString() ?? null;
function financialFingerprint(canonical: AtendeCanonical): string {
  return nativeFingerprint({ ...canonical, invoice_created_at: iso(canonical.invoice_created_at),
    invoice_period_end: iso(canonical.invoice_period_end) });
}
function frozenMapping(c: AtendeCanonical, m: MappingRow): void {
  if (m.tenant_id !== c.tenant_id || m.product_id !== c.product_id || m.plan_id !== c.plan_id ||
    m.plan_code !== c.plan_code || m.amount_minor !== c.plan_amount || c.invoice_amount !== m.amount_minor ||
    m.currency !== "BRL" || c.currency !== "BRL" || c.plan_currency !== "BRL" ||
    m.interval !== c.plan_interval || m.plan_name !== c.plan_name || c.plan_status !== "active" ||
    m.catalog_version !== ATENDE_T12_VERSION || m.catalog_sha256 !== ATENDE_T12_SHA256 ||
    m.created_at > c.invoice_created_at) deny("immutable_offer_mismatch");
}
function canonicalAuthority(c: AtendeCanonical, paid: boolean, historical = false): void {
  if (c.product_slug !== "atendevendeia" || c.product_status !== "active" || !licenseId(c.tenant_id) ||
    !licenseId(c.local_tenant_id)) deny("canonical_scope_denied");
  validateNativeLicenseSource(c.source);
  if (historical) return;
  if (!/^cus_[A-Za-z0-9_-]{1,128}$/.test(c.provider_customer_ref)) deny("canonical_payer_missing");
  if (c.gateway_status !== "enabled" || c.route_status !== "enabled" ||
    c.route_gateway_id !== c.gateway_account_id || c.payment_gateway_id !== c.gateway_account_id ||
    !["pending", "active"].includes(c.subscription_status) || c.gateway_provider !== "asaas" ||
    c.gateway_environment !== "production") deny("canonical_scope_denied");
  if (paid && (c.invoice_status !== "paid" || c.payment_status !== "received")) deny("canonical_payment_not_settled");
}

/** Every financial/projection transition and its audit share a PostgreSQL transaction.
 * Network I/O never holds these locks. A lease token fences all post-I/O writes. */
export class PostgresAtendeLicenseRepository {
  constructor(private readonly pool: Pool) {}
  private async tx<T>(work: (tx: PoolClient) => Promise<T>): Promise<T> {
    const tx = await this.pool.connect();
    try { await tx.query("BEGIN"); const result = await work(tx); await tx.query("COMMIT"); return result; }
    catch (error) { await tx.query("ROLLBACK"); throw error; }
    finally { tx.release(); }
  }
  private async audit(tx: PoolClient, context: TenantContext, action: string, id: string): Promise<void> {
    await tx.query("INSERT INTO fmcc_billing_audit_event(tenant_id,actor_id,action,subject_id,correlation_id) VALUES ($1,$2,$3,$4,$5)",
      [context.tenantId, context.userId, `atende.license.${action}`, id, context.correlationId]);
  }
  private async evidenceAudit(tx: PoolClient, context: TenantContext, claim: AtendeProofClaim, outcome: string, now: Date): Promise<void> {
    // Append-only evidence in the existing FM audit store. No bearer keys, payer
    // identity or raw provider payload is written to the ledger.
    await tx.query(`INSERT INTO fmcc_audit_event(id,tenant_id,actor_id,actor_type,action,resource_type,resource_id,result,correlation_id,metadata,occurred_at)
      VALUES($1,$2,$3,'user','atende.license.canonical_settlement_observed','atende_license_decision',$4,$5,$6,$7,$8)`,
      [claim.claim, context.tenantId, context.userId, claim.decision.id, outcome === "settled_verified" ? "success" : "failure",
        context.correlationId, { productId: claim.decision.product_id, invoiceId: claim.decision.invoice_id,
          commandId: claim.decision.command_id, snapshotSha256: claim.snapshotHash, outcome, verifiedAt: now.toISOString() }, now]);
  }
  private async lock(tx: PoolClient, tenant: string, product: string): Promise<void> {
    // Deliberately bounded per-product serialization: no cross-tenant lock or external I/O.
    await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`fmcc.atende.license.v1:${tenant}:${product}`]);
  }
  private async canonical(tx: PoolClient, tenant: string, product: string, invoice: string, source: string): Promise<AtendeCanonical> {
    const result = await tx.query<AtendeCanonical>(`SELECT i.tenant_id,i.product_id,p.slug product_slug,p.status product_status,
      i.id invoice_id,i.status invoice_status,i.amount_minor::text invoice_amount,i.currency,i.period_end invoice_period_end,
      i.created_at invoice_created_at,s.id subscription_id,s.status subscription_status,i.customer_id,
      c.external_customer_id provider_customer_ref,
      cb.id customer_binding_id,cb.external_tenant_id local_tenant_id,pl.id plan_id,pl.plan_code,pl.name plan_name,
      pl.amount_minor::text plan_amount,pl.currency plan_currency,pl.interval plan_interval,pl.status plan_status,
      g.id gateway_account_id,g.provider gateway_provider,g.environment gateway_environment,g.status gateway_status,
      g.secret_ref gateway_secret_ref,r.status route_status,r.gateway_account_id route_gateway_id,
      pay.external_payment_id payment_id,pay.status payment_status,pay.gateway_account_id payment_gateway_id,
      jsonb_build_object('id',src.id,'tenant_id',src.tenant_id,'product_id',src.product_id,'source_type',src.source_type,
        'authoritative_domain',src.authoritative_domain,'sync_mode',src.sync_mode,'secret_ref',src.secret_ref,
        'mapping_version',src.mapping_version,'status',src.status,'config',src.config) source
      FROM fmcc_billing_invoice i
      JOIN fmcc_product_definition p ON p.tenant_id=i.tenant_id AND p.id=i.product_id
      JOIN fmcc_billing_subscription s ON s.tenant_id=i.tenant_id AND s.id=i.subscription_id AND s.product_id=i.product_id AND s.customer_id=i.customer_id
      JOIN fmcc_billing_customer c ON c.tenant_id=i.tenant_id AND c.id=i.customer_id
      JOIN fmcc_billing_customer_binding cb ON cb.tenant_id=i.tenant_id AND cb.product_id=i.product_id AND cb.customer_id=i.customer_id
      LEFT JOIN LATERAL (
        SELECT CASE WHEN d.operation_kind='MIGRATE_PLAN' THEN d.terms#>>'{target,planBinding,mapping_id}' WHEN d.operation_kind='REACTIVATE' THEN d.terms#>>'{snapshot,planBinding,mapping_id}' ELSE d.terms->>'mappingId' END AS mapping_id
        FROM fmcc_atende_native_license_decision d WHERE d.tenant_id=i.tenant_id AND d.product_id=i.product_id AND d.invoice_id=i.id
          AND d.operation_kind IN ('GRANT','MIGRATE_PLAN','REACTIVATE')
        ORDER BY (d.proof_state='superseded'),d.created_at DESC,d.id DESC LIMIT 1
      ) frozen ON true
      JOIN fmcc_atende_native_license_mapping approved ON approved.tenant_id=i.tenant_id AND approved.product_id=i.product_id
        AND approved.created_at<=i.created_at AND (CASE WHEN frozen.mapping_id IS NULL THEN approved.plan_code=s.plan_code ELSE approved.id::text=frozen.mapping_id END)
      JOIN fmcc_billing_product_plan pl ON pl.tenant_id=i.tenant_id AND pl.product_id=i.product_id AND pl.id=approved.plan_id AND pl.plan_code=approved.plan_code
      JOIN fmcc_billing_gateway_account g ON g.tenant_id=i.tenant_id AND g.id=i.gateway_account_id
      JOIN fmcc_billing_product_route r ON r.tenant_id=i.tenant_id AND r.product_id=i.product_id
      JOIN fmcc_billing_provider_payment pay ON pay.tenant_id=i.tenant_id AND pay.invoice_id=i.id
      JOIN fmcc_source_definition src ON src.tenant_id=i.tenant_id AND src.product_id=i.product_id AND src.id=$4
      WHERE i.tenant_id=$1 AND i.product_id=$2 AND i.id=$3
      FOR UPDATE OF i,s,c,cb,pl,g,r,pay,p,src`, [tenant, product, invoice, source]);
    if (result.rows.length !== 1) deny("canonical_scope_denied");
    return result.rows[0];
  }
  private async mapping(tx: PoolClient, tenant: string, product: string, id: string): Promise<MappingRow> {
    const row = (await tx.query<MappingRow>("SELECT * FROM fmcc_atende_native_license_mapping WHERE tenant_id=$1 AND product_id=$2 AND id=$3", [tenant, product, id])).rows[0];
    if (!row) deny("mapping_missing"); return row;
  }
  private async binding(tx: PoolClient, tenant: string, product: string, id: string): Promise<BindingRow> {
    const row = (await tx.query<BindingRow>("SELECT * FROM fmcc_atende_native_license_binding WHERE tenant_id=$1 AND product_id=$2 AND id=$3 FOR UPDATE", [tenant, product, id])).rows[0];
    if (!row) deny("binding_missing"); return row;
  }
  private async decision(tx: PoolClient, tenant: string, product: string, id: string): Promise<DecisionRow> {
    const row = (await tx.query<DecisionRow>("SELECT * FROM fmcc_atende_native_license_decision WHERE tenant_id=$1 AND product_id=$2 AND id=$3 FOR UPDATE", [tenant, product, id])).rows[0];
    if (!row) deny("decision_missing"); return row;
  }
  private decisionScope(c: AtendeCanonical, d: GrantDecisionRow, b: BindingRow): void {
    if (nativeFingerprint(c.source) !== d.source_snapshot_hash || b.source_id !== c.source.id ||
      b.customer_id !== c.customer_id || b.customer_binding_id !== c.customer_binding_id ||
      b.subscription_id !== c.subscription_id || b.local_tenant_id !== c.local_tenant_id ||
      d.terms.providerCustomerRef !== c.provider_customer_ref ||
      (d.terms.lifecycleOperation === "RENEW" && c.invoice_period_end === null) ||
      (c.invoice_period_end !== null && c.invoice_period_end.toISOString() !== d.terms.periodEnd)) deny("decision_scope_changed");
  }
  private async cancellationPolicy(tx: PoolClient, tenant: string, product: string, license: string) {
    return (await tx.query<AtendeCancellationPolicy>(`SELECT policy_id,version,enabled,approval_reference FROM fmcc_atende_native_lifecycle_policy
      WHERE tenant_id=$1 AND product_id=$2 AND license_id=$3 ORDER BY version DESC LIMIT 1`, [tenant, product, license])).rows[0] ?? null;
  }
  private async cancellationScope(tx: PoolClient, b: BindingRow, mutation: boolean) {
    const c = (await tx.query<{ source: NativeLicenseSource; subscription_status: string; plan_code: string; paid_through: Date | null }>(`
      SELECT s.status subscription_status,s.plan_code,s.paid_through,
        jsonb_build_object('id',src.id,'tenant_id',src.tenant_id,'product_id',src.product_id,'source_type',src.source_type,
        'authoritative_domain',src.authoritative_domain,'sync_mode',src.sync_mode,'secret_ref',src.secret_ref,
        'mapping_version',src.mapping_version,'status',src.status,'config',src.config) source
      FROM fmcc_billing_subscription s JOIN fmcc_product_definition p ON p.tenant_id=s.tenant_id AND p.id=s.product_id
      JOIN fmcc_billing_customer_binding cb ON cb.tenant_id=s.tenant_id AND cb.product_id=s.product_id AND cb.customer_id=s.customer_id
      JOIN fmcc_source_definition src ON src.tenant_id=s.tenant_id AND src.product_id=s.product_id AND src.id=$7
      WHERE s.tenant_id=$1 AND s.product_id=$2 AND s.id=$3 AND s.customer_id=$4 AND cb.id=$5 AND cb.external_tenant_id=$6
        AND p.slug='atendevendeia' AND p.status='active'
      FOR UPDATE OF s,p,cb,src`, [b.tenant_id,b.product_id,b.subscription_id,b.customer_id,b.customer_binding_id,b.local_tenant_id,b.source_id])).rows[0];
    if (!c) deny("canonical_scope_denied");
    validateNativeLicenseSource(c.source);
    const m=await this.mapping(tx,b.tenant_id,b.product_id,b.mapping_id);
    if (c.plan_code!==m.plan_code) deny("scope_changed");
    if (mutation) {
      if (!["active","past_due"].includes(c.subscription_status) || b.lifecycle_status!=="ACTIVE" ||
        !b.period_end || (c.paid_through && c.paid_through>b.period_end)) deny("cancellation_predecessor_invalid");
      // Never cancel a later paid or outstanding contract silently.
      const conflict=await tx.query(`SELECT 1 FROM fmcc_billing_invoice
        WHERE tenant_id=$1 AND product_id=$2 AND subscription_id=$3 AND
          (status='pending' OR period_end>$4 OR (status NOT IN ('cancelled','canceled','refunded') AND NOT EXISTS (
            SELECT 1 FROM fmcc_atende_native_license_decision d WHERE d.tenant_id=fmcc_billing_invoice.tenant_id
              AND d.product_id=fmcc_billing_invoice.product_id AND d.invoice_id=fmcc_billing_invoice.id AND d.operation_kind IN ('GRANT','MIGRATE_PLAN','REACTIVATE')
          ))) LIMIT 1`,[b.tenant_id,b.product_id,b.subscription_id,b.period_end]);
      if(conflict.rowCount)deny("cancellation_invoice_conflict");
    }
    const scope = {command_tenant_id:b.tenant_id,command_product_id:b.product_id,command_source_id:b.source_id,
      command_customer_id:b.customer_id,customer_binding_id:b.customer_binding_id,command_subscription_id:b.subscription_id,local_tenant_id:b.local_tenant_id};
    const planBinding = {mapping_id:m.id,mapping_revision:m.mapping_revision,commercial_plan_code:m.plan_code,
      commercial_plan_revision:m.commercial_plan_revision,local_plan_code:m.local_plan_code,catalog_version:m.catalog_version,catalog_sha256:m.catalog_sha256};
    const snapshot = {scope,licenseId:b.id,revision:b.last_revision,projectionHash:b.projection_sha256,planBinding,
      periodStart:iso(b.period_start),periodEnd:iso(b.period_end),status:b.lifecycle_status,reviewRequired:b.review_required};
    return {c,snapshot};
  }
  private async suspendPolicy(tx:PoolClient,tenant:string,product:string,license:string) {
    return (await tx.query<SuspendPolicyRow>(`SELECT policy_id,version,enabled,approval_reference,calendar,calendar_sha256
      FROM fmcc_atende_native_suspend_policy WHERE tenant_id=$1 AND product_id=$2 AND license_id=$3 ORDER BY version DESC LIMIT 1`,
      [tenant,product,license])).rows[0]??null;
  }
  private async suspendDue(tx:PoolClient,tenant:string,product:string,license:string,invoice:string) {
    return (await tx.query<SuspendDueRow>(`SELECT invoice_id,version,due_date::text,approval_reference FROM fmcc_atende_native_suspend_due
      WHERE tenant_id=$1 AND product_id=$2 AND license_id=$3 AND invoice_id=$4 ORDER BY version DESC LIMIT 1`,
      [tenant,product,license,invoice])).rows[0]??null;
  }
  async publishSuspendPolicy(context:TenantContext,productId:string,input:AtendeSuspendPolicyInput) {
    return this.tx(async tx=>{
      await this.lock(tx,context.tenantId,productId);
      const b=await this.binding(tx,context.tenantId,productId,input.licenseId);
      await this.cancellationScope(tx,b,false);
      if(b.last_revision<1||b.lifecycle_status!=="ACTIVE"||b.review_required)deny("suspension_predecessor_invalid");
      const prior=await this.suspendPolicy(tx,context.tenantId,productId,b.id), hash=nativeFingerprint(input.calendar);
      if(prior&&prior.policy_id!==input.policyId)deny("suspension_policy_conflict");
      if(prior?.version===input.expectedVersion+1&&prior.enabled===input.enabled&&
        prior.approval_reference===input.approvalReference&&prior.calendar_sha256===hash)return prior;
      if((prior?.version??0)!==input.expectedVersion)deny("suspension_policy_conflict");
      const conflictingCalendar=await tx.query(`SELECT 1 FROM fmcc_atende_native_suspend_policy WHERE tenant_id=$1 AND product_id=$2
        AND calendar->>'revision'=$3 AND calendar_sha256<>$4 LIMIT 1`,[context.tenantId,productId,input.calendar.revision,hash]);
      if(conflictingCalendar.rowCount)deny("suspension_calendar_conflict");
      const row=(await tx.query<SuspendPolicyRow>(`INSERT INTO fmcc_atende_native_suspend_policy
        (tenant_id,product_id,license_id,policy_id,version,enabled,approval_reference,actor_id,calendar,calendar_sha256)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING policy_id,version,enabled,approval_reference,calendar,calendar_sha256`,
        [context.tenantId,productId,b.id,input.policyId,input.expectedVersion+1,input.enabled,input.approvalReference,
          context.userId,input.calendar,hash])).rows[0];
      await this.audit(tx,context,"suspension_policy_published",b.id);return row;
    });
  }
  async publishSuspendDue(context:TenantContext,productId:string,input:AtendeSuspendDueInput) {
    return this.tx(async tx=>{
      await this.lock(tx,context.tenantId,productId);
      const b=await this.binding(tx,context.tenantId,productId,input.licenseId);
      await this.cancellationScope(tx,b,false);
      const c=await this.canonical(tx,context.tenantId,productId,input.invoiceId,b.source_id);
      canonicalAuthority({...c,subscription_status:c.subscription_status==="past_due"?"active":c.subscription_status},false);
      frozenMapping(c,await this.mapping(tx,context.tenantId,productId,b.mapping_id));
      if(b.last_revision<1||b.lifecycle_status!=="ACTIVE"||b.review_required||b.customer_id!==c.customer_id||
        b.subscription_id!==c.subscription_id||b.customer_binding_id!==c.customer_binding_id||b.local_tenant_id!==c.local_tenant_id||
        c.invoice_status!=="pending"||!["pending","PENDING","OVERDUE"].includes(c.payment_status)||!["active","past_due"].includes(c.subscription_status)||!b.period_end||
        !c.invoice_period_end||c.invoice_period_end<=b.period_end)deny("suspension_invoice_denied");
      const prior=await this.suspendDue(tx,context.tenantId,productId,b.id,input.invoiceId);
      if(prior?.version===input.expectedVersion+1&&prior.due_date===input.dueDate&&prior.approval_reference===input.approvalReference)return prior;
      if((prior?.version??0)!==input.expectedVersion)deny("suspension_due_conflict");
      const row=(await tx.query<SuspendDueRow>(`INSERT INTO fmcc_atende_native_suspend_due
        (tenant_id,product_id,license_id,invoice_id,version,due_date,approval_reference,actor_id)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING invoice_id,version,due_date::text,approval_reference`,
        [context.tenantId,productId,b.id,input.invoiceId,input.expectedVersion+1,input.dueDate,input.approvalReference,context.userId])).rows[0];
      await this.audit(tx,context,"suspension_due_published",input.invoiceId);return row;
    });
  }
  async publishCancellationPolicy(context: TenantContext, productId: string, input: AtendeCancellationPolicyInput) {
    return this.tx(async tx=>{
      await this.lock(tx,context.tenantId,productId);
      const b=await this.binding(tx,context.tenantId,productId,input.licenseId);
      await this.cancellationScope(tx,b,false);
      if(b.last_revision<1||b.lifecycle_status!=="ACTIVE"||b.review_required)deny("cancellation_predecessor_invalid");
      const prior=await this.cancellationPolicy(tx,context.tenantId,productId,b.id);
      if(prior && prior.policy_id!==input.policyId)deny("lifecycle_policy_conflict");
      if(prior?.version===input.expectedVersion+1 && prior.enabled===input.enabled && prior.approval_reference===input.approvalReference)return prior;
      if((prior?.version??0)!==input.expectedVersion)deny("lifecycle_policy_conflict");
      // A policy revision is immutable. Disabling creates a new version; it never edits history.
      const policy=(await tx.query<AtendeCancellationPolicy>(`INSERT INTO fmcc_atende_native_lifecycle_policy
        (tenant_id,product_id,license_id,policy_id,version,enabled,approval_reference,actor_id)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING policy_id,version,enabled,approval_reference`,
        [context.tenantId,productId,b.id,input.policyId,input.expectedVersion+1,input.enabled,input.approvalReference,context.userId])).rows[0];
      await this.audit(tx,context,"cancellation_policy_published",b.id);return policy;
    });
  }
  async scheduleCancellation(context: TenantContext,productId: string,input: AtendeCancellationInput,now: Date) {
    return this.tx(async tx=>{
      await this.lock(tx,context.tenantId,productId);
      const hash=nativeFingerprint(input);
      const replay=(await tx.query<DecisionRow>(`SELECT * FROM fmcc_atende_native_license_decision
        WHERE tenant_id=$1 AND operation_id=$2 FOR UPDATE`,[context.tenantId,input.operationId])).rows[0];
      if(replay){
        if(replay.product_id!==productId||replay.operation_kind!=="CANCEL"||replay.input_hash!==hash)deny("operation_conflict");
        return {decisionId:replay.id,commandId:replay.command_id};
      }
      const b=await this.binding(tx,context.tenantId,productId,input.licenseId);
      const {c,snapshot}=await this.cancellationScope(tx,b,true);
      const policy=await this.cancellationPolicy(tx,context.tenantId,productId,b.id);
      const predecessor=(await tx.query<AtendeOutboxRow>(`SELECT * FROM fmcc_atende_native_license_outbox
        WHERE tenant_id=$1 AND product_id=$2 AND license_id=$3 AND revision=$4 AND state<>'superseded' FOR UPDATE`,[context.tenantId,productId,b.id,b.last_revision])).rows[0];
      if(!predecessor||predecessor.state!=="delivered"||predecessor.review_required||
        predecessor.receipt?.projection_sha256!==b.projection_sha256)deny("cancellation_predecessor_invalid");
      const unresolved=await tx.query(`SELECT 1 FROM fmcc_atende_native_license_decision d
        LEFT JOIN fmcc_atende_native_license_outbox o ON o.tenant_id=d.tenant_id AND o.id=d.command_id
        WHERE d.tenant_id=$1 AND d.license_id=$2 AND (o.id IS NULL OR o.state<>'delivered' OR o.review_required IS NOT NULL) AND NOT ((d.operation_kind='SUSPEND' AND (d.proof_state='superseded' OR (d.proof_state='needs_attention' AND o.id IS NULL))) OR (d.operation_kind IN ('MIGRATE_PLAN','REACTIVATE','REFUND_REVOKE') AND d.proof_state='superseded' AND EXISTS (SELECT 1 FROM fmcc_atende_native_license_decision replacement WHERE replacement.tenant_id=d.tenant_id AND replacement.product_id=d.product_id AND replacement.license_id=d.license_id AND replacement.invoice_id=d.invoice_id AND replacement.operation_kind=d.operation_kind AND replacement.proof_state<>'superseded'))) LIMIT 1`,[context.tenantId,b.id]);
      if(unresolved.rowCount)deny("prior_command_unresolved");
      const ids={decisionId:randomUUID(),commandId:randomUUID()};
      const request=buildAtendeCancellation(input,policy,snapshot,ids);
      const body=commandLicenseCanonicalJson(request);
      const contractHash=nativeFingerprint({scope:snapshot.scope,plan:snapshot.planBinding,periodStart:snapshot.periodStart,
        periodEnd:snapshot.periodEnd,policy,subscriptionStatus:c.subscription_status,paidThrough:iso(c.paid_through)});
      await tx.query(`INSERT INTO fmcc_atende_native_license_decision
        (id,tenant_id,product_id,license_id,operation_kind,operation_id,command_id,input_hash,terms,source_snapshot_hash,
          canonical_snapshot_hash,proof_state,proof_outcome,verified_at,proof_revision,actor_id)
        VALUES($1,$2,$3,$4,'CANCEL',$5,$6,$7,$8,$9,$10,'verified','contractual_authorized',$11,1,$12)`,
        [ids.decisionId,context.tenantId,productId,b.id,input.operationId,ids.commandId,hash,input,nativeFingerprint(c.source),contractHash,now,context.userId]);
      await tx.query(`INSERT INTO fmcc_atende_native_license_outbox
        (id,tenant_id,product_id,license_id,decision_id,operation_kind,revision,body,body_sha256,next_apply_at)
        VALUES($1,$2,$3,$4,$5,'CANCEL',$6,$7,$8,$9)`,
        [ids.commandId,context.tenantId,productId,b.id,ids.decisionId,request.revision,body,commandLicenseSha256(body),new Date(request.effective_at)]);
      await this.audit(tx,context,"cancellation_scheduled",ids.commandId);return ids;
    });
  }
  private async cancellationAuthority(tx:PoolClient,context:TenantContext,o:AtendeOutboxRow,d:CancellationDecisionRow,now:Date,mutation:boolean) {
    const b=await this.binding(tx,context.tenantId,o.product_id,o.license_id);
    const {c,snapshot}=await this.cancellationScope(tx,b,mutation);
    const request=parseCommandLicenseTransitionBody(Buffer.from(o.body));
    if(o.operation_kind!=="CANCEL"||request.action!=="CANCEL"||o.invoice_id!==null||request.decision_id!==d.id||
      request.command_id!==o.id||request.license_id!==b.id||request.revision!==o.revision||
      !sameCommandLicenseScope(request.scope,snapshot.scope)||nativeFingerprint(c.source)!==d.source_snapshot_hash||
      nativeFingerprint(d.terms)!==d.input_hash||commandLicenseSha256(o.body)!==o.body_sha256)deny("scope_changed");
    if(mutation){
      if(request.effective_at>now.toISOString())deny("transition_not_due");
      const policy=await this.cancellationPolicy(tx,context.tenantId,o.product_id,b.id);
      const expected=buildAtendeCancellation(d.terms,policy,snapshot,{commandId:o.id,decisionId:d.id});
      const contractHash=nativeFingerprint({scope:snapshot.scope,plan:snapshot.planBinding,periodStart:snapshot.periodStart,
        periodEnd:snapshot.periodEnd,policy,subscriptionStatus:c.subscription_status,paidThrough:iso(c.paid_through)});
      if(d.proof_state!=="verified"||d.proof_outcome!=="contractual_authorized"||contractHash!==d.canonical_snapshot_hash||
        commandLicenseCanonicalJson(expected)!==o.body)deny("cancellation_authority_changed");
    }
    return {source:c.source,b,request,subscriptionStatus:c.subscription_status};
  }

  private async suspensionContext(tx:PoolClient,context:TenantContext,productId:string,input:AtendeSuspensionInput,now:Date) {
    const b=await this.binding(tx,context.tenantId,productId,input.licenseId);
    const {c:contract,snapshot}=await this.cancellationScope(tx,b,false);
    const c=await this.canonical(tx,context.tenantId,productId,input.invoiceId,b.source_id);
    canonicalAuthority({...c,subscription_status:c.subscription_status==="past_due"?"active":c.subscription_status},false);
    frozenMapping(c,await this.mapping(tx,context.tenantId,productId,b.mapping_id));
    if(b.customer_id!==c.customer_id||b.subscription_id!==c.subscription_id||b.customer_binding_id!==c.customer_binding_id||
      b.local_tenant_id!==c.local_tenant_id||b.lifecycle_status!=="ACTIVE"||b.review_required||b.last_revision!==input.expectedRevision||
      !b.period_end||!b.period_start||!b.projection_sha256||!c.invoice_period_end||c.invoice_period_end<=b.period_end||
      c.invoice_status!=="pending"||!["pending","PENDING","OVERDUE"].includes(c.payment_status)||
      !["active","past_due"].includes(c.subscription_status)||(contract.paid_through&&contract.paid_through>b.period_end))
      deny("suspension_invoice_denied");
    const p=await this.suspendPolicy(tx,context.tenantId,productId,b.id);
    const due=await this.suspendDue(tx,context.tenantId,productId,b.id,input.invoiceId);
    if(!p||!p.enabled||p.policy_id!==input.policyId||p.version!==input.policyVersion||!due||
      nativeFingerprint(p.calendar)!==p.calendar_sha256)deny("suspension_policy_denied",403);
    const schedule=scheduleVendeDelinquency(due.due_date,p.calendar);
    if(fmLocalCivilDate(now)<schedule.earliestSuspensionDate||now<b.period_end)deny("suspension_not_due");
    const conflict=await tx.query(`SELECT 1 FROM fmcc_billing_invoice i WHERE tenant_id=$1 AND product_id=$2 AND subscription_id=$3
      AND id<>$4 AND (status='pending' OR period_end>$5 OR (status NOT IN ('cancelled','canceled','refunded') AND NOT EXISTS (
        SELECT 1 FROM fmcc_atende_native_license_decision d WHERE d.tenant_id=i.tenant_id AND d.product_id=i.product_id
          AND d.invoice_id=i.id AND d.operation_kind IN ('GRANT','MIGRATE_PLAN','REACTIVATE') AND d.proof_state<>'superseded'
      ))) LIMIT 1`,[context.tenantId,productId,b.subscription_id,input.invoiceId,b.period_end]);
    if(conflict.rowCount)deny("suspension_invoice_conflict");
    const predecessor=(await tx.query<AtendeOutboxRow>(`SELECT * FROM fmcc_atende_native_license_outbox
      WHERE tenant_id=$1 AND product_id=$2 AND license_id=$3 AND revision=$4 AND state<>'superseded' FOR UPDATE`,
      [context.tenantId,productId,b.id,b.last_revision])).rows[0];
    if(!predecessor||!["GRANT","MIGRATE_PLAN","REACTIVATE"].includes(predecessor.operation_kind)||predecessor.state!=="delivered"||predecessor.review_required||
      predecessor.receipt?.projection_sha256!==b.projection_sha256||!await this.settlementUnchanged(tx,context,predecessor,now,true))
      deny("suspension_predecessor_invalid");
    const invoice:AtendeSuspensionInvoice={scope:snapshot.scope,invoiceId:c.invoice_id,gatewayAccountId:c.gateway_account_id,
      provider:"asaas",environment:"production",paymentId:c.payment_id,providerCustomerRef:c.provider_customer_ref,
      amountMinor:Number(c.invoice_amount),currency:"BRL",invoiceStatus:c.invoice_status,paymentStatus:c.payment_status,
      subscriptionStatus:c.subscription_status,dueDate:due.due_date,periodEnd:c.invoice_period_end.toISOString(),
      paidThrough:iso(contract.paid_through),competingInvoice:false};
    const policy:AtendeSuspensionPolicy={productCode:"ATENDEVENDEIA",action:"SUSPEND",scope:snapshot.scope,licenseId:b.id,
      policyId:p.policy_id,version:p.version,enabled:p.enabled,approvalReference:p.approval_reference,
      calendarRevision:p.calendar.revision,calendarSha256:p.calendar_sha256};
    const hash=nativeFingerprint({snapshot,invoice,policy,due,financial:financialFingerprint(c)});
    return {b,c,snapshot,invoice,policy,calendar:p.calendar,hash};
  }
  async claimSuspension(context:TenantContext,productId:string,input:AtendeSuspensionInput,now:Date):Promise<AtendeSuspendClaimResult> {
    return this.tx<AtendeSuspendClaimResult>(async tx=>{
      await this.lock(tx,context.tenantId,productId);
      const hash=nativeFingerprint(input);
      let d=(await tx.query<DecisionRow>("SELECT * FROM fmcc_atende_native_license_decision WHERE tenant_id=$1 AND operation_id=$2 FOR UPDATE",
        [context.tenantId,input.operationId])).rows[0];
      if(d){
        if(d.operation_kind!=="SUSPEND"||d.product_id!==productId||d.input_hash!==hash)deny("operation_conflict");
        const out=(await tx.query<AtendeOutboxRow>("SELECT * FROM fmcc_atende_native_license_outbox WHERE tenant_id=$1 AND id=$2 FOR UPDATE",[context.tenantId,d.command_id])).rows[0];
        if(out)return {result:{decisionId:d.id,commandId:out.id,state:out.state}};
        if(d.proof_state==="superseded")return {result:{decisionId:d.id,commandId:null,state:"superseded"}};
        if(d.proof_state==="checking"&&d.proof_claimed_at&&now.getTime()-d.proof_claimed_at.getTime()<ATENDE_LICENSE_LEASE_MS)deny("proof_in_progress");
      }
      const s=await this.suspensionContext(tx,context,productId,input,now);
      const conflict=await tx.query(`SELECT 1 FROM fmcc_atende_native_license_decision d LEFT JOIN fmcc_atende_native_license_outbox o
        ON o.tenant_id=d.tenant_id AND o.id=d.command_id WHERE d.tenant_id=$1 AND d.license_id=$2 AND d.operation_id<>$3
        AND (o.id IS NULL OR o.state<>'delivered' OR o.review_required IS NOT NULL)
        AND NOT ((d.operation_kind='SUSPEND' AND (d.proof_state='superseded' OR (d.proof_state='needs_attention' AND o.id IS NULL))) OR (d.operation_kind IN ('MIGRATE_PLAN','REACTIVATE','REFUND_REVOKE') AND d.proof_state='superseded' AND EXISTS (SELECT 1 FROM fmcc_atende_native_license_decision replacement WHERE replacement.tenant_id=d.tenant_id AND replacement.product_id=d.product_id AND replacement.license_id=d.license_id AND replacement.invoice_id=d.invoice_id AND replacement.operation_kind=d.operation_kind AND replacement.proof_state<>'superseded'))) LIMIT 1`,
        [context.tenantId,s.b.id,input.operationId]);
      if(conflict.rowCount)deny("prior_command_unresolved");
      const claim=randomUUID();
      if(!d){
        d=(await tx.query<SuspensionDecisionRow>(`INSERT INTO fmcc_atende_native_license_decision
          (tenant_id,product_id,license_id,invoice_id,operation_kind,operation_id,command_id,input_hash,terms,source_snapshot_hash,actor_id)
          VALUES($1,$2,$3,$4,'SUSPEND',$5,$6,$7,$8,$9,$10) RETURNING *`,
          [context.tenantId,productId,s.b.id,input.invoiceId,input.operationId,randomUUID(),hash,input,nativeFingerprint(s.c.source),context.userId])).rows[0];
      }
      if(d.operation_kind!=="SUSPEND"||d.source_snapshot_hash!==nativeFingerprint(s.c.source))deny("source_changed");
      await tx.query("UPDATE fmcc_atende_native_license_decision SET proof_state='checking',proof_outcome=NULL,verified_at=NULL,proof_claim=$4,proof_claimed_at=$5,canonical_snapshot_hash=$6 WHERE tenant_id=$1 AND product_id=$2 AND id=$3",
        [context.tenantId,productId,d.id,claim,now,s.hash]);
      await this.audit(tx,context,"suspension_readback_started",d.id);
      return {claim:{claim,decision:d,canonical:s.c,dueDate:s.invoice.dueDate,snapshotHash:s.hash}};
    });
  }
  /** Only an operation for which no apply was ever claimed may be retired.
   * The old immutable bytes, approval and audit remain available permanently.
   * An attempted/unknown delivery requires receipt reconciliation, not replacement. */
  async retireUnsentSuspension(context:TenantContext,productId:string,input:AtendeRetireSuspensionInput,now:Date):Promise<AtendeSuspendAdmission>{
    return this.tx(async tx=>{
      await this.lock(tx,context.tenantId,productId);
      const d=await this.decision(tx,context.tenantId,productId,input.decisionId);
      if(d.operation_kind!=="SUSPEND"||d.license_id!==input.licenseId)deny("suspension_retirement_denied");
      const b=await this.binding(tx,context.tenantId,productId,input.licenseId);
      await this.cancellationScope(tx,b,false);
      const o=(await tx.query<AtendeOutboxRow>("SELECT * FROM fmcc_atende_native_license_outbox WHERE tenant_id=$1 AND product_id=$2 AND decision_id=$3 FOR UPDATE",[context.tenantId,productId,d.id])).rows[0];
      if(d.proof_state==="superseded")return {decisionId:d.id,commandId:o?.id??null,state:"superseded"};
      if(d.proof_state==="checking"&&d.proof_claimed_at&&now.getTime()-d.proof_claimed_at.getTime()<ATENDE_LICENSE_LEASE_MS)deny("proof_in_progress");
      if(o&&(!["pending","blocked"].includes(o.state)||o.attempts!==0||o.receipt!==null||o.claim_token!==null||o.lease_until!==null))
        deny("suspension_reconciliation_required");
      if(o){
        const changed=await tx.query("UPDATE fmcc_atende_native_license_outbox SET state='superseded',last_error='superseded_before_io' WHERE tenant_id=$1 AND product_id=$2 AND id=$3 AND state IN ('pending','blocked') AND attempts=0 AND receipt IS NULL AND claim_token IS NULL AND lease_until IS NULL",[context.tenantId,productId,o.id]);
        if(changed.rowCount!==1)deny("suspension_reconciliation_required");
      }
      await tx.query("UPDATE fmcc_atende_native_license_decision SET proof_state='superseded',proof_claim=NULL WHERE tenant_id=$1 AND product_id=$2 AND id=$3",[context.tenantId,productId,d.id]);
      await tx.query(`INSERT INTO fmcc_audit_event(id,tenant_id,actor_id,actor_type,action,resource_type,resource_id,result,correlation_id,metadata,occurred_at)
        VALUES($1,$2,$3,'user','atende.license.suspension_retired_before_io','atende_license_decision',$4,'success',$5,$6,$7)`,
        [randomUUID(),context.tenantId,context.userId,d.id,context.correlationId,{productId,invoiceId:d.invoice_id,
          approvalReference:input.approvalReference,commandId:o?.id??null},now]);
      return {decisionId:d.id,commandId:o?.id??null,state:"superseded"};
    });
  }
  private suspensionObservation(invoice:AtendeSuspensionInvoice,id:string,at:string):AtendeSuspensionObservation {
    return {scope:invoice.scope,invoiceId:invoice.invoiceId,gatewayAccountId:invoice.gatewayAccountId,paymentId:invoice.paymentId,
      providerCustomerRef:invoice.providerCustomerRef,amountMinor:invoice.amountMinor,currency:invoice.currency,dueDate:invoice.dueDate,
      observationId:id,observedAt:at,outcome:"unpaid_verified"};
  }
  async completeSuspension(context:TenantContext,claim:AtendeSuspendClaim,outcome:string,now:Date,job?:LifecycleJobRow):Promise<AtendeSuspendAdmission> {
    return this.tx(async tx=>{
      await this.lock(tx,context.tenantId,claim.decision.product_id);
      if(job)await this.assertJobCompletion(tx,context,job,claim.decision.id,claim.decision.operation_id,claim.decision.license_id,claim.decision.product_id,now);
      const d=await this.decision(tx,context.tenantId,claim.decision.product_id,claim.decision.id);
      if(d.operation_kind!=="SUSPEND"||d.proof_claim!==claim.claim||d.canonical_snapshot_hash!==claim.snapshotHash||d.proof_state!=="checking"||!d.proof_claimed_at||
        now<d.proof_claimed_at||now.getTime()-d.proof_claimed_at.getTime()>=ATENDE_LICENSE_LEASE_MS)deny("proof_claim_lost");
      let s:Awaited<ReturnType<PostgresAtendeLicenseRepository["suspensionContext"]>>|null=null;
      try {s=await this.suspensionContext(tx,context,d.product_id,d.terms,now);if(s.hash!==claim.snapshotHash)s=null;}catch{s=null;}
      const observed=s?outcome:"canonical_changed";
      await tx.query(`INSERT INTO fmcc_audit_event(id,tenant_id,actor_id,actor_type,action,resource_type,resource_id,result,correlation_id,metadata,occurred_at)
        VALUES($1,$2,$3,'user','atende.license.suspension_observed','atende_license_decision',$4,$5,$6,$7,$8)`,
        [claim.claim,context.tenantId,context.userId,d.id,observed==="unpaid_verified"?"success":"failure",context.correlationId,
        {productId:d.product_id,invoiceId:d.invoice_id,snapshotSha256:claim.snapshotHash,outcome:observed,verifiedAt:now.toISOString()},now]);
      if(!s||observed!=="unpaid_verified"){
        await tx.query("UPDATE fmcc_atende_native_license_decision SET proof_state='needs_attention',proof_outcome=$4,proof_claim=NULL WHERE tenant_id=$1 AND product_id=$2 AND id=$3",[context.tenantId,d.product_id,d.id,observed]);
        return {decisionId:d.id,commandId:null,state:"needs_attention"};
      }
      const request=buildAtendeSuspension(d.terms,s.policy,s.snapshot,s.invoice,this.suspensionObservation(s.invoice,claim.claim,now.toISOString()),
        s.calendar,{commandId:d.command_id,decisionId:d.id},now);
      const body=commandLicenseCanonicalJson(request);
      await tx.query(`INSERT INTO fmcc_atende_native_license_outbox(id,tenant_id,product_id,license_id,decision_id,invoice_id,operation_kind,revision,body,body_sha256)
        VALUES($1,$2,$3,$4,$5,$6,'SUSPEND',$7,$8,$9)`,[d.command_id,context.tenantId,d.product_id,d.license_id,d.id,d.invoice_id,request.revision,body,commandLicenseSha256(body)]);
      await tx.query("UPDATE fmcc_atende_native_license_decision SET proof_state='verified',proof_outcome='unpaid_verified',verified_at=$4,proof_claim=NULL,proof_revision=proof_revision+1 WHERE tenant_id=$1 AND product_id=$2 AND id=$3",
        [context.tenantId,d.product_id,d.id,now]);
      await this.audit(tx,context,"suspension_enqueued",d.command_id);
      return {decisionId:d.id,commandId:d.command_id,state:"pending"};
    });
  }
  private async suspensionAuthority(tx:PoolClient,context:TenantContext,o:AtendeOutboxRow,d:SuspensionDecisionRow,now:Date,mutation:boolean) {
    const b=await this.binding(tx,context.tenantId,o.product_id,o.license_id);
    const {c,snapshot}=await this.cancellationScope(tx,b,false);
    const request=parseCommandLicenseTransitionBody(Buffer.from(o.body));
    const obs=request.financial_reference;
    if(o.operation_kind!=="SUSPEND"||request.action!=="SUSPEND"||o.invoice_id!==d.invoice_id||!obs||obs.invoice_id!==d.invoice_id||
      request.decision_id!==d.id||request.command_id!==o.id||request.license_id!==b.id||request.revision!==o.revision||
      !sameCommandLicenseScope(request.scope,snapshot.scope)||nativeFingerprint(c.source)!==d.source_snapshot_hash||
      nativeFingerprint(d.terms)!==d.input_hash||commandLicenseSha256(o.body)!==o.body_sha256)deny("scope_changed");
    if(mutation){
      const s=await this.suspensionContext(tx,context,o.product_id,d.terms,now);
      if(d.proof_state!=="verified"||d.proof_outcome!=="unpaid_verified"||!d.verified_at||
        obs.observed_at!==d.verified_at.toISOString()||s.hash!==d.canonical_snapshot_hash)deny("suspension_authority_changed");
      const evidence=await tx.query("SELECT 1 FROM fmcc_audit_event WHERE id=$1 AND tenant_id=$2 AND resource_id=$3 AND action='atende.license.suspension_observed' AND result='success' AND metadata->>'snapshotSha256'=$4",
        [obs.observation_id,context.tenantId,d.id,s.hash]);
      if(evidence.rowCount!==1)deny("suspension_financial_evidence_denied");
      const expected=buildAtendeSuspension(d.terms,s.policy,s.snapshot,s.invoice,this.suspensionObservation(s.invoice,obs.observation_id,obs.observed_at),
        s.calendar,{commandId:o.id,decisionId:d.id},now);
      if(commandLicenseCanonicalJson(expected)!==o.body)deny("suspension_authority_changed");
    }
    return {source:c.source,b,subscriptionStatus:c.subscription_status};
  }

  private async migrationPolicy(tx:PoolClient,tenant:string,product:string,license:string) {
    return (await tx.query<MigrationPolicyRow>(`SELECT policy_id,version,enabled,approval_reference,source_mapping_id,target_mapping_id,target_offer_sha256
      FROM fmcc_atende_native_migration_policy WHERE tenant_id=$1 AND product_id=$2 AND license_id=$3 ORDER BY version DESC LIMIT 1`,[tenant,product,license])).rows[0]??null;
  }
  private async migrationOffer(tx:PoolClient,tenant:string,product:string,mappingId:string):Promise<AtendeMigrationOffer>{
    const m=await this.mapping(tx,tenant,product,mappingId);
    const pl=(await tx.query<{id:string;plan_code:string;amount_minor:string;currency:string;interval:string;name:string}>(`SELECT id,plan_code,amount_minor::text,currency,interval,name
      FROM fmcc_billing_product_plan WHERE tenant_id=$1 AND product_id=$2 AND id=$3 AND status='active' FOR UPDATE`,[tenant,product,m.plan_id])).rows[0];
    if(!pl||pl.plan_code!==m.plan_code||pl.amount_minor!==m.amount_minor||pl.currency!==m.currency||pl.interval!==m.interval||pl.name!==m.plan_name||
      m.currency!=="BRL"||m.catalog_version!==ATENDE_T12_VERSION||m.catalog_sha256!==ATENDE_T12_SHA256||
      !Number.isSafeInteger(Number(m.amount_minor))||Number(m.amount_minor)<=0)deny("migration_offer_invalid");
    return {planBinding:{mapping_id:m.id,mapping_revision:m.mapping_revision,commercial_plan_code:m.plan_code,
      commercial_plan_revision:m.commercial_plan_revision,local_plan_code:m.local_plan_code,catalog_version:m.catalog_version,catalog_sha256:m.catalog_sha256},
      planId:m.plan_id,amountMinor:Number(m.amount_minor),currency:"BRL",interval:m.interval,name:m.plan_name};
  }
  async publishMigrationPolicy(context:TenantContext,productId:string,input:AtendeMigrationPolicyInput) {
    return this.tx(async tx=>{
      await this.lock(tx,context.tenantId,productId);
      const b=await this.binding(tx,context.tenantId,productId,input.licenseId);
      const {c,snapshot}=await this.cancellationScope(tx,b,false);
      if(b.last_revision<1||b.lifecycle_status!=="ACTIVE"||b.review_required||c.subscription_status!=="active")deny("migration_predecessor_invalid");
      await this.assertRenewalPredecessor(tx,context,b);
      const offer=await this.migrationOffer(tx,context.tenantId,productId,input.targetMappingId);
      if(offer.planBinding.mapping_id===b.mapping_id||offer.planBinding.local_plan_code===snapshot.planBinding.local_plan_code)deny("migration_offer_invalid");
      const prior=await this.migrationPolicy(tx,context.tenantId,productId,b.id),hash=nativeFingerprint(offer);
      if(prior&&prior.policy_id!==input.policyId)deny("migration_policy_conflict");
      if(prior?.version===input.expectedVersion+1&&prior.enabled===input.enabled&&prior.source_mapping_id===b.mapping_id&&
        prior.target_mapping_id===input.targetMappingId&&prior.target_offer_sha256===hash&&prior.approval_reference===input.approvalReference)return prior;
      if((prior?.version??0)!==input.expectedVersion)deny("migration_policy_conflict");
      const row=(await tx.query<MigrationPolicyRow>(`INSERT INTO fmcc_atende_native_migration_policy(tenant_id,product_id,license_id,policy_id,version,enabled,approval_reference,actor_id,
        source_mapping_id,target_mapping_id,target_offer_sha256) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
        RETURNING policy_id,version,enabled,approval_reference,source_mapping_id,target_mapping_id,target_offer_sha256`,
        [context.tenantId,productId,b.id,input.policyId,input.expectedVersion+1,input.enabled,input.approvalReference,context.userId,b.mapping_id,input.targetMappingId,hash])).rows[0];
      await this.audit(tx,context,"migration_policy_published",b.id);return row;
    });
  }
  private async migrationTerms(tx:PoolClient,context:TenantContext,productId:string,input:AtendeMigrationInput,now:Date){
    const b=await this.binding(tx,context.tenantId,productId,input.licenseId);
    const {c,snapshot}=await this.cancellationScope(tx,b,false);
    if(c.subscription_status!=="active")deny("migration_predecessor_invalid");
    await this.assertRenewalPredecessor(tx,context,b);
    const row=await this.migrationPolicy(tx,context.tenantId,productId,b.id);
    const policy:AtendeMigrationPolicy|null=row?{productCode:"ATENDEVENDEIA",action:"MIGRATE_PLAN",mode:"NEXT_CYCLE",scope:snapshot.scope,
      licenseId:b.id,policyId:row.policy_id,version:row.version,enabled:row.enabled,approvalReference:row.approval_reference,
      sourceMappingId:row.source_mapping_id,targetMappingId:row.target_mapping_id,targetOfferSha256:row.target_offer_sha256}:null;
    const target=await this.migrationOffer(tx,context.tenantId,productId,input.targetMappingId);
    return {b,c,terms:freezeAtendeMigration(input,policy,snapshot,target,now)};
  }
  /** Preparation is not a charge or entitlement. The existing subscription
   * and projection remain unchanged; the decision freezes the destination. */
  async prepareMigration(context:TenantContext,productId:string,input:AtendeMigrationInput,now:Date) {
    return this.tx(async tx=>{
      await this.lock(tx,context.tenantId,productId);
      const hash=nativeFingerprint(input);
      const prior=(await tx.query<DecisionRow>("SELECT * FROM fmcc_atende_native_license_decision WHERE tenant_id=$1 AND operation_id=$2 FOR UPDATE",[context.tenantId,input.operationId])).rows[0];
      if(prior){
        if(prior.product_id!==productId||prior.operation_kind!=="MIGRATE_PLAN"||prior.input_hash!==hash)deny("operation_conflict");
        return {decisionId:prior.id,invoiceId:prior.invoice_id,terms:prior.terms,state:prior.proof_state};
      }
      const {b,c,terms}=await this.migrationTerms(tx,context,productId,input,now);
      if(c.paid_through&&c.paid_through.toISOString()>terms.periodStart)deny("migration_predecessor_invalid");
      const unresolved=await tx.query(`SELECT 1 FROM fmcc_atende_native_license_decision d LEFT JOIN fmcc_atende_native_license_outbox o
        ON o.tenant_id=d.tenant_id AND o.id=d.command_id WHERE d.tenant_id=$1 AND d.product_id=$2 AND d.license_id=$3
        AND (o.id IS NULL OR o.state<>'delivered' OR o.review_required IS NOT NULL) AND NOT
          ((d.operation_kind='SUSPEND' AND (d.proof_state='superseded' OR (d.proof_state='needs_attention' AND o.id IS NULL))) OR (d.operation_kind IN ('MIGRATE_PLAN','REACTIVATE','REFUND_REVOKE') AND d.proof_state='superseded' AND EXISTS (SELECT 1 FROM fmcc_atende_native_license_decision replacement WHERE replacement.tenant_id=d.tenant_id AND replacement.product_id=d.product_id AND replacement.license_id=d.license_id AND replacement.invoice_id=d.invoice_id AND replacement.operation_kind=d.operation_kind AND replacement.proof_state<>'superseded'))) LIMIT 1`,
        [context.tenantId,productId,b.id]);
      if(unresolved.rowCount)deny("prior_command_unresolved");
      const competing=await tx.query(`SELECT 1 FROM fmcc_billing_invoice WHERE tenant_id=$1 AND product_id=$2 AND subscription_id=$3
        AND (status='pending' OR period_end>$4) LIMIT 1`,[context.tenantId,productId,b.subscription_id,terms.periodStart]);
      if(competing.rowCount)deny("migration_invoice_conflict");
      const route=(await tx.query<{id:string}>(`SELECT g.id FROM fmcc_billing_product_route r JOIN fmcc_billing_gateway_account g
        ON g.tenant_id=r.tenant_id AND g.id=r.gateway_account_id WHERE r.tenant_id=$1 AND r.product_id=$2
        AND r.status='enabled' AND g.status='enabled' AND g.provider='asaas' AND g.environment='production' FOR UPDATE OF r,g`,
        [context.tenantId,productId])).rows;
      if(route.length!==1)deny("canonical_scope_denied");
      const invoiceId=(await tx.query<{id:string}>(`INSERT INTO fmcc_billing_invoice(tenant_id,product_id,customer_id,subscription_id,gateway_account_id,amount_minor,currency,status,period_end)
        VALUES($1,$2,$3,$4,$5,$6,'BRL','pending',$7) RETURNING id`,
        [context.tenantId,productId,b.customer_id,b.subscription_id,route[0].id,terms.amountMinor,terms.periodEnd])).rows[0].id;
      const d=(await tx.query<MigrationDecisionRow>(`INSERT INTO fmcc_atende_native_license_decision
        (tenant_id,product_id,license_id,invoice_id,operation_kind,operation_id,command_id,input_hash,terms,source_snapshot_hash,actor_id)
        VALUES($1,$2,$3,$4,'MIGRATE_PLAN',$5,$6,$7,$8,$9,$10) RETURNING *`,
        [context.tenantId,productId,b.id,invoiceId,input.operationId,randomUUID(),hash,terms,nativeFingerprint(c.source),context.userId])).rows[0];
      await this.audit(tx,context,"migration_invoice_prepared",d.id);
      return {decisionId:d.id,invoiceId,terms,state:d.proof_state};
    });
  }

  async retireUnsentMigration(context:TenantContext,productId:string,input:AtendeMigrationRetireInput,now:Date):Promise<AtendeMigrationResult>{
    return this.tx(async tx=>{
      await this.lock(tx,context.tenantId,productId);
      const d=await this.decision(tx,context.tenantId,productId,input.decisionId);
      if(d.operation_kind!=="MIGRATE_PLAN"||d.license_id!==input.licenseId)deny("migration_retirement_denied");
      const b=await this.binding(tx,context.tenantId,productId,input.licenseId);await this.cancellationScope(tx,b,false);
      const o=(await tx.query<AtendeOutboxRow>("SELECT * FROM fmcc_atende_native_license_outbox WHERE tenant_id=$1 AND product_id=$2 AND decision_id=$3 FOR UPDATE",[context.tenantId,productId,d.id])).rows[0];
      if(d.proof_state==="superseded")return {decisionId:d.id,commandId:o?.id??null,state:"superseded"};
      if(b.last_revision!==d.terms.snapshot.revision||b.review_required||b.mapping_id!==d.terms.snapshot.planBinding.mapping_id)deny("migration_predecessor_invalid");
      if(d.proof_state==="checking"&&d.proof_claimed_at&&now.getTime()-d.proof_claimed_at.getTime()<ATENDE_LICENSE_LEASE_MS)deny("proof_in_progress");
      if(o&&(!["pending","blocked"].includes(o.state)||o.attempts!==0||o.receipt!==null||o.claim_token!==null||o.lease_until!==null))deny("migration_reconciliation_required");
      if(o){
        const changed=await tx.query("UPDATE fmcc_atende_native_license_outbox SET state='superseded',last_error='superseded_before_io' WHERE tenant_id=$1 AND product_id=$2 AND id=$3 AND state IN ('pending','blocked') AND attempts=0 AND receipt IS NULL AND claim_token IS NULL AND lease_until IS NULL",[context.tenantId,productId,o.id]);
        if(changed.rowCount!==1)deny("migration_reconciliation_required");
      }
      await tx.query("UPDATE fmcc_atende_native_license_decision SET proof_state='superseded',proof_claim=NULL WHERE tenant_id=$1 AND product_id=$2 AND id=$3",[context.tenantId,productId,d.id]);
      await tx.query(`INSERT INTO fmcc_audit_event(id,tenant_id,actor_id,actor_type,action,resource_type,resource_id,result,correlation_id,metadata,occurred_at)
        VALUES($1,$2,$3,'user','atende.license.migration_retired_before_io','atende_license_decision',$4,'success',$5,$6,$7)`,
        [randomUUID(),context.tenantId,context.userId,d.id,context.correlationId,{productId,invoiceId:d.invoice_id,approvalReference:input.approvalReference,commandId:o?.id??null},now]);
      return {decisionId:d.id,commandId:o?.id??null,state:"superseded"};
    });
  }
  async replaceMigration(context:TenantContext,productId:string,request:AtendeMigrationReplaceInput,now:Date){
    return this.tx(async tx=>{
      await this.lock(tx,context.tenantId,productId);
      return this.replaceMigrationInTransaction(tx,context,productId,request,now);
    });
  }
  private async replaceMigrationInTransaction(tx:PoolClient,context:TenantContext,productId:string,request:AtendeMigrationReplaceInput,now:Date){
      const {priorDecisionId,input}=request;
      const old=await this.decision(tx,context.tenantId,productId,priorDecisionId);
      if(old.operation_kind!=="MIGRATE_PLAN"||old.proof_state!=="superseded"||old.license_id!==input.licenseId||old.terms.input.targetMappingId!==input.targetMappingId||
        old.terms.periodEnd!==input.periodEnd||old.terms.snapshot.revision!==input.expectedRevision)deny("migration_replacement_denied");
      const hash=nativeFingerprint(input);
      const replay=(await tx.query<DecisionRow>("SELECT * FROM fmcc_atende_native_license_decision WHERE tenant_id=$1 AND operation_id=$2 FOR UPDATE",[context.tenantId,input.operationId])).rows[0];
      if(replay){
        if(replay.operation_kind!=="MIGRATE_PLAN"||replay.product_id!==productId||replay.invoice_id!==old.invoice_id||replay.input_hash!==hash)deny("operation_conflict");
        return {decisionId:replay.id,invoiceId:replay.invoice_id,terms:replay.terms,state:replay.proof_state};
      }
      const out=(await tx.query<AtendeOutboxRow>("SELECT * FROM fmcc_atende_native_license_outbox WHERE tenant_id=$1 AND product_id=$2 AND decision_id=$3 FOR UPDATE",[context.tenantId,productId,old.id])).rows[0];
      if(out&&(out.state!=="superseded"||out.receipt||(out.attempts>0&&!out.fence)))deny("migration_reconciliation_required");
      const {b,c,terms}=await this.migrationTerms(tx,context,productId,input,now);
      if(nativeFingerprint(terms.target)!==nativeFingerprint(old.terms.target)||nativeFingerprint(terms.snapshot)!==nativeFingerprint(old.terms.snapshot)||
        nativeFingerprint(c.source)!==old.source_snapshot_hash)deny("migration_replacement_denied");
      const unresolved=await tx.query(`SELECT 1 FROM fmcc_atende_native_license_decision d LEFT JOIN fmcc_atende_native_license_outbox o
        ON o.tenant_id=d.tenant_id AND o.id=d.command_id WHERE d.tenant_id=$1 AND d.product_id=$2 AND d.license_id=$3
        AND (o.id IS NULL OR o.state<>'delivered' OR o.review_required IS NOT NULL)
        AND NOT (d.operation_kind='MIGRATE_PLAN' AND d.invoice_id=$4 AND d.proof_state='superseded')
        AND NOT (d.operation_kind='SUSPEND' AND (d.proof_state='superseded' OR (d.proof_state='needs_attention' AND o.id IS NULL))) LIMIT 1`,
        [context.tenantId,productId,b.id,old.invoice_id]);
      if(unresolved.rowCount)deny("prior_command_unresolved");
      const invoice=(await tx.query<{status:string;amount_minor:string;currency:string;period_end:Date;gateway_account_id:string}>(`SELECT status,amount_minor::text,currency,period_end,gateway_account_id
        FROM fmcc_billing_invoice WHERE tenant_id=$1 AND product_id=$2 AND subscription_id=$3 AND customer_id=$4 AND id=$5 FOR UPDATE`,
        [context.tenantId,productId,b.subscription_id,b.customer_id,old.invoice_id])).rows[0];
      if(!invoice||!["pending","paid"].includes(invoice.status)||Number(invoice.amount_minor)!==terms.amountMinor||invoice.currency!=="BRL"||invoice.period_end?.toISOString()!==terms.periodEnd)
        deny("migration_invoice_denied");
      const d=(await tx.query<MigrationDecisionRow>(`INSERT INTO fmcc_atende_native_license_decision
        (tenant_id,product_id,license_id,invoice_id,operation_kind,operation_id,command_id,input_hash,terms,source_snapshot_hash,actor_id)
        VALUES($1,$2,$3,$4,'MIGRATE_PLAN',$5,$6,$7,$8,$9,$10) RETURNING *`,
        [context.tenantId,productId,b.id,old.invoice_id,input.operationId,randomUUID(),hash,terms,nativeFingerprint(c.source),context.userId])).rows[0];
      await tx.query(`INSERT INTO fmcc_audit_event(id,tenant_id,actor_id,actor_type,action,resource_type,resource_id,result,correlation_id,metadata,occurred_at)
        VALUES($1,$2,$3,'user','atende.license.migration_replacement_prepared','atende_license_decision',$4,'success',$5,$6,$7)`,
        [randomUUID(),context.tenantId,context.userId,d.id,context.correlationId,{productId,invoiceId:d.invoice_id,priorDecisionId:old.id,priorCommandId:old.command_id},now]);
      return {decisionId:d.id,invoiceId:d.invoice_id,terms,state:d.proof_state};
  }
  private async migrationContext(tx:PoolClient,context:TenantContext,d:MigrationDecisionRow,now:Date){
    const s=await this.migrationTerms(tx,context,d.product_id,d.terms.input,now);
    if(nativeFingerprint(s.terms)!==nativeFingerprint(d.terms)||nativeFingerprint(d.terms.input)!==d.input_hash||
      nativeFingerprint(s.c.source)!==d.source_snapshot_hash||s.b.id!==d.license_id)deny("migration_terms_changed");
    if(now.toISOString()<d.terms.periodStart)deny("migration_not_due");
    if(s.c.paid_through&&s.c.paid_through.toISOString()>d.terms.periodEnd)deny("migration_invoice_conflict");
    const c=await this.canonical(tx,context.tenantId,d.product_id,d.invoice_id,s.b.source_id);
    canonicalAuthority(c,true);frozenMapping(c,await this.mapping(tx,context.tenantId,d.product_id,d.terms.input.targetMappingId));
    if(c.subscription_status!=="active"||c.customer_id!==s.b.customer_id||c.customer_binding_id!==s.b.customer_binding_id||
      c.subscription_id!==s.b.subscription_id||c.local_tenant_id!==s.b.local_tenant_id||c.invoice_period_end?.toISOString()!==d.terms.periodEnd||
      nativeFingerprint(c.source)!==d.source_snapshot_hash)deny("migration_invoice_denied");
    const conflicting=await tx.query(`SELECT 1 FROM fmcc_billing_invoice i WHERE i.tenant_id=$1 AND i.product_id=$2 AND i.subscription_id=$3 AND i.id<>$4
      AND (i.status='pending' OR i.period_end>$5 OR (i.status NOT IN ('cancelled','canceled','refunded') AND NOT EXISTS (
        SELECT 1 FROM fmcc_atende_native_license_decision q WHERE q.tenant_id=i.tenant_id AND q.product_id=i.product_id AND q.invoice_id=i.id
        AND q.operation_kind IN ('GRANT','MIGRATE_PLAN','REACTIVATE')))) LIMIT 1`,[context.tenantId,d.product_id,s.b.subscription_id,d.invoice_id,d.terms.periodStart]);
    if(conflicting.rowCount)deny("migration_invoice_conflict");
    const invoice:AtendeMigrationInvoice={scope:s.terms.snapshot.scope,invoiceId:c.invoice_id,gatewayAccountId:c.gateway_account_id,provider:"asaas",environment:"production",
      paymentId:c.payment_id,providerCustomerRef:c.provider_customer_ref,amountMinor:Number(c.invoice_amount),currency:"BRL",invoiceStatus:c.invoice_status,paymentStatus:c.payment_status,
      subscriptionStatus:c.subscription_status,periodEnd:d.terms.periodEnd,targetMappingId:d.terms.input.targetMappingId,competingInvoice:false};
    return {b:s.b,c,invoice,hash:financialFingerprint(c)};
  }
  async claimMigration(context:TenantContext,productId:string,decisionId:string,now:Date):Promise<AtendeMigrationAdmission>{
    return this.tx<AtendeMigrationAdmission>(async tx=>{
      await this.lock(tx,context.tenantId,productId);
      const d=await this.decision(tx,context.tenantId,productId,decisionId);
      if(d.operation_kind!=="MIGRATE_PLAN")deny("migration_decision_required");
      const out=(await tx.query<AtendeOutboxRow>("SELECT * FROM fmcc_atende_native_license_outbox WHERE tenant_id=$1 AND product_id=$2 AND id=$3 FOR UPDATE",[context.tenantId,productId,d.command_id])).rows[0];
      if(out)return {result:{decisionId:d.id,commandId:out.id,state:out.state}};
      if(d.proof_state==="superseded")return {result:{decisionId:d.id,commandId:null,state:"superseded"}};
      if(d.proof_state==="checking"&&d.proof_claimed_at&&now.getTime()-d.proof_claimed_at.getTime()<ATENDE_LICENSE_LEASE_MS)deny("proof_in_progress");
      const s=await this.migrationContext(tx,context,d,now),claim=randomUUID();
      await tx.query("UPDATE fmcc_atende_native_license_decision SET proof_state='checking',proof_outcome=NULL,verified_at=NULL,proof_claim=$4,proof_claimed_at=$5,canonical_snapshot_hash=$6 WHERE tenant_id=$1 AND product_id=$2 AND id=$3",
        [context.tenantId,productId,d.id,claim,now,s.hash]);
      await this.audit(tx,context,"migration_readback_started",d.id);
      return {claim:{claim,decision:d,canonical:s.c,snapshotHash:s.hash}};
    });
  }
  private migrationObservation(i:AtendeMigrationInvoice,id:string,at:string):AtendeMigrationObservation {
    return {scope:i.scope,invoiceId:i.invoiceId,gatewayAccountId:i.gatewayAccountId,paymentId:i.paymentId,providerCustomerRef:i.providerCustomerRef,
      amountMinor:i.amountMinor,currency:i.currency,observationId:id,observedAt:at,outcome:"settled_verified"};
  }
  async completeMigration(context:TenantContext,claim:AtendeMigrationClaim,outcome:string,now:Date,job?:LifecycleJobRow):Promise<AtendeMigrationResult>{
    return this.tx(async tx=>{
      await this.lock(tx,context.tenantId,claim.decision.product_id);
      if(job)await this.assertJobCompletion(tx,context,job,claim.decision.id,claim.decision.operation_id,claim.decision.license_id,claim.decision.product_id,now);
      const d=await this.decision(tx,context.tenantId,claim.decision.product_id,claim.decision.id);
      if(d.operation_kind!=="MIGRATE_PLAN"||d.proof_claim!==claim.claim||d.canonical_snapshot_hash!==claim.snapshotHash||d.proof_state!=="checking"||
        !d.proof_claimed_at||now<d.proof_claimed_at||now.getTime()-d.proof_claimed_at.getTime()>=ATENDE_LICENSE_LEASE_MS)deny("proof_claim_lost");
      let s:Awaited<ReturnType<PostgresAtendeLicenseRepository["migrationContext"]>>|null=null;
      try{s=await this.migrationContext(tx,context,d,now);if(s.hash!==claim.snapshotHash)s=null;}catch{s=null;}
      const observed=s?outcome:"canonical_changed";
      await tx.query(`INSERT INTO fmcc_audit_event(id,tenant_id,actor_id,actor_type,action,resource_type,resource_id,result,correlation_id,metadata,occurred_at)
        VALUES($1,$2,$3,'user','atende.license.migration_observed','atende_license_decision',$4,$5,$6,$7,$8)`,
        [claim.claim,context.tenantId,context.userId,d.id,observed==="settled_verified"?"success":"failure",context.correlationId,
          {productId:d.product_id,invoiceId:d.invoice_id,snapshotSha256:claim.snapshotHash,outcome:observed,verifiedAt:now.toISOString()},now]);
      if(!s||observed!=="settled_verified"){
        await tx.query("UPDATE fmcc_atende_native_license_decision SET proof_state='needs_attention',proof_outcome=$4,proof_claim=NULL WHERE tenant_id=$1 AND product_id=$2 AND id=$3",[context.tenantId,d.product_id,d.id,observed]);
        return {decisionId:d.id,commandId:null,state:"needs_attention"};
      }
      const request=buildAtendeMigration(d.terms,s.invoice,this.migrationObservation(s.invoice,claim.claim,now.toISOString()),{commandId:d.command_id,decisionId:d.id},now);
      const body=commandLicenseCanonicalJson(request);
      await tx.query(`INSERT INTO fmcc_atende_native_license_outbox(id,tenant_id,product_id,license_id,decision_id,invoice_id,operation_kind,revision,body,body_sha256)
        VALUES($1,$2,$3,$4,$5,$6,'MIGRATE_PLAN',$7,$8,$9)`,[d.command_id,context.tenantId,d.product_id,d.license_id,d.id,d.invoice_id,request.revision,body,commandLicenseSha256(body)]);
      await tx.query("UPDATE fmcc_atende_native_license_decision SET proof_state='verified',proof_outcome='settled_verified',verified_at=$4,proof_claim=NULL,proof_revision=proof_revision+1 WHERE tenant_id=$1 AND product_id=$2 AND id=$3",
        [context.tenantId,d.product_id,d.id,now]);
      await this.audit(tx,context,"migration_enqueued",d.command_id);
      return {decisionId:d.id,commandId:d.command_id,state:"pending"};
    });
  }
  private async migrationAuthority(tx:PoolClient,context:TenantContext,o:AtendeOutboxRow,d:MigrationDecisionRow,now:Date,mutation:boolean){
    const b=await this.binding(tx,context.tenantId,o.product_id,o.license_id);
    const c=await this.canonical(tx,context.tenantId,o.product_id,d.invoice_id,b.source_id);
    canonicalAuthority(c,false,true);
    const req=parseCommandLicenseTransitionBody(Buffer.from(o.body)),obs=req.financial_reference;
    const terms=d.terms;
    if(o.operation_kind!=="MIGRATE_PLAN"||req.action!=="MIGRATE_PLAN"||o.invoice_id!==d.invoice_id||d.license_id!==b.id||
      !obs||obs.kind!=="settled_verified"||obs.invoice_id!==d.invoice_id||req.decision_id!==d.id||req.command_id!==o.id||req.license_id!==b.id||
      req.revision!==o.revision||req.expected_revision!==terms.snapshot.revision||req.expected_projection_sha256!==terms.snapshot.projectionHash||
      !sameCommandLicenseScope(req.scope,terms.snapshot.scope)||req.scope.command_tenant_id!==context.tenantId||req.scope.command_product_id!==o.product_id||
      b.source_id!==c.source.id||b.customer_id!==c.customer_id||b.subscription_id!==c.subscription_id||b.customer_binding_id!==c.customer_binding_id||
      b.local_tenant_id!==c.local_tenant_id||nativeFingerprint(c.source)!==d.source_snapshot_hash||nativeFingerprint(terms.input)!==d.input_hash||
      nativeFingerprint(req.plan_binding)!==nativeFingerprint(terms.target.planBinding)||req.period_start!==terms.periodStart||req.period_end!==terms.periodEnd||
      commandLicenseSha256(o.body)!==o.body_sha256)deny("scope_changed");
    if(mutation){
      const s=await this.migrationContext(tx,context,d,now);
      if(d.proof_state!=="verified"||d.proof_outcome!=="settled_verified"||!d.verified_at||obs.observed_at!==d.verified_at.toISOString()||
        s.hash!==d.canonical_snapshot_hash)deny("migration_authority_changed");
      const evidence=await tx.query("SELECT 1 FROM fmcc_audit_event WHERE id=$1 AND tenant_id=$2 AND resource_id=$3 AND action='atende.license.migration_observed' AND result='success' AND metadata->>'snapshotSha256'=$4",[obs.observation_id,context.tenantId,d.id,s.hash]);
      if(evidence.rowCount!==1)deny("migration_financial_evidence_denied");
      const expected=buildAtendeMigration(terms,s.invoice,this.migrationObservation(s.invoice,obs.observation_id,obs.observed_at),{commandId:o.id,decisionId:d.id},now);
      if(commandLicenseCanonicalJson(expected)!==o.body)deny("migration_authority_changed");
    }
    return {source:c.source,b,c};
  }

  private async restorationPolicy(tx:PoolClient,tenant:string,product:string,license:string,action:RestorationAction){
    return (await tx.query<AtendeCancellationPolicy>(`SELECT policy_id,version,enabled,approval_reference FROM fmcc_atende_native_restoration_policy
      WHERE tenant_id=$1 AND product_id=$2 AND license_id=$3 AND action=$4 ORDER BY version DESC LIMIT 1`,[tenant,product,license,action])).rows[0]??null;
  }
  async publishRestorationPolicy(context:TenantContext,productId:string,input:RestorationPolicyInput){
    return this.tx(async tx=>{
      await this.lock(tx,context.tenantId,productId);
      const b=await this.binding(tx,context.tenantId,productId,input.licenseId);
      await this.cancellationScope(tx,b,false);
      if(b.last_revision<1||b.lifecycle_status==="CANCELLED"||b.review_required)deny("restoration_predecessor_invalid");
      const prior=await this.restorationPolicy(tx,context.tenantId,productId,b.id,input.action);
      if(prior&&prior.policy_id!==input.policyId)deny("restoration_policy_conflict");
      if(prior?.version===input.expectedVersion+1&&prior.enabled===input.enabled&&prior.approval_reference===input.approvalReference)return {...prior,action:input.action};
      if((prior?.version??0)!==input.expectedVersion)deny("restoration_policy_conflict");
      const row=(await tx.query<AtendeCancellationPolicy>(`INSERT INTO fmcc_atende_native_restoration_policy(tenant_id,product_id,license_id,action,policy_id,version,enabled,approval_reference,actor_id)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING policy_id,version,enabled,approval_reference`,
        [context.tenantId,productId,b.id,input.action,input.policyId,input.expectedVersion+1,input.enabled,input.approvalReference,context.userId])).rows[0];
      await this.audit(tx,context,"restoration_policy_published",b.id);return {...row,action:input.action};
    });
  }
  private async restorationContext(tx:PoolClient,context:TenantContext,productId:string,input:RestorationInput,now:Date){
    const b=await this.binding(tx,context.tenantId,productId,input.licenseId),{c:contract,snapshot}=await this.cancellationScope(tx,b,false);
    const c=await this.canonical(tx,context.tenantId,productId,input.invoiceId,b.source_id);
    canonicalAuthority({...c,subscription_status:c.subscription_status==="past_due"?"active":c.subscription_status},input.action==="REACTIVATE");
    frozenMapping(c,await this.mapping(tx,context.tenantId,productId,b.mapping_id));
    if(b.customer_id!==c.customer_id||b.subscription_id!==c.subscription_id||b.customer_binding_id!==c.customer_binding_id||b.local_tenant_id!==c.local_tenant_id||
      !b.period_end||!c.invoice_period_end||!b.period_start||!b.projection_sha256)deny("restoration_invoice_denied");
    const prior=(await tx.query<AtendeOutboxRow>(`SELECT * FROM fmcc_atende_native_license_outbox WHERE tenant_id=$1 AND product_id=$2 AND license_id=$3
      AND revision=$4 AND state<>'superseded' FOR UPDATE`,[context.tenantId,productId,b.id,b.last_revision])).rows;
    const o=prior[0];
    if(prior.length!==1||!o.invoice_id||!o.receipt||o.state!=="delivered"||o.review_required||
      !["GRANT","MIGRATE_PLAN","SUSPEND","REACTIVATE"].includes(o.operation_kind)||commandLicenseSha256(o.body)!==o.body_sha256)deny("restoration_predecessor_invalid");
    const request=parseCommandLicenseMutationBody(Buffer.from(o.body));
    if(o.receipt.command_id!==o.id||o.receipt.body_sha256!==o.body_sha256||o.receipt.license_id!==b.id||o.receipt.revision!==o.revision||
      !sameCommandLicenseScope(o.receipt.scope,snapshot.scope)||!sameCommandLicenseScope(request.scope,snapshot.scope)||
      nativeFingerprint(request.plan_binding)!==nativeFingerprint(snapshot.planBinding))deny("restoration_predecessor_invalid");
    const previous=await this.decision(tx,context.tenantId,productId,o.decision_id);
    const expectedOutcome=o.operation_kind==="SUSPEND"?"unpaid_verified":"settled_verified";
    if(previous.operation_kind!==o.operation_kind||previous.invoice_id!==o.invoice_id||previous.proof_state!=="verified"||previous.proof_outcome!==expectedOutcome||
      previous.source_snapshot_hash!==nativeFingerprint(c.source))deny("restoration_predecessor_invalid");
    const predecessor:RestorationPredecessor={commandId:o.id,revision:o.revision,projectionHash:o.receipt.projection_sha256,
      action:o.operation_kind as RestorationPredecessor["action"],invoiceId:o.invoice_id,periodStart:request.period_start,periodEnd:request.period_end,receiptConfirmed:true,reviewRequired:false};
    const maxCoverage=input.action==="REACTIVATE"?c.invoice_period_end:b.period_end;
    if((contract.paid_through&&contract.paid_through>maxCoverage)||now<b.period_start)deny("restoration_invoice_conflict");
    const conflicting=await tx.query(`SELECT 1 FROM fmcc_billing_invoice i WHERE i.tenant_id=$1 AND i.product_id=$2 AND i.subscription_id=$3 AND i.id<>$4
      AND (i.status='pending' OR i.period_end>$5 OR (i.status NOT IN ('cancelled','canceled','refunded') AND NOT EXISTS
       (SELECT 1 FROM fmcc_atende_native_license_decision q WHERE q.tenant_id=i.tenant_id AND q.product_id=i.product_id AND q.invoice_id=i.id
       AND q.operation_kind IN ('GRANT','MIGRATE_PLAN','REACTIVATE') AND q.proof_state<>'superseded'))) LIMIT 1`,[context.tenantId,productId,b.subscription_id,input.invoiceId,b.period_end]);
    const invoice:RestorationInvoice={scope:snapshot.scope,invoiceId:c.invoice_id,gatewayAccountId:c.gateway_account_id,paymentId:c.payment_id,
      providerCustomerRef:c.provider_customer_ref,amountMinor:Number(c.invoice_amount),currency:c.currency,invoiceStatus:c.invoice_status,paymentStatus:c.payment_status,
      subscriptionStatus:c.subscription_status,periodEnd:c.invoice_period_end.toISOString(),mappingId:b.mapping_id,competingCoverage:!!conflicting.rowCount};
    const row=await this.restorationPolicy(tx,context.tenantId,productId,b.id,input.action);
    const policy:RestorationPolicy|null=row?{action:input.action,scope:snapshot.scope,licenseId:b.id,policyId:row.policy_id,version:row.version,enabled:row.enabled,approvalReference:row.approval_reference}:null;
    const terms=freezeRestoration(input,policy,snapshot,predecessor,invoice);
    if(input.action==="REACTIVATE"&&(now<b.period_end||now>=c.invoice_period_end))deny("reactivation_window_invalid");
    return {b,c,terms,hash:financialFingerprint(c)};
  }
  async claimRestoration(context:TenantContext,productId:string,input:RestorationInput,now:Date):Promise<RestorationAdmission>{
    return this.tx<RestorationAdmission>(async tx=>{
      await this.lock(tx,context.tenantId,productId);
      const hash=nativeFingerprint(input);
      let d=(await tx.query<DecisionRow>("SELECT * FROM fmcc_atende_native_license_decision WHERE tenant_id=$1 AND operation_id=$2 FOR UPDATE",[context.tenantId,input.operationId])).rows[0];
      if(d){
        if(d.operation_kind!==input.action||d.product_id!==productId||d.input_hash!==hash)deny("operation_conflict");
        const out=(await tx.query<AtendeOutboxRow>("SELECT * FROM fmcc_atende_native_license_outbox WHERE tenant_id=$1 AND product_id=$2 AND id=$3 FOR UPDATE",[context.tenantId,productId,d.command_id])).rows[0];
        if(out)return {result:{decisionId:d.id,commandId:out.id,state:out.state}};
        if(d.proof_state==="superseded")return {result:{decisionId:d.id,commandId:null,state:"superseded"}};
        if(d.proof_state==="checking"&&d.proof_claimed_at&&now.getTime()-d.proof_claimed_at.getTime()<ATENDE_LICENSE_LEASE_MS)deny("proof_in_progress");
      }
      const s=await this.restorationContext(tx,context,productId,input,now);
      const conflict=await tx.query(`SELECT 1 FROM fmcc_atende_native_license_decision d LEFT JOIN fmcc_atende_native_license_outbox o ON o.tenant_id=d.tenant_id AND o.id=d.command_id
        WHERE d.tenant_id=$1 AND d.product_id=$2 AND d.license_id=$3 AND d.operation_id<>$4
        AND (o.id IS NULL OR o.state<>'delivered' OR o.review_required IS NOT NULL)
        AND NOT (d.proof_state='superseded' OR (d.operation_kind='SUSPEND' AND d.proof_state='needs_attention' AND o.id IS NULL)) LIMIT 1`,[context.tenantId,productId,s.b.id,input.operationId]);
      if(conflict.rowCount)deny("prior_command_unresolved");
      // A paid invoice can confer coverage once; refund references the original applied coverage.
      if(input.action==="REACTIVATE"){
        const paid=await tx.query("SELECT 1 FROM fmcc_atende_native_license_decision WHERE tenant_id=$1 AND product_id=$2 AND invoice_id=$3 AND operation_kind IN ('GRANT','MIGRATE_PLAN','REACTIVATE') AND proof_state<>'superseded' AND operation_id<>$4",[context.tenantId,productId,input.invoiceId,input.operationId]);
        if(paid.rowCount)deny("restoration_invoice_reserved");
      }
      if(!d)d=(await tx.query<RestorationDecisionRow>(`INSERT INTO fmcc_atende_native_license_decision
        (tenant_id,product_id,license_id,invoice_id,operation_kind,operation_id,command_id,input_hash,terms,source_snapshot_hash,actor_id)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
        [context.tenantId,productId,s.b.id,input.invoiceId,input.action,input.operationId,randomUUID(),hash,s.terms,nativeFingerprint(s.c.source),context.userId])).rows[0];
      if(d.operation_kind!==input.action||nativeFingerprint(d.terms)!==nativeFingerprint(s.terms)||d.source_snapshot_hash!==nativeFingerprint(s.c.source))deny("restoration_terms_changed");
      const claim=randomUUID();
      await tx.query("UPDATE fmcc_atende_native_license_decision SET proof_state='checking',proof_outcome=NULL,verified_at=NULL,proof_claim=$4,proof_claimed_at=$5,canonical_snapshot_hash=$6 WHERE tenant_id=$1 AND product_id=$2 AND id=$3",[context.tenantId,productId,d.id,claim,now,s.hash]);
      await this.audit(tx,context,"restoration_readback_started",d.id);
      return {claim:{claim,decision:d,canonical:s.c,snapshotHash:s.hash}};
    });
  }
  async retireUnsentRestoration(context:TenantContext,productId:string,input:RestorationRetireInput,now:Date):Promise<RestorationResult>{
    return this.tx(async tx=>{
      await this.lock(tx,context.tenantId,productId);
      const d=await this.decision(tx,context.tenantId,productId,input.decisionId);
      if(d.operation_kind!==input.action||d.license_id!==input.licenseId)deny("restoration_retirement_denied");
      const b=await this.binding(tx,context.tenantId,productId,input.licenseId);await this.cancellationScope(tx,b,false);
      const o=(await tx.query<AtendeOutboxRow>("SELECT * FROM fmcc_atende_native_license_outbox WHERE tenant_id=$1 AND product_id=$2 AND decision_id=$3 FOR UPDATE",[context.tenantId,productId,d.id])).rows[0];
      if(d.proof_state==="superseded")return {decisionId:d.id,commandId:o?.id??null,state:"superseded"};
      if(b.last_revision!==d.terms.snapshot.revision||b.review_required||b.mapping_id!==d.terms.snapshot.planBinding.mapping_id)deny("restoration_predecessor_invalid");
      if(d.proof_state==="checking"&&d.proof_claimed_at&&now.getTime()-d.proof_claimed_at.getTime()<ATENDE_LICENSE_LEASE_MS)deny("proof_in_progress");
      if(o&&(!["pending","blocked"].includes(o.state)||o.attempts!==0||o.receipt!==null||o.claim_token!==null||o.lease_until!==null))deny("restoration_reconciliation_required");
      if(o){
        const changed=await tx.query("UPDATE fmcc_atende_native_license_outbox SET state='superseded',last_error='superseded_before_io' WHERE tenant_id=$1 AND product_id=$2 AND id=$3 AND state IN ('pending','blocked') AND attempts=0 AND receipt IS NULL AND claim_token IS NULL AND lease_until IS NULL",[context.tenantId,productId,o.id]);
        if(changed.rowCount!==1)deny("restoration_reconciliation_required");
      }
      await tx.query("UPDATE fmcc_atende_native_license_decision SET proof_state='superseded',proof_claim=NULL WHERE tenant_id=$1 AND product_id=$2 AND id=$3",[context.tenantId,productId,d.id]);
      await tx.query(`INSERT INTO fmcc_audit_event(id,tenant_id,actor_id,actor_type,action,resource_type,resource_id,result,correlation_id,metadata,occurred_at)
        VALUES($1,$2,$3,'user','atende.license.restoration_retired_before_io','atende_license_decision',$4,'success',$5,$6,$7)`,
        [randomUUID(),context.tenantId,context.userId,d.id,context.correlationId,{productId,invoiceId:d.invoice_id,approvalReference:input.approvalReference,commandId:o?.id??null},now]);
      return {decisionId:d.id,commandId:o?.id??null,state:"superseded"};
    });
  }
  private restorationObservation(terms:RestorationTerms,id:string,at:string):RestorationObservation{
    const i=terms.invoice;
    return {scope:i.scope,invoiceId:i.invoiceId,gatewayAccountId:i.gatewayAccountId,paymentId:i.paymentId,providerCustomerRef:i.providerCustomerRef,
      amountMinor:i.amountMinor,currency:i.currency,observationId:id,observedAt:at,outcome:terms.input.action==="REACTIVATE"?"settled_verified":"reversed_verified"};
  }
  async completeRestoration(context:TenantContext,claim:RestorationClaim,outcome:string,now:Date,job?:LifecycleJobRow):Promise<RestorationResult>{
    return this.tx(async tx=>{
      const product=claim.decision.product_id;await this.lock(tx,context.tenantId,product);
      if(job)await this.assertJobCompletion(tx,context,job,claim.decision.id,claim.decision.operation_id,claim.decision.license_id,claim.decision.product_id,now);
      const d=await this.decision(tx,context.tenantId,product,claim.decision.id);
      if((d.operation_kind!=="REACTIVATE"&&d.operation_kind!=="REFUND_REVOKE")||d.proof_claim!==claim.claim||d.canonical_snapshot_hash!==claim.snapshotHash||
        d.proof_state!=="checking"||!d.proof_claimed_at||now<d.proof_claimed_at||now.getTime()-d.proof_claimed_at.getTime()>=ATENDE_LICENSE_LEASE_MS)deny("proof_claim_lost");
      let s:Awaited<ReturnType<PostgresAtendeLicenseRepository["restorationContext"]>>|null=null;
      try{s=await this.restorationContext(tx,context,product,d.terms.input,now);if(s.hash!==claim.snapshotHash||nativeFingerprint(s.terms)!==nativeFingerprint(d.terms))s=null;}catch{s=null;}
      const observed=s?outcome:"canonical_changed",expected=d.operation_kind==="REACTIVATE"?"settled_verified":"reversed_verified";
      await tx.query(`INSERT INTO fmcc_audit_event(id,tenant_id,actor_id,actor_type,action,resource_type,resource_id,result,correlation_id,metadata,occurred_at)
        VALUES($1,$2,$3,'user','atende.license.restoration_observed','atende_license_decision',$4,$5,$6,$7,$8)`,
        [claim.claim,context.tenantId,context.userId,d.id,observed===expected?"success":"failure",context.correlationId,{productId:product,invoiceId:d.invoice_id,
          action:d.operation_kind,snapshotSha256:claim.snapshotHash,outcome:observed,verifiedAt:now.toISOString()},now]);
      if(!s||observed!==expected){
        await tx.query("UPDATE fmcc_atende_native_license_decision SET proof_state='needs_attention',proof_outcome=$4,proof_claim=NULL WHERE tenant_id=$1 AND product_id=$2 AND id=$3",[context.tenantId,product,d.id,observed]);
        return {decisionId:d.id,commandId:null,state:"needs_attention"};
      }
      const req=buildRestoration(d.terms,this.restorationObservation(d.terms,claim.claim,now.toISOString()),{commandId:d.command_id,decisionId:d.id},now),body=commandLicenseCanonicalJson(req);
      await tx.query(`INSERT INTO fmcc_atende_native_license_outbox(id,tenant_id,product_id,license_id,decision_id,invoice_id,operation_kind,revision,body,body_sha256)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,[d.command_id,context.tenantId,product,d.license_id,d.id,d.invoice_id,d.operation_kind,req.revision,body,commandLicenseSha256(body)]);
      await tx.query("UPDATE fmcc_atende_native_license_decision SET proof_state='verified',proof_outcome=$4,verified_at=$5,proof_claim=NULL,proof_revision=proof_revision+1 WHERE tenant_id=$1 AND product_id=$2 AND id=$3",[context.tenantId,product,d.id,expected,now]);
      await this.audit(tx,context,"restoration_enqueued",d.command_id);
      return {decisionId:d.id,commandId:d.command_id,state:"pending"};
    });
  }
  private async restorationAuthority(tx:PoolClient,context:TenantContext,o:AtendeOutboxRow,d:RestorationDecisionRow,now:Date,mutation:boolean){
    const b=await this.binding(tx,context.tenantId,o.product_id,o.license_id),c=await this.canonical(tx,context.tenantId,o.product_id,d.invoice_id,b.source_id);
    canonicalAuthority(c,false,true);
    const req=parseCommandLicenseTransitionBody(Buffer.from(o.body)),obs=req.financial_reference,terms=d.terms;
    const expected=d.operation_kind==="REACTIVATE"?"settled_verified":"reversed_verified";
    if(o.operation_kind!==d.operation_kind||req.action!==d.operation_kind||o.invoice_id!==d.invoice_id||d.license_id!==b.id||
      !obs||obs.kind!==expected||obs.invoice_id!==d.invoice_id||req.decision_id!==d.id||req.command_id!==o.id||req.license_id!==b.id||
      req.revision!==o.revision||req.expected_revision!==terms.snapshot.revision||req.expected_projection_sha256!==terms.snapshot.projectionHash||
      !sameCommandLicenseScope(req.scope,terms.snapshot.scope)||req.scope.command_tenant_id!==context.tenantId||req.scope.command_product_id!==o.product_id||
      b.source_id!==c.source.id||b.customer_id!==c.customer_id||b.subscription_id!==c.subscription_id||b.customer_binding_id!==c.customer_binding_id||
      b.local_tenant_id!==c.local_tenant_id||nativeFingerprint(c.source)!==d.source_snapshot_hash||nativeFingerprint(terms.input)!==d.input_hash||
      nativeFingerprint(req.plan_binding)!==nativeFingerprint(terms.snapshot.planBinding)||commandLicenseSha256(o.body)!==o.body_sha256)deny("scope_changed");
    if(mutation){
      const s=await this.restorationContext(tx,context,o.product_id,terms.input,now);
      if(d.proof_state!=="verified"||d.proof_outcome!==expected||!d.verified_at||obs.observed_at!==d.verified_at.toISOString()||
        s.hash!==d.canonical_snapshot_hash||nativeFingerprint(s.terms)!==nativeFingerprint(terms))deny("restoration_authority_changed");
      const evidence=await tx.query("SELECT 1 FROM fmcc_audit_event WHERE id=$1 AND tenant_id=$2 AND resource_id=$3 AND action='atende.license.restoration_observed' AND result='success' AND metadata->>'snapshotSha256'=$4 AND metadata->>'action'=$5",[obs.observation_id,context.tenantId,d.id,s.hash,d.operation_kind]);
      if(evidence.rowCount!==1)deny("restoration_financial_evidence_denied");
      if(commandLicenseCanonicalJson(buildRestoration(terms,this.restorationObservation(terms,obs.observation_id,obs.observed_at),{commandId:o.id,decisionId:d.id},now))!==o.body)deny("restoration_authority_changed");
    }
    return {source:c.source,b,c};
  }
  async publishMapping(context: TenantContext, productId: string, input: AtendeMappingInput): Promise<MappingRow> {
    return this.tx(async tx => {
      await this.lock(tx, context.tenantId, productId);
      // Same lock as canonical invoice preparation: an older invoice cannot be retroactively mapped.
      await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [["fmcc.billing.plan-map.v1", context.tenantId, productId, input.planCode].join(":")]);
      const plan = (await tx.query<{ id: string; amount_minor: string; currency: string; interval: string; name: string }>(
        `SELECT pl.id,pl.amount_minor::text,pl.currency,pl.interval,pl.name FROM fmcc_billing_product_plan pl
         JOIN fmcc_product_definition p ON p.tenant_id=pl.tenant_id AND p.id=pl.product_id
         WHERE pl.tenant_id=$1 AND pl.product_id=$2 AND pl.plan_code=$3 AND pl.status='active'
         AND p.slug='atendevendeia' AND p.status='active' FOR UPDATE OF pl,p`, [context.tenantId, productId, input.planCode])).rows[0];
      if (!plan || plan.currency !== "BRL" || !Number.isSafeInteger(Number(plan.amount_minor)) || Number(plan.amount_minor) <= 0) deny("offer_invalid");
      const existing = (await tx.query<MappingRow>("SELECT * FROM fmcc_atende_native_license_mapping WHERE tenant_id=$1 AND product_id=$2 AND plan_code=$3", [context.tenantId, productId, input.planCode])).rows[0];
      if (existing) {
        if (existing.plan_id !== plan.id || existing.amount_minor !== plan.amount_minor || existing.interval !== plan.interval ||
          existing.plan_name !== plan.name || existing.local_plan_code !== input.localPlanCode || existing.source_ref !== input.sourceRef)
          deny("mapping_immutable");
        return existing;
      }
      const row = (await tx.query<MappingRow>(`INSERT INTO fmcc_atende_native_license_mapping
        (tenant_id,product_id,plan_id,plan_code,local_plan_code,catalog_version,catalog_sha256,amount_minor,currency,interval,plan_name,source_ref,actor_id)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
      [context.tenantId, productId, plan.id, input.planCode, input.localPlanCode, ATENDE_T12_VERSION, ATENDE_T12_SHA256,
        plan.amount_minor, plan.currency, plan.interval, plan.name, input.sourceRef, context.userId])).rows[0];
      await this.audit(tx, context, "mapping_published", row.id); return row;
    });
  }
  private async assertRenewalPredecessor(tx:PoolClient,context:TenantContext,b:BindingRow):Promise<void>{
    if(b.last_revision<1||!b.projection_sha256||b.review_required)deny("renewal_existing_license_required");
    const prior=(await tx.query<AtendeOutboxRow>(`SELECT * FROM fmcc_atende_native_license_outbox WHERE tenant_id=$1 AND product_id=$2 AND license_id=$3 AND revision=$4 AND state<>'superseded' FOR UPDATE`,[context.tenantId,b.product_id,b.id,b.last_revision])).rows;
    if(prior.length!==1||prior[0].state!=="delivered"||prior[0].review_required||prior[0].receipt?.projection_sha256!==b.projection_sha256||!await this.settlementUnchanged(tx,context,prior[0]))deny("renewal_predecessor_review_required");
  }
  async prepare(context: TenantContext, productId: string, input: AtendePrepareInput, now: Date): Promise<GrantDecisionRow> {
    return this.tx(async tx => {
      await this.lock(tx, context.tenantId, productId);
      const inputHash = nativeFingerprint(input);
      const prior = (await tx.query<DecisionRow>("SELECT * FROM fmcc_atende_native_license_decision WHERE tenant_id=$1 AND operation_id=$2 FOR UPDATE", [context.tenantId, input.operationId])).rows[0];
      if (prior) {
        if (prior.product_id !== productId || prior.operation_kind !== "GRANT" || prior.input_hash !== inputHash) deny("operation_conflict");
        return prior;
      }
      const reserved=await tx.query("SELECT 1 FROM fmcc_atende_native_license_decision WHERE tenant_id=$1 AND product_id=$2 AND invoice_id=$3 AND operation_kind IN ('MIGRATE_PLAN','REACTIVATE') LIMIT 1",[context.tenantId,productId,input.invoiceId]);
      if(reserved.rowCount)deny("migration_invoice_reserved");
      const c = await this.canonical(tx, context.tenantId, productId, input.invoiceId, input.sourceId);
      canonicalAuthority(c, false);
      if (input.providerCustomerRef !== c.provider_customer_ref) deny("canonical_payer_mismatch");
      const mapping = await this.mapping(tx, context.tenantId, productId, input.mappingId); frozenMapping(c, mapping);
      if (c.invoice_period_end && c.invoice_period_end.toISOString() !== input.periodEnd) deny("invoice_period_conflict");
      let binding = (await tx.query<BindingRow>("SELECT * FROM fmcc_atende_native_license_binding WHERE tenant_id=$1 AND product_id=$2 AND local_tenant_id=$3 FOR UPDATE", [context.tenantId, productId, c.local_tenant_id])).rows[0];
      if (!binding) binding = (await tx.query<BindingRow>(`INSERT INTO fmcc_atende_native_license_binding
        (tenant_id,product_id,source_id,customer_id,customer_binding_id,subscription_id,local_tenant_id,mapping_id)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`, [context.tenantId, productId, input.sourceId, c.customer_id,
        c.customer_binding_id, c.subscription_id, c.local_tenant_id, mapping.id])).rows[0];
      if (binding.lifecycle_status !== "ACTIVE" || binding.mapping_id !== mapping.id || binding.source_id !== input.sourceId || binding.customer_id !== c.customer_id ||
        binding.customer_binding_id !== c.customer_binding_id || binding.subscription_id !== c.subscription_id || binding.review_required)
        deny("license_binding_conflict");
      if (binding.last_revision > 0 && (c.subscription_status !== "active" || input.adoptionReference !== null ||
        input.expectedProjectionSha256 !== null)) deny("same_plan_active_extension_required");
      const unresolved = await tx.query(`SELECT 1 FROM fmcc_atende_native_license_decision d
        LEFT JOIN fmcc_atende_native_license_outbox o ON o.tenant_id=d.tenant_id AND o.id=d.command_id
        WHERE d.tenant_id=$1 AND d.license_id=$2 AND (o.id IS NULL OR o.state<>'delivered' OR o.review_required IS NOT NULL) AND NOT ((d.operation_kind='SUSPEND' AND (d.proof_state='superseded' OR (d.proof_state='needs_attention' AND o.id IS NULL))) OR (d.operation_kind IN ('MIGRATE_PLAN','REACTIVATE','REFUND_REVOKE') AND d.proof_state='superseded' AND EXISTS (SELECT 1 FROM fmcc_atende_native_license_decision replacement WHERE replacement.tenant_id=d.tenant_id AND replacement.product_id=d.product_id AND replacement.license_id=d.license_id AND replacement.invoice_id=d.invoice_id AND replacement.operation_kind=d.operation_kind AND replacement.proof_state<>'superseded'))) LIMIT 1`, [context.tenantId, binding.id]);
      if (unresolved.rowCount) deny("prior_command_unresolved");
      if(input.lifecycleOperation==="RENEW"){
        if(c.subscription_status!=="active"||!c.invoice_period_end||c.invoice_period_end.toISOString()!==input.periodEnd)deny("renewal_terms_invalid");
        await this.assertRenewalPredecessor(tx,context,binding);
      }
      const period = projectAtendePaidPeriod({ renewal:input.lifecycleOperation==="RENEW",paidStart: input.periodStart, paidEnd: input.periodEnd,
        lastRevision: binding.last_revision, currentStart: iso(binding.period_start), currentEnd: iso(binding.period_end) }, now);
      const terms: DecisionTerms = { ...input, expectedRevision: binding.last_revision,
        expectedFingerprint: binding.last_revision === 0 ? input.expectedProjectionSha256 : binding.projection_sha256,
        projectionStart: period.start, projectionEnd: period.end };
      const row = (await tx.query<GrantDecisionRow>(`INSERT INTO fmcc_atende_native_license_decision
        (tenant_id,product_id,license_id,invoice_id,operation_id,command_id,input_hash,terms,source_snapshot_hash,actor_id)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`, [context.tenantId, productId, binding.id, input.invoiceId,
        input.operationId, randomUUID(), inputHash, terms, nativeFingerprint(c.source), context.userId])).rows[0];
      await this.audit(tx, context, "terms_approved", row.id); return row;
    });
  }
  async claimProof(context: TenantContext, productId: string, decisionId: string, now: Date,renewalRecoveryJobId?:string): Promise<AtendeProofClaim> {
    return this.tx(async tx => {
      await this.lock(tx, context.tenantId, productId);
      const d = await this.decision(tx, context.tenantId, productId, decisionId);
      if (d.operation_kind !== "GRANT") deny("financial_proof_not_applicable");
      if(renewalRecoveryJobId)await this.assertRenewalRecovery(tx,context,productId,renewalRecoveryJobId,d,now,false);
      if (d.proof_state === "checking" && d.proof_claimed_at && now.getTime() - d.proof_claimed_at.getTime() < ATENDE_LICENSE_LEASE_MS) deny("proof_in_progress");
      const inFlight = await tx.query("SELECT 1 FROM fmcc_atende_native_license_outbox WHERE tenant_id=$1 AND id=$2 AND state='processing' AND lease_until>$3", [context.tenantId, d.command_id, now]);
      if (inFlight.rowCount) deny("delivery_in_progress");
      const c = await this.canonical(tx, context.tenantId, productId, d.invoice_id, d.terms.sourceId); canonicalAuthority(c, true);
      const b = await this.binding(tx, context.tenantId, productId, d.license_id);
      this.decisionScope(c, d, b);
      frozenMapping(c, await this.mapping(tx, context.tenantId, productId, b.mapping_id));
      if (nativeFingerprint(c.source) !== d.source_snapshot_hash) deny("source_changed");
      const snapshotHash = financialFingerprint(c), claim = randomUUID();
      await tx.query("UPDATE fmcc_atende_native_license_decision SET proof_state='checking',proof_outcome=NULL,verified_at=NULL,proof_claim=$4,proof_claimed_at=$5,canonical_snapshot_hash=$6 WHERE tenant_id=$1 AND product_id=$2 AND id=$3",
        [context.tenantId, productId, decisionId, claim, now, snapshotHash]);
      await this.audit(tx, context, "settlement_readback_started", decisionId);
      if(renewalRecoveryJobId)await this.renewalRecoveryAudit(tx,context,productId,renewalRecoveryJobId,d.command_id,"started",now);
      return { claim, decision: d, canonical: c, snapshotHash,...(renewalRecoveryJobId?{renewalRecoveryJobId}:{}) };
    });
  }
  async completeProof(context: TenantContext, claim: AtendeProofClaim, outcome: string, now: Date,job?:LifecycleJobRow): Promise<{ decisionId: string; commandId: string | null; state: string }> {
    return this.tx(async tx => {
      const { decision } = claim; await this.lock(tx, context.tenantId, decision.product_id);
      if(job)await this.assertJobCompletion(tx,context,job,claim.decision.id,claim.decision.operation_id,claim.decision.license_id,claim.decision.product_id,now);
      const d = await this.decision(tx, context.tenantId, decision.product_id, decision.id);
      if (d.operation_kind !== "GRANT") deny("financial_proof_not_applicable");
      if(claim.renewalRecoveryJobId)await this.assertRenewalRecovery(tx,context,d.product_id,claim.renewalRecoveryJobId,d,now,true);
      if (d.proof_claim !== claim.claim || d.proof_state !== "checking" || !d.proof_claimed_at ||
        now.getTime() - d.proof_claimed_at.getTime() >= ATENDE_LICENSE_LEASE_MS) deny("proof_claim_lost");
      let current: AtendeCanonical | null = null;
      try {
        current = await this.canonical(tx, context.tenantId, d.product_id, d.invoice_id, d.terms.sourceId);
        canonicalAuthority(current, true);
        if (financialFingerprint(current) !== claim.snapshotHash) current = null;
      } catch { current = null; }
      if (outcome !== "settled_verified" || !current) {
        await tx.query("UPDATE fmcc_atende_native_license_decision SET proof_state='needs_attention',proof_outcome=$4,proof_claim=NULL WHERE tenant_id=$1 AND product_id=$2 AND id=$3",
          [context.tenantId, d.product_id, d.id, current ? outcome : "canonical_changed"]);
        await this.audit(tx, context, "settlement_not_authorized", d.id);
        await this.evidenceAudit(tx, context, claim, current ? outcome : "canonical_changed", now);
        return { decisionId: d.id, commandId: null, state: "needs_attention" };
      }
      const b = await this.binding(tx, context.tenantId, d.product_id, d.license_id);
      this.decisionScope(current, d, b);
      const m = await this.mapping(tx, context.tenantId, d.product_id, b.mapping_id); frozenMapping(current, m);
      const existing = (await tx.query<AtendeOutboxRow>("SELECT * FROM fmcc_atende_native_license_outbox WHERE tenant_id=$1 AND id=$2 FOR UPDATE", [context.tenantId, d.command_id])).rows[0];
      if (!existing) {
        if (b.lifecycle_status !== "ACTIVE" || b.last_revision !== d.terms.expectedRevision || b.review_required) deny("revision_changed");
        if(d.terms.lifecycleOperation==="RENEW")await this.assertRenewalPredecessor(tx,context,b);
        projectAtendePaidPeriod({ renewal:d.terms.lifecycleOperation==="RENEW",paidStart: d.terms.periodStart, paidEnd: d.terms.periodEnd,
          lastRevision: b.last_revision, currentStart: iso(b.period_start), currentEnd: iso(b.period_end) }, now);
        const request: CommandLicenseApplyRequest = {
          schema_version: d.terms.lifecycleOperation==="RENEW"?COMMAND_LICENSE_RENEW_SCHEMA:COMMAND_LICENSE_APPLY_SCHEMA, product_code: "ATENDEVENDEIA", command_id: d.command_id,
          scope: { command_tenant_id: context.tenantId, command_product_id: d.product_id, command_source_id: b.source_id,
            command_customer_id: b.customer_id, customer_binding_id: b.customer_binding_id,
            command_subscription_id: b.subscription_id, local_tenant_id: b.local_tenant_id },
          license_id: b.id, revision: d.terms.expectedRevision + 1, expected_revision: d.terms.expectedRevision,
          expected_projection_sha256: d.terms.expectedFingerprint,
          plan_binding: { mapping_id: m.id, mapping_revision: m.mapping_revision, commercial_plan_code: m.plan_code,
            commercial_plan_revision: m.commercial_plan_revision, local_plan_code: m.local_plan_code,
            catalog_version: m.catalog_version, catalog_sha256: m.catalog_sha256 },
          period_start: d.terms.projectionStart, period_end: d.terms.projectionEnd,
          settlement_reference: { invoice_id: d.invoice_id, decision_id: d.id, period_start: d.terms.periodStart, period_end: d.terms.periodEnd },
          adoption_reference: d.terms.adoptionReference,
        };
        const body = commandLicenseCanonicalJson(request); parseCommandLicenseApplyBody(Buffer.from(body));
        await tx.query(`INSERT INTO fmcc_atende_native_license_outbox(id,tenant_id,product_id,license_id,decision_id,invoice_id,revision,body,body_sha256)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [d.command_id, context.tenantId, d.product_id, b.id, d.id, d.invoice_id,
          request.revision, body, commandLicenseSha256(body)]);
        await this.audit(tx, context, "command_enqueued", d.command_id);
      }
      await tx.query("UPDATE fmcc_atende_native_license_decision SET proof_state='verified',proof_outcome='settled_verified',verified_at=$4,proof_claim=NULL,proof_revision=proof_revision+1 WHERE tenant_id=$1 AND product_id=$2 AND id=$3",
        [context.tenantId, d.product_id, d.id, now]);
      // A pre-I/O block has no delivery uncertainty. A new financial observation
      // may reopen the exact frozen command; UNKNOWN/attempted commands never do.
      const reopened = existing?.state === "blocked" && existing.attempts === 0 && existing.receipt === null;
      if (reopened) await tx.query("UPDATE fmcc_atende_native_license_outbox SET state='pending',last_error=NULL WHERE tenant_id=$1 AND id=$2 AND state='blocked' AND attempts=0 AND receipt IS NULL", [context.tenantId, d.command_id]);
      if (existing?.state === "unknown" && existing.receipt === null && existing.review_required === "canonical_changed") {
        await tx.query("UPDATE fmcc_atende_native_license_outbox SET review_required=NULL WHERE tenant_id=$1 AND id=$2 AND state='unknown' AND receipt IS NULL", [context.tenantId, d.command_id]);
        await this.audit(tx, context, "pre_delivery_review_resolved", d.command_id);
      }
      await this.audit(tx, context, "settlement_verified", d.id);
      await this.evidenceAudit(tx, context, claim, "settled_verified", now);
      if(claim.renewalRecoveryJobId)await this.renewalRecoveryAudit(tx,context,d.product_id,claim.renewalRecoveryJobId,d.command_id,"completed",now);
      return { decisionId: d.id, commandId: d.command_id, state: reopened ? "pending" : existing?.state ?? "pending" };
    });
  }
  private async currentAuthority(tx: PoolClient, context: TenantContext, o: AtendeOutboxRow, now: Date, mutation: boolean): Promise<NativeLicenseSource> {
    const d = await this.decision(tx, context.tenantId, o.product_id, o.decision_id);
    if (d.operation_kind === "SUSPEND") return (await this.suspensionAuthority(tx,context,o,d,now,mutation)).source;
    if (d.operation_kind === "CANCEL") return (await this.cancellationAuthority(tx,context,o,d,now,mutation)).source;
    if(d.operation_kind==="MIGRATE_PLAN")return (await this.migrationAuthority(tx,context,o,d,now,mutation)).source;
    if(d.operation_kind==="REACTIVATE"||d.operation_kind==="REFUND_REVOKE")return (await this.restorationAuthority(tx,context,o,d,now,mutation)).source;
    if(o.operation_kind!=="GRANT"||o.invoice_id!==d.invoice_id)deny("scope_changed");
    const c = await this.canonical(tx, context.tenantId, o.product_id, d.invoice_id, d.terms.sourceId);
    // Historical receipt queries retain current source/scope authorization, but do not require
    // a new payment grant. A refund must not erase proof of an earlier remote application.
    canonicalAuthority(c, mutation, !mutation);
    if (nativeFingerprint(c.source) !== d.source_snapshot_hash) deny("source_changed");
    const b = await this.binding(tx, context.tenantId, o.product_id, o.license_id);
    if (b.source_id !== c.source.id || b.customer_id !== c.customer_id || b.subscription_id !== c.subscription_id ||
      b.customer_binding_id !== c.customer_binding_id || b.local_tenant_id !== c.local_tenant_id) deny("scope_changed");
    if (mutation) {
      this.decisionScope(c, d, b);
      frozenMapping(c, await this.mapping(tx, context.tenantId, o.product_id, b.mapping_id));
      if (d.proof_state !== "verified" || d.proof_outcome !== "settled_verified" || !d.verified_at ||
        now.getTime() < d.verified_at.getTime() || now.getTime() - d.verified_at.getTime() > ATENDE_LICENSE_PROOF_TTL_MS ||
        financialFingerprint(c) !== d.canonical_snapshot_hash) deny("fresh_settlement_required");
      if (b.lifecycle_status !== "ACTIVE" || b.last_revision !== d.terms.expectedRevision || b.review_required) deny("revision_changed");
      if(d.terms.lifecycleOperation==="RENEW")await this.assertRenewalPredecessor(tx,context,b);
      projectAtendePaidPeriod({ renewal:d.terms.lifecycleOperation==="RENEW",paidStart: d.terms.periodStart, paidEnd: d.terms.periodEnd,
        lastRevision: b.last_revision, currentStart: iso(b.period_start), currentEnd: iso(b.period_end) }, now);
    }
    return c.source;
  }
  private async confirmedRevocation(tx:PoolClient,context:TenantContext,o:AtendeOutboxRow,b:BindingRow){
    if(!o.invoice_id||b.lifecycle_status!=="CANCELLED"||b.last_revision<=o.revision||b.review_required)return false;
    const r=await tx.query(`SELECT 1 FROM fmcc_atende_native_license_outbox x JOIN fmcc_atende_native_license_decision d ON d.tenant_id=x.tenant_id AND d.product_id=x.product_id AND d.id=x.decision_id
      WHERE x.tenant_id=$1 AND x.product_id=$2 AND x.license_id=$3 AND x.invoice_id=$4 AND x.revision=$5
        AND x.operation_kind='REFUND_REVOKE' AND x.state='delivered' AND x.review_required IS NULL AND x.receipt->>'projection_sha256'=$6
        AND d.operation_kind='REFUND_REVOKE' AND d.proof_state='verified' AND d.proof_outcome='reversed_verified'`,
      [context.tenantId,o.product_id,o.license_id,o.invoice_id,b.last_revision,b.projection_sha256]);
    return r.rowCount===1;
  }
  private async settlementUnchanged(tx: PoolClient, context: TenantContext, o: AtendeOutboxRow, now = new Date(), suspensionPredecessor = false): Promise<boolean> {
    try {
      const d = await this.decision(tx, context.tenantId, o.product_id, o.decision_id);
      if(d.operation_kind==="SUSPEND"){
        const historical=await this.suspensionAuthority(tx,context,o,d,now,false);
        if(historical.b.last_revision>o.revision&&o.receipt&&!o.review_required&&d.proof_state==="verified"&&d.proof_outcome==="unpaid_verified")return true;
        if(historical.b.last_revision===o.revision&&historical.b.lifecycle_status==="PAST_DUE"&&historical.subscriptionStatus==="past_due"&&
          o.receipt?.projection_sha256===historical.b.projection_sha256&&!o.review_required)return true;
        await this.suspensionAuthority(tx,context,o,d,now,true);return true;
      }
      if(d.operation_kind==="CANCEL"){
        const historical=await this.cancellationAuthority(tx,context,o,d,now,false);
        if(historical.b.last_revision===o.revision && historical.b.lifecycle_status==="CANCELLED" && historical.subscriptionStatus==="cancelled" &&
          o.receipt?.projection_sha256===historical.b.projection_sha256)return true;
        await this.cancellationAuthority(tx,context,o,d,now,true);return true;
      }
      if(d.operation_kind==="MIGRATE_PLAN"){
        const h=await this.migrationAuthority(tx,context,o,d,now,false);
        if(h.b.last_revision>=o.revision&&o.receipt){
          if(await this.confirmedRevocation(tx,context,o,h.b))return true;
          return d.proof_state==="verified"&&d.proof_outcome==="settled_verified"&&h.c.invoice_status==="paid"&&h.c.payment_status==="received"&&
            (financialFingerprint(h.c)===d.canonical_snapshot_hash||
              (["past_due","cancelled"].includes(h.c.subscription_status)&&financialFingerprint({...h.c,subscription_status:"active"})===d.canonical_snapshot_hash))&&
            (h.b.last_revision>o.revision||(h.b.mapping_id===d.terms.input.targetMappingId&&h.b.projection_sha256===o.receipt.projection_sha256));
        }
        await this.migrationAuthority(tx,context,o,d,now,true);return true;
      }
      if(d.operation_kind==="REACTIVATE"||d.operation_kind==="REFUND_REVOKE"){
        const h=await this.restorationAuthority(tx,context,o,d,now,false),reactivate=d.operation_kind==="REACTIVATE";
        if(h.b.last_revision>=o.revision&&o.receipt){
          if(reactivate&&await this.confirmedRevocation(tx,context,o,h.b))return true;
          const terminal=reactivate?"ACTIVE":"CANCELLED";
          return d.proof_state==="verified"&&d.proof_outcome===(reactivate?"settled_verified":"reversed_verified")&&
            (h.b.last_revision>o.revision||h.b.lifecycle_status===terminal&&h.b.projection_sha256===o.receipt.projection_sha256)&&!o.review_required&&
            (reactivate?h.c.invoice_status==="paid"&&h.c.payment_status==="received":h.c.invoice_status==="refunded"&&h.c.payment_status==="refunded");
        }
        await this.restorationAuthority(tx,context,o,d,now,true);return true;
      }
      if(o.operation_kind!=="GRANT"||o.invoice_id!==d.invoice_id)return false;
      const c = await this.canonical(tx, context.tenantId, o.product_id, d.invoice_id, d.terms.sourceId);
      const binding=await this.binding(tx,context.tenantId,o.product_id,o.license_id);
      if(o.receipt&&await this.confirmedRevocation(tx,context,o,binding))return true;
      const snapshotMatches=financialFingerprint(c)===d.canonical_snapshot_hash ||
        (((binding.lifecycle_status==="CANCELLED" && binding.last_revision>o.revision && c.subscription_status==="cancelled") ||
          (c.subscription_status==="past_due"&&(suspensionPredecessor||binding.lifecycle_status==="PAST_DUE")&&binding.last_revision>=o.revision)) &&
          ["active","pending"].some(status=>financialFingerprint({...c,subscription_status:status})===d.canonical_snapshot_hash));
      // Historical delivery is independent from new-mutation preconditions such as
      // current active period, next revision and proof freshness.
      return c.invoice_status === "paid" && c.payment_status === "received" &&
        d.proof_state === "verified" && d.proof_outcome === "settled_verified" &&
        snapshotMatches;
    } catch { return false; }
  }
  private async assertWorkerJobWindow(tx:PoolClient,context:TenantContext,o:AtendeOutboxRow,now:Date){
    if(context.userId!=="system-atende-license-worker")return;
    const j=(await tx.query<LifecycleJobRow>(`SELECT j.* FROM fmcc_atende_native_lifecycle_job j
      JOIN fmcc_atende_native_license_decision d ON d.tenant_id=j.tenant_id AND d.product_id=j.product_id AND d.license_id=j.license_id
      WHERE j.tenant_id=$1 AND j.product_id=$2 AND j.license_id=$3 AND d.id=$4
      AND (j.command_id=$5 OR j.input#>>'{operation,decisionId}'=d.id::text OR j.input#>>'{operation,input,operationId}'=d.operation_id::text)
      ORDER BY j.created_at DESC,j.id DESC LIMIT 1 FOR UPDATE OF j`,[context.tenantId,o.product_id,o.license_id,o.decision_id,o.id])).rows[0];
    if(j&&(j.state!=="admitted"||j.run_at>now||j.expires_at<=now||nativeFingerprint(parseLifecycleJob(j.input))!==j.input_sha256))deny("lifecycle_job_window_expired");
  }
  async claimDelivery(context: TenantContext, productId: string, commandId: string, kind: CommandLicenseKind, now: Date, retryExact = false, allowCancellation = false, allowSuspension = false, allowMigration = false, allowRestoration = false): Promise<AtendeDeliveryClaim> {
    return this.tx(async tx => {
      await this.lock(tx, context.tenantId, productId);
      const o = (await tx.query<AtendeOutboxRow>("SELECT * FROM fmcc_atende_native_license_outbox WHERE tenant_id=$1 AND product_id=$2 AND id=$3 FOR UPDATE", [context.tenantId, productId, commandId])).rows[0];
      if (!o) deny("command_missing");
      if(kind==="apply")await this.assertWorkerJobWindow(tx,context,o,now);
      if(kind==="apply"&&o.operation_kind==="CANCEL"&&!allowCancellation)deny("cancellation_disabled",503);
      if(kind==="apply"&&o.operation_kind==="SUSPEND"&&!allowSuspension)deny("suspension_disabled",503);
      if(kind==="apply"&&["REACTIVATE","REFUND_REVOKE"].includes(o.operation_kind)&&!allowRestoration)deny("restoration_disabled",503);
      if(kind==="apply"&&o.operation_kind==="MIGRATE_PLAN"&&!allowMigration)deny("migration_disabled",503);
      if(retryExact&&["REACTIVATE","REFUND_REVOKE"].includes(o.operation_kind))deny("restoration_reconciliation_required");
      if(retryExact&&o.operation_kind==="MIGRATE_PLAN")deny("migration_reconciliation_required");
      if(retryExact&&o.operation_kind==="SUSPEND")deny("suspension_reconciliation_required");
      if (o.state === "processing" && o.lease_until && o.lease_until > now) deny("delivery_in_progress");
      if (o.state === "processing") {
        o.state = "unknown";
        await tx.query("UPDATE fmcc_atende_native_license_outbox SET state='unknown',last_error='lease_expired',claim_token=NULL,lease_until=NULL WHERE tenant_id=$1 AND id=$2", [context.tenantId, o.id]);
      }
      if (kind === "apply" && !retryExact && o.state !== "pending") deny("receipt_reconciliation_required");
      if (kind === "receipt" && !["unknown", "delivered", "blocked"].includes(o.state)) deny("receipt_not_due");
      if (kind === "apply" && (o.apply_attempts >= ATENDE_LICENSE_MAX_APPLY_ATTEMPTS ||
        (o.next_apply_at !== null && o.next_apply_at > now))) deny(o.apply_attempts >= ATENDE_LICENSE_MAX_APPLY_ATTEMPTS ? "apply_budget_exhausted" : "apply_backoff_required");
      if (kind === "receipt" && (o.readback_attempts >= ATENDE_LICENSE_MAX_RECEIPT_ATTEMPTS ||
        (o.next_receipt_at !== null && o.next_receipt_at > now))) deny(o.readback_attempts >= ATENDE_LICENSE_MAX_RECEIPT_ATTEMPTS ? "receipt_budget_exhausted" : "receipt_backoff_required");
      if(kind==="fence"){
        if(!(o.operation_kind==="SUSPEND"&&allowSuspension||o.operation_kind==="MIGRATE_PLAN"&&allowMigration||["REACTIVATE","REFUND_REVOKE"].includes(o.operation_kind)&&allowRestoration)||!["unknown","blocked"].includes(o.state)||o.receipt||o.fence||
          o.apply_attempts<1||o.fence_attempts>=12||(o.next_fence_at&&o.next_fence_at>now))deny("suspension_fence_denied");
        const d=await this.decision(tx,context.tenantId,productId,o.decision_id);
        if(d.operation_kind!==o.operation_kind||!d.verified_at||now.getTime()-d.verified_at.getTime()<=ATENDE_LICENSE_PROOF_TTL_MS)deny("suspension_fence_not_due");
      }
      const source = await this.currentAuthority(tx, context, o, now, kind === "apply");
      if (commandLicenseSha256(o.body) !== o.body_sha256) deny("immutable_body_corrupt");
      const apply = parseCommandLicenseMutationBody(Buffer.from(o.body));
      if(apply.schema_version===COMMAND_LICENSE_TRANSITION_SCHEMA ? apply.action!==o.operation_kind : o.operation_kind!=="GRANT")deny("immutable_body_corrupt");
      if (retryExact) {
        const d = await this.decision(tx, context.tenantId, productId, o.decision_id), current = o.last_not_found_current;
        if (kind !== "apply" || o.state !== "unknown" || o.receipt !== null || o.apply_attempts < 1 ||
          !o.last_not_found_at || now.getTime() < o.last_not_found_at.getTime() ||
          now.getTime() - o.last_not_found_at.getTime() > ATENDE_LICENSE_PROOF_TTL_MS ||
          !current || (d.operation_kind==="GRANT" && (!d.verified_at || d.verified_at < o.last_not_found_at || o.last_not_found_proof_revision === null ||
          d.proof_revision <= o.last_not_found_proof_revision))) deny("retry_exact_not_authorized");
        const compatible = apply.schema_version!==COMMAND_LICENSE_TRANSITION_SCHEMA && apply.expected_revision === 0
          ? apply.adoption_reference === null
            ? current.integrity === "ABSENT" && current.revision === null && current.projection_sha256 === null
            : current.integrity === "UNMANAGED" && current.revision === null && current.projection_sha256 === apply.expected_projection_sha256
          : current.integrity === "CONSISTENT" && current.revision === apply.expected_revision && current.projection_sha256 === apply.expected_projection_sha256;
        if (!compatible) deny("retry_projection_changed");
      }
      const claim = randomUUID();
      const row = (await tx.query<AtendeOutboxRow>(`UPDATE fmcc_atende_native_license_outbox SET state='processing',claim_token=$3,lease_until=$4,attempts=attempts+1,
        apply_attempts=apply_attempts+$5,readback_attempts=readback_attempts+$6,fence_attempts=fence_attempts+$8,
        next_fence_at=CASE WHEN $8=1 THEN $7::timestamptz ELSE next_fence_at END,
        next_apply_at=CASE WHEN $5=1 THEN $7::timestamptz ELSE next_apply_at END,
        next_receipt_at=CASE WHEN $6=1 THEN $7::timestamptz ELSE next_receipt_at END,
        last_not_found_at=CASE WHEN $5=1 THEN NULL ELSE last_not_found_at END,
        last_not_found_current=CASE WHEN $5=1 THEN NULL ELSE last_not_found_current END,
        last_not_found_proof_revision=CASE WHEN $5=1 THEN NULL ELSE last_not_found_proof_revision END
        WHERE tenant_id=$1 AND id=$2 RETURNING *`,
        [context.tenantId, o.id, claim, new Date(now.getTime() + ATENDE_LICENSE_LEASE_MS), kind === "apply" ? 1 : 0,
          kind === "receipt" ? 1 : 0, new Date(now.getTime() + atendeLicenseBackoff(kind === "apply" ? o.apply_attempts + 1 : kind==="fence"?o.fence_attempts+1:o.readback_attempts + 1)),kind==="fence"?1:0])).rows[0];
      await this.audit(tx, context, kind==="fence"?"suspension_fence_started":kind === "receipt" ? "receipt_readback_started" : retryExact ? "retry_exact_started" : "dispatch_started", o.id);
      return { outbox: row, apply, source, claim, kind };
    });
  }
  async revalidateDelivery(context: TenantContext, claim: AtendeDeliveryClaim, now: Date, postIO = false): Promise<void> {
    await this.tx(async tx => {
      await this.lock(tx, context.tenantId, claim.outbox.product_id);
      const o = (await tx.query<AtendeOutboxRow>("SELECT * FROM fmcc_atende_native_license_outbox WHERE tenant_id=$1 AND id=$2 FOR UPDATE", [context.tenantId, claim.outbox.id])).rows[0];
      if (!o || o.claim_token !== claim.claim || o.state !== "processing" || !o.lease_until || o.lease_until <= now) deny("delivery_claim_lost");
      if(claim.kind==="apply"&&!postIO)await this.assertWorkerJobWindow(tx,context,o,now);
      await this.currentAuthority(tx, context, o, now, claim.kind === "apply" && !postIO);
    });
  }
  async finishDelivery(context: TenantContext, claim: AtendeDeliveryClaim, result: CommandLicenseResult | null, now: Date): Promise<{ commandId: string; state: string; reviewRequired: string | null }> {
    return this.tx(async tx => {
      await this.lock(tx, context.tenantId, claim.outbox.product_id);
      const o = (await tx.query<AtendeOutboxRow>("SELECT * FROM fmcc_atende_native_license_outbox WHERE tenant_id=$1 AND id=$2 FOR UPDATE", [context.tenantId, claim.outbox.id])).rows[0];
      if (!o || o.claim_token !== claim.claim || o.state !== "processing" || !o.lease_until || o.lease_until <= now) deny("delivery_claim_lost");
      if(result?.outcome==="FENCED"){
        const fence=result.fence,apply=claim.apply;
        const b=await this.binding(tx,context.tenantId,o.product_id,o.license_id);
        if(claim.kind!=="fence"||!["SUSPEND","MIGRATE_PLAN","REACTIVATE","REFUND_REVOKE"].includes(o.operation_kind)||o.receipt||o.fence||apply.schema_version!==COMMAND_LICENSE_TRANSITION_SCHEMA||
          apply.action!==o.operation_kind||!apply.financial_reference||!isCommandLicenseFenceRecord(fence)||
          fence.command_id!==o.id||fence.license_id!==o.license_id||fence.body_sha256!==o.body_sha256||fence.revision!==o.revision||
          fence.expected_revision!==apply.expected_revision||fence.expected_projection_sha256!==apply.expected_projection_sha256||
          !sameCommandLicenseScope(fence.scope,apply.scope)||Date.parse(fence.fenced_at)>now.getTime()||
          Date.parse(fence.fenced_at)-Date.parse(apply.financial_reference.observed_at)<=ATENDE_LICENSE_PROOF_TTL_MS||
          b.last_revision!==apply.expected_revision||b.projection_sha256!==apply.expected_projection_sha256||b.review_required||
          result.current.integrity!=="CONSISTENT"||result.current.revision!==b.last_revision||result.current.projection_sha256!==b.projection_sha256)
          deny("suspension_fence_mismatch");
        await this.currentAuthority(tx,context,o,now,false);
        await tx.query("UPDATE fmcc_atende_native_license_outbox SET state='superseded',fence=$3,current_projection=$4,claim_token=NULL,lease_until=NULL,review_required=NULL,last_error='superseded_after_remote_fence' WHERE tenant_id=$1 AND id=$2",[context.tenantId,o.id,fence,result.current]);
        await tx.query("UPDATE fmcc_atende_native_license_decision SET proof_state='superseded',proof_claim=NULL WHERE tenant_id=$1 AND product_id=$2 AND id=$3",[context.tenantId,o.product_id,o.decision_id]);
        await this.audit(tx,context,o.operation_kind==="MIGRATE_PLAN"?"migration_fence_confirmed":o.operation_kind==="SUSPEND"?"suspension_fence_confirmed":"restoration_fence_confirmed",o.id);
        return {commandId:o.id,state:"superseded",reviewRequired:null};
      }
      // A late authenticated receipt is evaluated against its own application
      // instant, not the readback time. Current finance and scope are still rechecked.
      const applied=result?.receipt;
      const suspensionReceipt=["SUSPEND","MIGRATE_PLAN","REACTIVATE","REFUND_REVOKE"].includes(o.operation_kind)&&applied&&applied.command_id===o.id&&applied.body_sha256===o.body_sha256&&
        applied.license_id===o.license_id&&applied.revision===o.revision&&sameCommandLicenseScope(applied.scope,claim.apply.scope)&&
        Number.isFinite(Date.parse(applied.applied_at))&&Date.parse(applied.applied_at)<=now.getTime();
      let authorized = await this.settlementUnchanged(tx, context, o, suspensionReceipt&&applied?new Date(applied.applied_at):now);
      if(["SUSPEND","MIGRATE_PLAN","REACTIVATE","REFUND_REVOKE"].includes(o.operation_kind)&&applied&&!suspensionReceipt)authorized=false;
      try {
        await this.currentAuthority(tx, context, o, now, false);
        if (claim.apply.schema_version === COMMAND_LICENSE_RENEW_SCHEMA) {
          const currentBinding = await this.binding(tx, context.tenantId, o.product_id, o.license_id);
          if (currentBinding.last_revision === claim.apply.expected_revision) await this.assertRenewalPredecessor(tx, context, currentBinding);
        }
      } catch { authorized = false; }
      // NOT_FOUND cannot make an uncertain network request safe to replace or retry.
      if (!result || result.outcome === "NOT_FOUND" || !result.receipt) {
        const state = o.receipt ? "delivered" : "unknown";
        await tx.query("UPDATE fmcc_atende_native_license_outbox SET state=$3,claim_token=NULL,lease_until=NULL,last_error=$4,review_required=COALESCE(review_required,$5) WHERE tenant_id=$1 AND id=$2",
          [context.tenantId, o.id, state, result ? "receipt_not_found" : "delivery_unknown", authorized ? null : "canonical_changed"]);
        await this.audit(tx, context, result ? "receipt_not_found" : "delivery_unknown", o.id);
        if (result?.outcome === "NOT_FOUND") {
          const d = await this.decision(tx, context.tenantId, o.product_id, o.decision_id);
          await tx.query("UPDATE fmcc_atende_native_license_outbox SET last_not_found_at=$3,last_not_found_current=$4,last_not_found_proof_revision=$5 WHERE tenant_id=$1 AND id=$2",
            [context.tenantId, o.id, now, result.current, d.proof_revision]);
        }
        return { commandId: o.id, state, reviewRequired: authorized ? null : "canonical_changed" };
      }
      const receipt = result.receipt;
      if (receipt.command_id !== o.id || receipt.body_sha256 !== o.body_sha256 || receipt.license_id !== o.license_id || receipt.revision !== o.revision ||
        !sameCommandLicenseScope(receipt.scope, claim.apply.scope))
        deny("receipt_mismatch");
      const b = await this.binding(tx, context.tenantId, o.product_id, o.license_id);
      const consistent = result.current.integrity === "CONSISTENT" &&
        ((result.current.revision === o.revision && result.current.projection_sha256 === receipt.projection_sha256) ||
         (b.last_revision > o.revision && result.current.revision === b.last_revision && result.current.projection_sha256 === b.projection_sha256));
      const review = !authorized ? "canonical_changed_after_delivery" : !consistent ? "current_projection_diverged" : null;
      await tx.query("UPDATE fmcc_atende_native_license_outbox SET state='delivered',receipt=$3,current_projection=$4,review_required=$5,claim_token=NULL,lease_until=NULL,last_error=NULL,delivered_at=COALESCE(delivered_at,$6) WHERE tenant_id=$1 AND id=$2",
        [context.tenantId, o.id, receipt, result.current, review, now]);
      if (b.last_revision === claim.apply.expected_revision && consistent && result.current.revision === o.revision) {
        const cancellation=claim.apply.schema_version===COMMAND_LICENSE_TRANSITION_SCHEMA && claim.apply.action==="CANCEL";
        const suspension=claim.apply.schema_version===COMMAND_LICENSE_TRANSITION_SCHEMA && claim.apply.action==="SUSPEND";
        const migration=claim.apply.schema_version===COMMAND_LICENSE_TRANSITION_SCHEMA&&claim.apply.action==="MIGRATE_PLAN";
        const reactivation=claim.apply.schema_version===COMMAND_LICENSE_TRANSITION_SCHEMA&&claim.apply.action==="REACTIVATE";
        const revocation=claim.apply.schema_version===COMMAND_LICENSE_TRANSITION_SCHEMA&&claim.apply.action==="REFUND_REVOKE";
        if((migration||reactivation||revocation)&&!authorized){
          await tx.query("UPDATE fmcc_atende_native_license_binding SET review_required=$3 WHERE tenant_id=$1 AND id=$2",[context.tenantId,b.id,review]);
          await this.audit(tx,context,"migration_receipt_requires_review",o.id);
          return {commandId:o.id,state:"delivered",reviewRequired:review};
        }
        if(reactivation){
          const changed=await tx.query("UPDATE fmcc_billing_subscription SET status='active',paid_through=$5 WHERE tenant_id=$1 AND id=$2 AND product_id=$3 AND customer_id=$4 AND status='past_due' AND (paid_through IS NULL OR paid_through<=$5)",[context.tenantId,b.subscription_id,b.product_id,b.customer_id,claim.apply.period_end]);
          if(changed.rowCount!==1)deny("restoration_authority_changed");
        }
        if(migration){
          const changed=await tx.query(`UPDATE fmcc_billing_subscription SET plan_code=$5,paid_through=$6 WHERE tenant_id=$1 AND product_id=$2 AND id=$3 AND customer_id=$4
            AND status='active' AND (paid_through IS NULL OR paid_through<=$6) AND plan_code=$7`,
            [context.tenantId,b.product_id,b.subscription_id,b.customer_id,claim.apply.plan_binding.commercial_plan_code,claim.apply.period_end,
              (await this.mapping(tx,context.tenantId,b.product_id,b.mapping_id)).plan_code]);
          if(changed.rowCount!==1)deny("migration_authority_changed");
        }
        if(suspension&&authorized){
          const changed=await tx.query("UPDATE fmcc_billing_subscription SET status='past_due' WHERE tenant_id=$1 AND id=$2 AND product_id=$3 AND customer_id=$4 AND status IN ('active','past_due')",[context.tenantId,b.subscription_id,b.product_id,b.customer_id]);
          if(changed.rowCount!==1)deny("suspension_authority_changed");
        }
        if((cancellation||revocation) && authorized){
          const changed=await tx.query("UPDATE fmcc_billing_subscription SET status='cancelled' WHERE tenant_id=$1 AND id=$2 AND product_id=$3 AND customer_id=$4 AND status IN ('active','past_due')",
            [context.tenantId,b.subscription_id,b.product_id,b.customer_id]);
          if(changed.rowCount!==1)deny("cancellation_authority_changed");
        }
        await tx.query("UPDATE fmcc_atende_native_license_binding SET last_revision=$3,projection_sha256=$4,period_start=$5,period_end=$6,review_required=$7,lifecycle_status=$9,mapping_id=$10 WHERE tenant_id=$1 AND id=$2 AND last_revision=$8",
          [context.tenantId, b.id, o.revision, receipt.projection_sha256, claim.apply.period_start, claim.apply.period_end, review, claim.apply.expected_revision,cancellation||revocation?"CANCELLED":suspension?"PAST_DUE":reactivation?"ACTIVE":b.lifecycle_status,migration?claim.apply.plan_binding.mapping_id:b.mapping_id]);
      } else if (review) await tx.query("UPDATE fmcc_atende_native_license_binding SET review_required=$3 WHERE tenant_id=$1 AND id=$2", [context.tenantId, b.id, review]);
      await this.audit(tx, context, "application_receipt_recorded", o.id);
      if (review) await this.audit(tx, context, "compensation_review_required", o.id);
      return { commandId: o.id, state: "delivered", reviewRequired: review };
    });
  }
  /** A lost local commit acknowledgement cannot establish that remote application failed.
   * Fence recovery by the original claim; never overwrite a newer claimant or receipt. */
  async markDeliveryUncertain(context: TenantContext, claim: AtendeDeliveryClaim): Promise<void> {
    await this.tx(async tx => {
      await this.lock(tx, context.tenantId, claim.outbox.product_id);
      const changed = await tx.query(`UPDATE fmcc_atende_native_license_outbox
        SET state=CASE WHEN receipt IS NULL THEN 'unknown' ELSE 'delivered' END,
          claim_token=NULL,lease_until=NULL,last_error='delivery_finalization_unknown'
        WHERE tenant_id=$1 AND product_id=$2 AND id=$3 AND state='processing' AND claim_token=$4 RETURNING id`,
        [context.tenantId, claim.outbox.product_id, claim.outbox.id, claim.claim]);
      if (changed.rowCount) await this.audit(tx, context, "delivery_finalization_unknown", claim.outbox.id);
    });
  }
  async observeWorkerOutcome(tenant: string, product: string, command: string): Promise<string> {
    const row = (await this.pool.query<{ state: string }>(`SELECT state FROM fmcc_atende_native_license_outbox
      WHERE tenant_id=$1 AND product_id=$2 AND id=$3`, [tenant, product, command])).rows[0];
    return row && ["blocked", "delivered", "pending"].includes(row.state) ? row.state : "unknown";
  }
  async pending(tenant: string, limit = 10, now = new Date(), allowCancellation = false, allowSuspension = false, allowMigration = false, allowRestoration = false): Promise<{ id: string; productId: string }[]> {
    const rows = await this.pool.query<{ id: string; productId: string }>(`SELECT id,product_id AS "productId"
      FROM fmcc_atende_native_license_outbox WHERE tenant_id=$1 AND state='pending' AND (next_apply_at IS NULL OR next_apply_at<=$3) AND (operation_kind='GRANT' OR (operation_kind='CANCEL' AND $4::boolean) OR (operation_kind='SUSPEND' AND $5::boolean) OR (operation_kind='MIGRATE_PLAN' AND $6::boolean) OR (operation_kind IN ('REACTIVATE','REFUND_REVOKE') AND $7::boolean)) ORDER BY created_at LIMIT $2`, [tenant, Math.min(10, Math.max(1, limit)),now,allowCancellation,allowSuspension,allowMigration,allowRestoration]);
    return rows.rows;
  }
  /** C06: bounded recovery of uncertain outcomes, never a new apply. Selection
   * is not authority: claimDelivery rechecks tenant, lease, budget and scope. */
  async reconciliationPending(tenant: string, now: Date, limit = 10): Promise<{ id: string; productId: string }[]> {
    if (!Number.isFinite(now.getTime()) || !Number.isSafeInteger(limit) || limit < 1 || limit > 10) deny("reconciliation_input_invalid");
    const rows = await this.pool.query<{ id: string; productId: string }>(`SELECT id,product_id AS "productId"
      FROM fmcc_atende_native_license_outbox WHERE tenant_id=$1 AND receipt IS NULL
      AND (state='unknown' OR (state='processing' AND lease_until<=$2))
      AND readback_attempts<$3 AND (next_receipt_at IS NULL OR next_receipt_at<=$2)
      ORDER BY next_receipt_at NULLS FIRST,created_at,id LIMIT $4`,
      [tenant, now, ATENDE_LICENSE_MAX_RECEIPT_ATTEMPTS, limit]);
    return rows.rows;
  }
  /** Renewal uses the original grant, not a replacement. Only a never-attempted
   * command with explicitly opted-in approval is eligible; ambiguous I/O stays
   * in the existing receipt/manual exact-retry path. */
  async renewalRecoveryPending(tenant:string,now:Date,limit=3){
    if(!Number.isFinite(now.getTime())||!Number.isSafeInteger(limit)||limit<1||limit>3)deny("lifecycle_job_invalid");
    return (await this.pool.query<{jobId:string;productId:string;commandId:string;decisionId:string}>(`
      SELECT j.id AS "jobId",j.product_id AS "productId",o.id AS "commandId",d.id AS "decisionId"
      FROM fmcc_atende_native_lifecycle_job j
      JOIN fmcc_atende_native_license_outbox o ON o.tenant_id=j.tenant_id AND o.product_id=j.product_id AND o.license_id=j.license_id AND o.id=j.command_id
      JOIN fmcc_atende_native_license_decision d ON d.tenant_id=o.tenant_id AND d.product_id=o.product_id AND d.id=o.decision_id
      LEFT JOIN LATERAL (SELECT count(*)::int n,count(*) FILTER(WHERE action='atende.license.renewal_recovery_started')::int started,max(occurred_at) last_attempt FROM fmcc_audit_event
        WHERE tenant_id=j.tenant_id AND resource_id=j.id::text AND action IN ('atende.license.renewal_recovery_started','atende.license.renewal_recovery_preflight_failed')) attempt ON true
      WHERE j.tenant_id=$1 AND j.state='admitted' AND j.input->'recoverExpired'='true'::jsonb AND j.run_at<=$2 AND j.expires_at>$2
        AND j.input#>>'{operation,kind}'='RENEW_PROOF' AND j.input#>>'{operation,decisionId}'=d.id::text
        AND o.operation_kind='GRANT' AND d.operation_kind='GRANT' AND d.terms->>'lifecycleOperation'='RENEW'
        AND o.state IN ('pending','blocked') AND o.attempts=0 AND o.receipt IS NULL AND o.claim_token IS NULL AND o.lease_until IS NULL
        AND d.proof_revision>0 AND ((d.proof_state='verified' AND d.verified_at<$2::timestamptz-interval '5 minutes')
          OR (attempt.started>0 AND (d.proof_state='needs_attention' OR (d.proof_state='checking' AND d.proof_claimed_at<=$2::timestamptz-interval '45 seconds'))))
        AND attempt.n<12 AND (attempt.last_attempt IS NULL OR attempt.last_attempt<=$2::timestamptz-interval '15 minutes')
        AND NOT EXISTS(SELECT 1 FROM fmcc_audit_event a WHERE a.tenant_id=j.tenant_id AND a.resource_id=j.id::text
          AND a.action IN ('atende.license.lifecycle_recovery_disabled','atende.license.renewal_recovery_completed'))
      ORDER BY j.created_at,j.id LIMIT $3`,[tenant,now,limit])).rows;
  }
  private async renewalRecoveryAudit(tx:PoolClient,context:TenantContext,productId:string,jobId:string,commandId:string,stage:"started"|"completed",now:Date){
    await tx.query(`INSERT INTO fmcc_audit_event(id,tenant_id,actor_id,actor_type,action,resource_type,resource_id,result,correlation_id,metadata,occurred_at)
      VALUES($1,$2,$3,'user',$4,'atende_license_job',$5,'success',$6,$7,$8)`,
      [randomUUID(),context.tenantId,context.userId,"atende.license.renewal_recovery_"+stage,jobId,context.correlationId,{productId,commandId},now]);
  }
  private async renewalRecoveryAttempts(tx:PoolClient,tenantId:string,jobId:string){
    return (await tx.query<{n:number;started:number;last_attempt:Date|null}>(`SELECT count(*)::int n,
      count(*) FILTER(WHERE action='atende.license.renewal_recovery_started')::int started,max(occurred_at) last_attempt
      FROM fmcc_audit_event WHERE tenant_id=$1 AND resource_id=$2
      AND action IN ('atende.license.renewal_recovery_started','atende.license.renewal_recovery_preflight_failed')`,[tenantId,jobId])).rows[0];
  }
  private async assertRenewalRecovery(tx:PoolClient,context:TenantContext,productId:string,jobId:string,d:GrantDecisionRow,now:Date,completing:boolean){
    if(context.userId!=="system-atende-license-worker"||!Number.isFinite(now.getTime()))deny("lifecycle_recovery_denied");
    const j=(await tx.query<LifecycleJobRow>("SELECT * FROM fmcc_atende_native_lifecycle_job WHERE tenant_id=$1 AND product_id=$2 AND id=$3 FOR UPDATE",[context.tenantId,productId,jobId])).rows[0];
    if(!j||j.state!=="admitted"||j.run_at>now||j.expires_at<=now||j.command_id!==d.command_id||j.license_id!==d.license_id||
      j.input.recoverExpired!==true||nativeFingerprint(parseLifecycleJob(j.input))!==j.input_sha256||
      j.input.operation.kind!=="RENEW_PROOF"||j.input.operation.decisionId!==d.id||d.terms.lifecycleOperation!=="RENEW"||d.proof_revision<1)deny("lifecycle_recovery_denied");
    const stopped=await tx.query("SELECT 1 FROM fmcc_audit_event WHERE tenant_id=$1 AND resource_id=$2 AND action IN ('atende.license.lifecycle_recovery_disabled','atende.license.renewal_recovery_completed') LIMIT 1",[context.tenantId,j.id]);
    if(stopped.rowCount)deny("lifecycle_recovery_denied");
    const attempt=await this.renewalRecoveryAttempts(tx,context.tenantId,j.id);
    if(completing?attempt.n<1||attempt.n>12:
      attempt.n>=12||attempt.last_attempt!==null&&now.getTime()-attempt.last_attempt.getTime()<900000||
      !(d.proof_state==="verified"&&d.verified_at&&now.getTime()-d.verified_at.getTime()>ATENDE_LICENSE_PROOF_TTL_MS||
        attempt.started>0&&(d.proof_state==="needs_attention"||d.proof_state==="checking"&&d.proof_claimed_at&&now.getTime()-d.proof_claimed_at.getTime()>=ATENDE_LICENSE_LEASE_MS)))deny("lifecycle_recovery_denied");
    const o=(await tx.query<AtendeOutboxRow>("SELECT * FROM fmcc_atende_native_license_outbox WHERE tenant_id=$1 AND product_id=$2 AND id=$3 FOR UPDATE",[context.tenantId,productId,d.command_id])).rows[0];
    if(!o||o.decision_id!==d.id||o.invoice_id!==d.invoice_id||o.license_id!==j.license_id||o.operation_kind!=="GRANT"||
      !["pending","blocked"].includes(o.state)||o.attempts!==0||o.receipt||o.claim_token||o.lease_until||o.review_required||commandLicenseSha256(o.body)!==o.body_sha256)deny("lifecycle_recovery_denied");
    const req=parseCommandLicenseApplyBody(Buffer.from(o.body));
    const b=await this.binding(tx,context.tenantId,productId,j.license_id);
    if(req.schema_version!==COMMAND_LICENSE_RENEW_SCHEMA||req.command_id!==o.id||req.settlement_reference.invoice_id!==d.invoice_id||
      req.settlement_reference.decision_id!==d.id||req.license_id!==b.id||b.lifecycle_status!=="ACTIVE"||b.review_required||
      b.last_revision!==req.expected_revision||b.projection_sha256!==req.expected_projection_sha256)deny("lifecycle_recovery_denied");
    await this.assertRenewalPredecessor(tx,context,b);
    projectAtendePaidPeriod({renewal:true,paidStart:d.terms.periodStart,paidEnd:d.terms.periodEnd,lastRevision:b.last_revision,
      currentStart:iso(b.period_start),currentEnd:iso(b.period_end)},now);
  }
  /** Discovery is not authority: each operation is rechecked under product and row locks.
   * Only explicitly opted-in schedules can be automatically retired or replaced. */
  async recoveryPending(tenant:string,now:Date,limit=3){
    if(!Number.isFinite(now.getTime())||!Number.isSafeInteger(limit)||limit<1||limit>3)deny("lifecycle_job_invalid");
    return (await this.pool.query<{jobId:string;productId:string;commandId:string;action:"SUSPEND"|"MIGRATE_PLAN"|RestorationAction;attempted:boolean;retired:boolean}>(`
      SELECT j.id AS "jobId",j.product_id AS "productId",o.id AS "commandId",o.operation_kind action,
        o.apply_attempts>0 attempted,o.state='superseded' retired
      FROM fmcc_atende_native_lifecycle_job j
      JOIN fmcc_atende_native_license_outbox o ON o.tenant_id=j.tenant_id AND o.product_id=j.product_id AND o.license_id=j.license_id AND o.id=j.command_id
      JOIN fmcc_atende_native_license_decision d ON d.tenant_id=o.tenant_id AND d.product_id=o.product_id AND d.id=o.decision_id
      LEFT JOIN LATERAL (SELECT count(*)::int n,max(occurred_at) last_attempt FROM fmcc_audit_event
        WHERE tenant_id=j.tenant_id AND resource_id=j.id::text AND action='atende.license.lifecycle_recovery_failed') failure ON true
      WHERE j.tenant_id=$1 AND j.state='admitted' AND j.input->'recoverExpired'='true'::jsonb AND j.expires_at>$2
        AND failure.n<12 AND (failure.last_attempt IS NULL OR failure.last_attempt<=$2::timestamptz-interval '15 minutes')
        AND NOT EXISTS(SELECT 1 FROM fmcc_audit_event a WHERE a.tenant_id=j.tenant_id AND a.resource_id=j.id::text AND a.action='atende.license.lifecycle_recovery_disabled')
        AND o.operation_kind IN ('SUSPEND','MIGRATE_PLAN','REACTIVATE','REFUND_REVOKE') AND o.receipt IS NULL
        AND d.verified_at<$2::timestamptz-interval '5 minutes'
        AND ((o.state IN ('pending','blocked') AND o.attempts=0 AND o.claim_token IS NULL AND o.lease_until IS NULL)
         OR (o.state IN ('unknown','blocked') AND o.apply_attempts>0 AND o.fence_attempts<12 AND (o.next_fence_at IS NULL OR o.next_fence_at<=$2))
         OR (o.state='processing' AND o.apply_attempts>0 AND o.lease_until<=$2 AND o.fence_attempts<12 AND (o.next_fence_at IS NULL OR o.next_fence_at<=$2))
         OR (o.state='superseded' AND o.fence IS NOT NULL AND EXISTS(
          SELECT 1 FROM fmcc_billing_audit_event a WHERE a.tenant_id=o.tenant_id AND a.subject_id=o.id::text AND a.actor_id='system-atende-license-worker'
          AND a.action IN ('atende.license.suspension_fence_confirmed','atende.license.migration_fence_confirmed','atende.license.restoration_fence_confirmed'))))
        AND NOT EXISTS(SELECT 1 FROM fmcc_atende_native_lifecycle_job child WHERE child.tenant_id=j.tenant_id AND child.product_id=j.product_id AND child.license_id=j.license_id AND child.id<>j.id
          AND (child.state IN ('pending','processing') OR child.input->>'approvalReference'=('recovery:'||j.id::text)))
      ORDER BY j.created_at,j.id LIMIT $3`,[tenant,now,limit])).rows;
  }
  private async recoveryParent(tx:PoolClient,context:TenantContext,productId:string,jobId:string,commandId:string,now:Date){
    const j=(await tx.query<LifecycleJobRow>("SELECT * FROM fmcc_atende_native_lifecycle_job WHERE tenant_id=$1 AND product_id=$2 AND id=$3 FOR UPDATE",[context.tenantId,productId,jobId])).rows[0];
    if(!j||j.state!=="admitted"||j.command_id!==commandId||j.expires_at<=now||j.input.recoverExpired!==true||nativeFingerprint(parseLifecycleJob(j.input))!==j.input_sha256)deny("lifecycle_recovery_denied");
    const stopped=await tx.query("SELECT 1 FROM fmcc_audit_event WHERE tenant_id=$1 AND resource_id=$2 AND action='atende.license.lifecycle_recovery_disabled' LIMIT 1",[context.tenantId,j.id]);
    if(stopped.rowCount)deny("lifecycle_recovery_denied");
    const o=(await tx.query<AtendeOutboxRow>("SELECT * FROM fmcc_atende_native_license_outbox WHERE tenant_id=$1 AND product_id=$2 AND id=$3 FOR UPDATE",[context.tenantId,productId,commandId])).rows[0];
    if(!o||o.license_id!==j.license_id||o.receipt||!["SUSPEND","MIGRATE_PLAN","REACTIVATE","REFUND_REVOKE"].includes(o.operation_kind))deny("lifecycle_recovery_denied");
    const d=await this.decision(tx,context.tenantId,productId,o.decision_id),op=j.input.operation;
    if(d.operation_kind!==o.operation_kind||d.license_id!==j.license_id||!d.verified_at||now.getTime()-d.verified_at.getTime()<=ATENDE_LICENSE_PROOF_TTL_MS||
      ("decisionId" in op?op.kind!=="MIGRATION_PROOF"||op.decisionId!==d.id:op.input.operationId!==d.operation_id||nativeFingerprint(op.input)!==d.input_hash))deny("lifecycle_recovery_denied");
    const b=await this.binding(tx,context.tenantId,productId,j.license_id);await this.cancellationScope(tx,b,false);
    const req=parseCommandLicenseTransitionBody(Buffer.from(o.body));
    if(commandLicenseSha256(o.body)!==o.body_sha256||b.review_required||b.last_revision!==req.expected_revision||b.projection_sha256!==req.expected_projection_sha256)deny("lifecycle_recovery_denied");
    return {j,o,d,b,op};
  }
  async revalidateRecovery(context:TenantContext,productId:string,jobId:string,commandId:string,now:Date){
    return this.tx(async tx=>{await this.lock(tx,context.tenantId,productId);await this.recoveryParent(tx,context,productId,jobId,commandId,now);});
  }
  async recoverExpiredJob(context:TenantContext,productId:string,jobId:string,commandId:string,now:Date){
    return this.tx(async tx=>{
      await this.lock(tx,context.tenantId,productId);
      const {j,o,d,b,op}=await this.recoveryParent(tx,context,productId,jobId,commandId,now);
      const id=lifecycleRecoveryUuid(nativeFingerprint({parent:j.id,command:o.id,purpose:"recovery-job-v1"}));
      const prior=(await tx.query<LifecycleJobRow>("SELECT * FROM fmcc_atende_native_lifecycle_job WHERE id=$1 FOR UPDATE",[id])).rows[0];
      if(prior){if(prior.tenant_id!==j.tenant_id||prior.product_id!==j.product_id||prior.license_id!==j.license_id||prior.input.approvalReference!=="recovery:"+j.id)deny("lifecycle_recovery_denied");return {jobId:id,state:prior.state};}
      const competing=await tx.query("SELECT 1 FROM fmcc_atende_native_lifecycle_job WHERE tenant_id=$1 AND product_id=$2 AND license_id=$3 AND state IN ('pending','processing')",[j.tenant_id,productId,b.id]);
      if(competing.rowCount)deny("lifecycle_job_conflict");
      // A new decision is allowed only for provably unsent or durably fenced bytes.
      if(o.state!=="superseded"){
        if(!["pending","blocked"].includes(o.state)||o.attempts!==0||o.claim_token||o.lease_until||o.fence)deny("lifecycle_recovery_denied");
        await tx.query("UPDATE fmcc_atende_native_license_outbox SET state='superseded',last_error='superseded_before_io' WHERE tenant_id=$1 AND id=$2",[context.tenantId,o.id]);
        await tx.query("UPDATE fmcc_atende_native_license_decision SET proof_state='superseded',proof_claim=NULL WHERE tenant_id=$1 AND id=$2",[context.tenantId,d.id]);
        await this.audit(tx,context,"lifecycle_recovery_unsent_retired",o.id);
      }else{
        // Manual retirement is a stop, not permission to reissue. Only a fence
        // durably confirmed by this worker is eligible for a new child intent.
        const automatic=await tx.query("SELECT 1 FROM fmcc_billing_audit_event WHERE tenant_id=$1 AND subject_id=$2 AND actor_id='system-atende-license-worker' AND action IN ('atende.license.suspension_fence_confirmed','atende.license.migration_fence_confirmed','atende.license.restoration_fence_confirmed') LIMIT 1",[context.tenantId,o.id]);
        if(d.proof_state!=="superseded"||!o.fence||!automatic.rowCount)deny("lifecycle_recovery_denied");
      }
      const operationId=lifecycleRecoveryUuid(nativeFingerprint({parent:j.id,command:o.id,purpose:"recovery-decision-v1"}));
      let operation:LifecycleJobInput["operation"];
      if(op.kind==="SUSPEND"&&d.operation_kind==="SUSPEND"){
        const input={...op.input,operationId};
        await this.suspensionContext(tx,context,productId,input,now);
        operation={kind:"SUSPEND",input};
      }else if(op.kind==="RESTORATION"&&(d.operation_kind==="REACTIVATE"||d.operation_kind==="REFUND_REVOKE")){
        const input={...op.input,operationId};
        await this.restorationContext(tx,context,productId,input,now);
        operation={kind:"RESTORATION",input};
      }else if(op.kind==="MIGRATION_PROOF"&&d.operation_kind==="MIGRATE_PLAN"){
        const replacement=await this.replaceMigrationInTransaction(tx,context,productId,{priorDecisionId:d.id,input:{...d.terms.input,operationId}},now);
        operation={kind:"MIGRATION_PROOF",decisionId:replacement.decisionId};
      }else return deny("lifecycle_recovery_denied");
      // Keep the original expiry and approvals; child may not recursively replace itself.
      const input=parseLifecycleJob({operationId:id,licenseId:j.license_id,runAt:now.toISOString(),expiresAt:j.expires_at.toISOString(),
        approvalReference:"recovery:"+j.id,operation,recoverExpired:false});
      await tx.query(`INSERT INTO fmcc_atende_native_lifecycle_job(id,tenant_id,product_id,license_id,actor_id,input,input_sha256,run_at,expires_at,next_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$8)`,[id,j.tenant_id,productId,j.license_id,j.actor_id,input,nativeFingerprint(input),input.runAt,input.expiresAt]);
      await this.audit(tx,context,"lifecycle_recovery_scheduled",id);
      return {jobId:id,state:"pending"};
    });
  }
  async disableLifecycleRecovery(context:TenantContext,productId:string,input:LifecycleJobCancel,now:Date){
    return this.tx(async tx=>{
      await this.lock(tx,context.tenantId,productId);
      const j=(await tx.query<LifecycleJobRow>("SELECT * FROM fmcc_atende_native_lifecycle_job WHERE tenant_id=$1 AND product_id=$2 AND id=$3 FOR UPDATE",[context.tenantId,productId,input.jobId])).rows[0];
      if(!j||j.input.recoverExpired!==true||j.state!=="admitted")deny("lifecycle_recovery_denied");
      const stopped=await tx.query("SELECT 1 FROM fmcc_audit_event WHERE tenant_id=$1 AND resource_id=$2 AND action='atende.license.lifecycle_recovery_disabled' LIMIT 1",[context.tenantId,j.id]);
      if(stopped.rowCount)return {jobId:j.id,state:"admitted",recoveryDisabled:true};
      const children=await tx.query("SELECT 1 FROM fmcc_atende_native_lifecycle_job WHERE tenant_id=$1 AND product_id=$2 AND license_id=$3 AND input->>'approvalReference'=$4",[context.tenantId,productId,j.license_id,"recovery:"+j.id]);
      if(children.rowCount)deny("lifecycle_recovery_child_exists");
      await tx.query(`INSERT INTO fmcc_audit_event(id,tenant_id,actor_id,actor_type,action,resource_type,resource_id,result,correlation_id,metadata,occurred_at)
        VALUES($1,$2,$3,'user','atende.license.lifecycle_recovery_disabled','atende_license_job',$4,'success',$5,$6,$7)`,
        [randomUUID(),context.tenantId,context.userId,j.id,context.correlationId,{productId,approvalReference:input.approvalReference,commandId:j.command_id},now]);
      return {jobId:j.id,state:"admitted",recoveryDisabled:true};
    });
  }
  async recordRecoveryFailure(context:TenantContext,productId:string,jobId:string,now:Date,error:string){
    return this.tx(async tx=>{
      await this.lock(tx,context.tenantId,productId);
      const j=(await tx.query<LifecycleJobRow>("SELECT * FROM fmcc_atende_native_lifecycle_job WHERE tenant_id=$1 AND product_id=$2 AND id=$3 FOR UPDATE",[context.tenantId,productId,jobId])).rows[0];
      if(!j||j.input.recoverExpired!==true||j.state!=="admitted")return;
      if(j.input.operation.kind==="RENEW_PROOF"){
        if(context.userId!=="system-atende-license-worker"||j.expires_at<=now)return;
        const stopped=await tx.query("SELECT 1 FROM fmcc_audit_event WHERE tenant_id=$1 AND resource_id=$2 AND action IN ('atende.license.lifecycle_recovery_disabled','atende.license.renewal_recovery_completed') LIMIT 1",[context.tenantId,j.id]);
        if(stopped.rowCount)return;
        const a=await this.renewalRecoveryAttempts(tx,context.tenantId,j.id);
        // A preflight failure used to escape the readback budget because claimProof
        // rolled back before recording a start. Count it in the same bounded budget,
        // but never double-charge a recent admitted readback attempt.
        if(a.n<12&&(!a.last_attempt||now.getTime()-a.last_attempt.getTime()>=900000)){
          await tx.query(`INSERT INTO fmcc_audit_event(id,tenant_id,actor_id,actor_type,action,resource_type,resource_id,result,correlation_id,metadata,occurred_at)
            VALUES($1,$2,$3,'user','atende.license.renewal_recovery_preflight_failed','atende_license_job',$4,'failure',$5,$6,$7)`,
            [randomUUID(),context.tenantId,context.userId,j.id,context.correlationId,{productId,commandId:j.command_id,attempt:a.n+1},now]);
        }
      }
      const q=(await tx.query<{n:number;last_attempt:Date|null}>("SELECT count(*)::int n,max(occurred_at) last_attempt FROM fmcc_audit_event WHERE tenant_id=$1 AND resource_id=$2 AND action='atende.license.lifecycle_recovery_failed'",[context.tenantId,j.id])).rows[0];
      if(q.n>=12||q.last_attempt&&now.getTime()-q.last_attempt.getTime()<900000)return;
      await tx.query(`INSERT INTO fmcc_audit_event(id,tenant_id,actor_id,actor_type,action,resource_type,resource_id,result,correlation_id,metadata,occurred_at)
        VALUES($1,$2,$3,'user','atende.license.lifecycle_recovery_failed','atende_license_job',$4,'failure',$5,$6,$7)`,
        [randomUUID(),context.tenantId,context.userId,j.id,context.correlationId,{productId,commandId:j.command_id,reason:/^[a-z_]{1,80}$/.test(error)?error:"lifecycle_recovery_unavailable",attempt:q.n+1},now]);
    });
  }
  async blockBeforeDelivery(context: TenantContext, productId: string, commandId: string, code: string): Promise<void> {
    await this.tx(async tx => {
      await this.lock(tx, context.tenantId, productId);
      const changed = await tx.query("UPDATE fmcc_atende_native_license_outbox SET state='blocked',last_error=$4 WHERE tenant_id=$1 AND product_id=$2 AND id=$3 AND state='pending' AND attempts=0 AND receipt IS NULL RETURNING id",
        [context.tenantId, productId, commandId, /^[a-z_]{1,80}$/.test(code) ? code : "preflight_denied"]);
      if (changed.rowCount) await this.audit(tx, context, "dispatch_blocked_before_io", commandId);
    });
  }
  async scheduleLifecycleJob(context:TenantContext,productId:string,input:LifecycleJobInput,now:Date){
    return this.tx(async tx=>{
      await this.lock(tx,context.tenantId,productId);
      if(input.approvalReference.startsWith("recovery:"))deny("lifecycle_job_invalid",400);
      const hash=nativeFingerprint(input);
      const prior=(await tx.query<LifecycleJobRow>("SELECT * FROM fmcc_atende_native_lifecycle_job WHERE id=$1 FOR UPDATE",[input.operationId])).rows[0];
      if(prior){
        if(prior.tenant_id!==context.tenantId||prior.product_id!==productId||prior.input_sha256!==hash)deny("operation_conflict");
        return {jobId:prior.id,state:prior.state};
      }
      if(!Number.isFinite(now.getTime())||Date.parse(input.expiresAt)<=now.getTime()||Date.parse(input.expiresAt)-now.getTime()>ATENDE_LIFECYCLE_JOB_MAX_WINDOW_MS)deny("lifecycle_job_window_invalid");
      const b=await this.binding(tx,context.tenantId,productId,input.licenseId);
      const {snapshot}=await this.cancellationScope(tx,b,false);
      if(b.review_required||b.lifecycle_status==="CANCELLED")deny("lifecycle_job_scope_denied");
      const op=input.operation;
      if(op.kind==="RENEW_PROOF"||op.kind==="MIGRATION_PROOF"){
        const d=await this.decision(tx,context.tenantId,productId,op.decisionId);
        if(d.license_id!==b.id||d.proof_state==="superseded"||(op.kind==="RENEW_PROOF"?
          d.operation_kind!=="GRANT"||d.terms.lifecycleOperation!=="RENEW"||d.terms.expectedRevision!==b.last_revision:
          d.operation_kind!=="MIGRATE_PLAN"||d.terms.input.expectedRevision!==b.last_revision))deny("lifecycle_job_scope_denied");
        const sent=await tx.query("SELECT 1 FROM fmcc_atende_native_license_outbox WHERE tenant_id=$1 AND product_id=$2 AND decision_id=$3",[context.tenantId,productId,d.id]);
        if(sent.rowCount)deny("lifecycle_job_command_exists");
      }else if(op.kind==="SUSPEND"||op.kind==="RESTORATION"){
        if(op.input.licenseId!==b.id||op.input.expectedRevision!==snapshot.revision)deny("lifecycle_job_scope_denied");
        const invoice=await tx.query("SELECT 1 FROM fmcc_billing_invoice WHERE tenant_id=$1 AND product_id=$2 AND subscription_id=$3 AND customer_id=$4 AND id=$5 FOR UPDATE",[context.tenantId,productId,b.subscription_id,b.customer_id,op.input.invoiceId]);
        if(invoice.rowCount!==1)deny("lifecycle_job_scope_denied");
        const policy=op.kind==="SUSPEND"?await this.suspendPolicy(tx,context.tenantId,productId,b.id):await this.restorationPolicy(tx,context.tenantId,productId,b.id,op.input.action);
        if(!policy?.enabled||policy.policy_id!==op.input.policyId||policy.version!==op.input.policyVersion)deny("lifecycle_job_policy_denied",403);
        if(op.kind==="SUSPEND"&&!await this.suspendDue(tx,context.tenantId,productId,b.id,op.input.invoiceId))deny("lifecycle_job_policy_denied",403);
        if(op.kind==="RESTORATION"&&((op.input.action==="REACTIVATE"&&b.lifecycle_status!=="PAST_DUE")||(op.input.action==="REFUND_REVOKE"&&b.lifecycle_status!=="ACTIVE")))deny("lifecycle_job_scope_denied");
      }else deny("lifecycle_job_invalid",400);
      const active=await tx.query("SELECT 1 FROM fmcc_atende_native_lifecycle_job WHERE tenant_id=$1 AND product_id=$2 AND license_id=$3 AND state IN ('pending','processing')",[context.tenantId,productId,b.id]);
      if(active.rowCount)deny("lifecycle_job_conflict");
      await tx.query(`INSERT INTO fmcc_atende_native_lifecycle_job(id,tenant_id,product_id,license_id,actor_id,input,input_sha256,run_at,expires_at,next_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$8)`,[input.operationId,context.tenantId,productId,b.id,context.userId,input,hash,input.runAt,input.expiresAt]);
      await this.audit(tx,context,"lifecycle_job_scheduled",input.operationId);
      return {jobId:input.operationId,state:"pending"};
    });
  }
  async cancelLifecycleJob(context:TenantContext,productId:string,input:LifecycleJobCancel,now:Date){
    return this.tx(async tx=>{
      await this.lock(tx,context.tenantId,productId);
      const j=(await tx.query<LifecycleJobRow>("SELECT * FROM fmcc_atende_native_lifecycle_job WHERE tenant_id=$1 AND product_id=$2 AND id=$3 FOR UPDATE",[context.tenantId,productId,input.jobId])).rows[0];
      if(!j)deny("lifecycle_job_missing");
      if(j.state==="cancelled")return {jobId:j.id,state:"cancelled"};
      if(j.state!=="pending")deny("lifecycle_job_cancel_denied");
      const existing=await this.jobCommand(tx,j);
      if(existing)deny("lifecycle_job_command_exists");
      await tx.query("UPDATE fmcc_atende_native_lifecycle_job SET state='cancelled',last_error='operator_cancelled' WHERE id=$1",[j.id]);
      await tx.query(`INSERT INTO fmcc_audit_event(id,tenant_id,actor_id,actor_type,action,resource_type,resource_id,result,correlation_id,metadata,occurred_at)
        VALUES($1,$2,$3,'user','atende.license.lifecycle_job_cancelled','atende_license_job',$4,'success',$5,$6,$7)`,[randomUUID(),context.tenantId,context.userId,j.id,context.correlationId,{productId,approvalReference:input.approvalReference},now]);
      return {jobId:j.id,state:"cancelled"};
    });
  }
  private async jobCommand(tx:PoolClient,j:LifecycleJobRow){
    const op=j.input.operation;
    const byDecision=op.kind==="RENEW_PROOF"||op.kind==="MIGRATION_PROOF";
    const id=byDecision?op.decisionId:("input" in op?op.input.operationId:deny("lifecycle_job_invalid"));
    const rows=await tx.query<AtendeOutboxRow>(`SELECT o.* FROM fmcc_atende_native_license_outbox o JOIN fmcc_atende_native_license_decision d ON d.tenant_id=o.tenant_id AND d.product_id=o.product_id AND d.id=o.decision_id
      WHERE o.tenant_id=$1 AND o.product_id=$2 AND o.license_id=$3 AND ${byDecision?"d.id":"d.operation_id"}=$4 AND o.state<>'superseded'`,[j.tenant_id,j.product_id,j.license_id,id]);
    if(rows.rows.length>1)deny("lifecycle_job_scope_denied");return rows.rows[0]??null;
  }
  async claimLifecycleJob(context:TenantContext,now:Date){
    return this.tx(async tx=>{
      // Expiry or exhausted budget is visible, not silently retried forever.
      const expired=(await tx.query<LifecycleJobRow>(`SELECT * FROM fmcc_atende_native_lifecycle_job WHERE tenant_id=$1 AND
        (state='pending' OR state='processing' AND lease_until<=$2) AND (expires_at<=$2 OR attempts>=$3) ORDER BY next_at,id LIMIT 10 FOR UPDATE SKIP LOCKED`,
        [context.tenantId,now,ATENDE_LIFECYCLE_JOB_MAX_ATTEMPTS])).rows;
      for(const j of expired){
        const command=await this.jobCommand(tx,j);
        await tx.query("UPDATE fmcc_atende_native_lifecycle_job SET state=$2,command_id=$3,claim_token=NULL,lease_until=NULL,last_error=$4 WHERE id=$1",
          [j.id,command?"admitted":"needs_attention",command?.id??null,command?null:"schedule_expired_or_exhausted"]);
        await this.audit(tx,context,command?"lifecycle_job_admitted":"lifecycle_job_attention",j.id);
      }
      const j=(await tx.query<LifecycleJobRow>(`SELECT * FROM fmcc_atende_native_lifecycle_job WHERE tenant_id=$1 AND
        (state='pending' OR state='processing' AND lease_until<=$2) AND next_at<=$2 AND expires_at>$2 AND attempts<$3
        ORDER BY next_at,id LIMIT 1 FOR UPDATE SKIP LOCKED`,[context.tenantId,now,ATENDE_LIFECYCLE_JOB_MAX_ATTEMPTS])).rows[0];
      if(!j)return null;
      if(nativeFingerprint(parseLifecycleJob(j.input))!==j.input_sha256)deny("lifecycle_job_integrity_invalid");
      const claim=randomUUID();
      const row=(await tx.query<LifecycleJobRow>("UPDATE fmcc_atende_native_lifecycle_job SET state='processing',attempts=attempts+1,claim_token=$2,lease_until=$3 WHERE id=$1 RETURNING *",
        [j.id,claim,new Date(now.getTime()+ATENDE_LIFECYCLE_JOB_LEASE_MS)])).rows[0];
      await this.audit(tx,context,"lifecycle_job_claimed",j.id);return row;
    });
  }
  async revalidateLifecycleJob(context:TenantContext,job:LifecycleJobRow,now:Date){
    return this.tx(async tx=>{
      await this.lock(tx,context.tenantId,job.product_id);
      const j=(await tx.query<LifecycleJobRow>("SELECT * FROM fmcc_atende_native_lifecycle_job WHERE tenant_id=$1 AND product_id=$2 AND id=$3 FOR UPDATE",[context.tenantId,job.product_id,job.id])).rows[0];
      if(!j||j.state!=="processing"||!j.claim_token||j.claim_token!==job.claim_token||!j.lease_until||j.lease_until<=now||j.expires_at<=now||
        j.input_sha256!==job.input_sha256||nativeFingerprint(parseLifecycleJob(j.input))!==j.input_sha256)deny("lifecycle_job_claim_lost");
      const b=await this.binding(tx,context.tenantId,j.product_id,j.license_id);await this.cancellationScope(tx,b,false);
      const existing=await this.jobCommand(tx,j);
      if(existing)return existing.id;
      if(b.review_required||b.lifecycle_status==="CANCELLED")deny("lifecycle_job_scope_denied");
      return null;
    });
  }
  private async assertJobCompletion(tx:PoolClient,context:TenantContext,job:LifecycleJobRow,decisionId:string,operationId:string,licenseId:string,productId:string,now:Date){
    const j=(await tx.query<LifecycleJobRow>("SELECT * FROM fmcc_atende_native_lifecycle_job WHERE tenant_id=$1 AND product_id=$2 AND id=$3 FOR UPDATE",[context.tenantId,productId,job.id])).rows[0];
    if(!j||j.state!=="processing"||!j.claim_token||j.claim_token!==job.claim_token||!j.lease_until||j.lease_until<=now||j.expires_at<=now||j.license_id!==licenseId||
      j.input_sha256!==job.input_sha256||nativeFingerprint(parseLifecycleJob(j.input))!==j.input_sha256)deny("lifecycle_job_claim_lost");
    const op=j.input.operation;
    if("decisionId" in op?op.decisionId!==decisionId:op.input.operationId!==operationId)deny("lifecycle_job_scope_denied");
  }
  async finishLifecycleJob(context:TenantContext,job:LifecycleJobRow,now:Date,error:string|null){
    return this.tx(async tx=>{
      await this.lock(tx,context.tenantId,job.product_id);
      const j=(await tx.query<LifecycleJobRow>("SELECT * FROM fmcc_atende_native_lifecycle_job WHERE tenant_id=$1 AND product_id=$2 AND id=$3 FOR UPDATE",[context.tenantId,job.product_id,job.id])).rows[0];
      if(!j||j.state!=="processing"||!j.claim_token||j.claim_token!==job.claim_token||!j.lease_until||j.lease_until<=now)deny("lifecycle_job_claim_lost");
      const command=await this.jobCommand(tx,j),next=new Date(now.getTime()+lifecycleJobBackoff(j.attempts));
      const state=command?"admitted":j.attempts>=ATENDE_LIFECYCLE_JOB_MAX_ATTEMPTS||next>=j.expires_at?"needs_attention":"pending";
      await tx.query("UPDATE fmcc_atende_native_lifecycle_job SET state=$2,command_id=$3,claim_token=NULL,lease_until=NULL,last_error=$4,next_at=$5 WHERE id=$1",
        [j.id,state,command?.id??null,command?null:error&&/^[a-z_]{1,80}$/.test(error)?error:"financial_evidence_pending",next]);
      await this.audit(tx,context,"lifecycle_job_"+state,j.id);return {jobId:j.id,state,commandId:command?.id??null};
    });
  }
  async workerStarted(context: TenantContext): Promise<void> {
    await this.tx(tx => this.audit(tx, context, "worker_started", context.correlationId));
  }
  async inspect(context: TenantContext, productId: string) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      await client.query("SET LOCAL statement_timeout='5s'");
      const valid = await client.query("SELECT transaction_timestamp() AS as_of FROM fmcc_product_definition WHERE tenant_id=$1 AND id=$2 AND slug='atendevendeia' AND status='active'", [context.tenantId, productId]);
      if (!valid.rowCount) deny("product_denied", 403);
      const mappings = (await client.query(`SELECT id,plan_code,mapping_revision,commercial_plan_revision,local_plan_code,catalog_version,catalog_sha256,amount_minor::text,currency,interval,source_ref,created_at
        FROM fmcc_atende_native_license_mapping WHERE tenant_id=$1 AND product_id=$2 ORDER BY created_at DESC,id DESC LIMIT 101`, [context.tenantId, productId])).rows;
      const decisions = (await client.query(`SELECT id,license_id,invoice_id,command_id,terms,proof_state,proof_outcome,proof_revision,proof_claimed_at,verified_at,created_at
        FROM fmcc_atende_native_license_decision WHERE tenant_id=$1 AND product_id=$2 AND operation_kind='GRANT' ORDER BY created_at DESC,id DESC LIMIT 101`, [context.tenantId, productId])).rows;
      const rawCommands = (await client.query(`SELECT id,license_id,decision_id,invoice_id,operation_kind,revision,body,body_sha256,state,attempts,apply_attempts,readback_attempts,next_apply_at,next_receipt_at,fence_attempts,next_fence_at,fence,last_not_found_at,last_not_found_proof_revision,lease_until,receipt,current_projection,review_required,last_error,created_at,delivered_at
        FROM fmcc_atende_native_license_outbox WHERE tenant_id=$1 AND product_id=$2 ORDER BY created_at DESC,id DESC LIMIT 101`, [context.tenantId, productId])).rows;
      const commands = rawCommands.map(row => {
        let request: CommandLicenseMutationRequest;
        try {
          if (typeof row.body !== "string" || commandLicenseSha256(row.body) !== row.body_sha256) deny("outbox_integrity_invalid", 503);
          request = parseCommandLicenseMutationBody(Buffer.from(row.body));
          if (request.scope.command_tenant_id !== context.tenantId || request.scope.command_product_id !== productId ||
            request.command_id !== row.id || request.license_id !== row.license_id || request.revision !== row.revision ||
            (request.schema_version===COMMAND_LICENSE_TRANSITION_SCHEMA
              ? request.action!==row.operation_kind||!["CANCEL","SUSPEND","MIGRATE_PLAN","REACTIVATE","REFUND_REVOKE"].includes(row.operation_kind)||request.decision_id!==row.decision_id||
                (request.action==="CANCEL"?row.invoice_id!==null:request.financial_reference?.invoice_id!==row.invoice_id)
              : row.operation_kind!=="GRANT"||request.settlement_reference.invoice_id !== row.invoice_id || request.settlement_reference.decision_id !== row.decision_id))
            deny("outbox_integrity_invalid", 503);
        } catch { return deny("outbox_integrity_invalid", 503); }
        const receiverHandoff: AtendeLicenseReceiverHandoff = {
          scope: { ...request.scope }, licenseId: request.license_id, planBinding: { ...request.plan_binding },
          expectedProjectionSha256: request.expected_projection_sha256,
          adoptionReference: request.schema_version===COMMAND_LICENSE_TRANSITION_SCHEMA || request.adoption_reference === null ? null : { ...request.adoption_reference },
        };
        const safe = { ...row }; delete safe.body;
        return { ...safe, receiverHandoff, ...(request.schema_version===COMMAND_LICENSE_TRANSITION_SCHEMA?{lifecycleAction:request.action,effectiveAt:request.effective_at,...(["MIGRATE_PLAN","REACTIVATE","REFUND_REVOKE"].includes(request.action)?{financialObservedAt:request.financial_reference?.observed_at}: {})}:{}) };
      });
      const cancellations=(await client.query(`SELECT id,license_id,command_id,terms,created_at FROM fmcc_atende_native_license_decision
        WHERE tenant_id=$1 AND product_id=$2 AND operation_kind='CANCEL' ORDER BY created_at DESC,id DESC LIMIT 101`,[context.tenantId,productId])).rows;
      const lifecycleBindings=(await client.query(`SELECT b.id,b.local_tenant_id,b.last_revision,b.period_end,b.lifecycle_status,b.review_required,
        policy.policy_id,policy.version,policy.enabled,policy.approval_reference
        FROM fmcc_atende_native_license_binding b LEFT JOIN LATERAL (SELECT policy_id,version,enabled,approval_reference
          FROM fmcc_atende_native_lifecycle_policy WHERE tenant_id=b.tenant_id AND product_id=b.product_id AND license_id=b.id ORDER BY version DESC LIMIT 1) policy ON true
        WHERE b.tenant_id=$1 AND b.product_id=$2 AND b.last_revision>0 ORDER BY b.created_at DESC,b.id DESC LIMIT 101`,[context.tenantId,productId])).rows;
      const plans = (await client.query<AtendeLicenseOptions["plans"][number]>(`SELECT id,plan_code AS "planCode",name,
        amount_minor::text AS "amountMinor",currency,interval,status FROM fmcc_billing_product_plan
        WHERE tenant_id=$1 AND product_id=$2 ORDER BY created_at DESC,id DESC LIMIT 101`, [context.tenantId, productId])).rows;
      const invoices = (await client.query<AtendeLicenseOptions["invoices"][number]>(`SELECT i.id,i.customer_id AS "customerId",
        c.external_customer_id AS "customerReference",i.subscription_id AS "subscriptionId",COALESCE(m.plan_code,s.plan_code) AS "planCode",
        i.amount_minor::text AS "amountMinor",i.currency,i.status,i.period_end AS "periodEnd",g.provider,
        i.gateway_account_id AS "gatewayAccountId",pay.status AS "paymentStatus",CASE WHEN c.external_customer_id ~ '^cus_[A-Za-z0-9_-]{1,128}$' THEN c.external_customer_id ELSE NULL END AS "providerCustomerRef",d.id AS "decisionId"
        FROM fmcc_billing_invoice i JOIN fmcc_billing_customer c ON c.tenant_id=i.tenant_id AND c.id=i.customer_id
        JOIN fmcc_billing_subscription s ON s.tenant_id=i.tenant_id AND s.id=i.subscription_id AND s.product_id=i.product_id AND s.customer_id=i.customer_id
        JOIN fmcc_billing_gateway_account g ON g.tenant_id=i.tenant_id AND g.id=i.gateway_account_id
        JOIN fmcc_billing_provider_payment pay ON pay.tenant_id=i.tenant_id AND pay.invoice_id=i.id
        LEFT JOIN fmcc_atende_native_license_decision d ON d.tenant_id=i.tenant_id AND d.product_id=i.product_id AND d.invoice_id=i.id AND d.operation_kind='GRANT'
        LEFT JOIN fmcc_atende_native_license_mapping m ON m.tenant_id=i.tenant_id AND m.product_id=i.product_id AND m.id::text=d.terms->>'mappingId'
        WHERE i.tenant_id=$1 AND i.product_id=$2 AND NOT EXISTS (SELECT 1 FROM fmcc_atende_native_license_decision md WHERE md.tenant_id=i.tenant_id AND md.product_id=i.product_id AND md.invoice_id=i.id AND md.operation_kind='MIGRATE_PLAN') ORDER BY i.created_at DESC,i.id DESC LIMIT 101`, [context.tenantId, productId])).rows;
      const rawSources = (await client.query<NativeLicenseSource & { name: string }>(`SELECT * FROM fmcc_source_definition
        WHERE tenant_id=$1 AND product_id=$2 AND source_type='atendevendeia-license-v1' ORDER BY name,id LIMIT 101`, [context.tenantId, productId])).rows;
      const sources = rawSources.filter(source => { try { validateNativeLicenseSource(source); return true; } catch { return false; } })
        .map(source => ({ id: source.id, name: source.name, origin: validateNativeLicenseSource(source) }));
      const options: AtendeLicenseOptions = { plans: plans.slice(0, 100), invoices: invoices.slice(0, 100), sources: sources.slice(0, 100),
        truncated: { plans: plans.length > 100, invoices: invoices.length > 100, sources: rawSources.length > 100 } };
      const deliveryTotals = { pending: 0, processing: 0, unknown: 0, delivered: 0, blocked: 0, superseded: 0 };
      const totals = (await client.query<{ state: string; total: string }>(`SELECT state,count(*)::text AS total
        FROM fmcc_atende_native_license_outbox WHERE tenant_id=$1 AND product_id=$2 GROUP BY state`, [context.tenantId, productId])).rows;
      for (const row of totals) {
        const total = Number(row.total);
        if (!Object.hasOwn(deliveryTotals, row.state) || !Number.isSafeInteger(total) || total < 0) deny("outbox_integrity_invalid", 503);
        deliveryTotals[row.state as keyof typeof deliveryTotals] = total;
      }
      const suspendBindings=(await client.query(`SELECT b.id,b.subscription_id,b.local_tenant_id,b.last_revision,b.period_end,b.lifecycle_status,b.review_required,
        p.policy_id,p.version,p.enabled,p.calendar->>'revision' AS calendar_revision
        FROM fmcc_atende_native_license_binding b LEFT JOIN LATERAL (SELECT policy_id,version,enabled,calendar FROM fmcc_atende_native_suspend_policy
          WHERE tenant_id=b.tenant_id AND product_id=b.product_id AND license_id=b.id ORDER BY version DESC LIMIT 1) p ON true
        WHERE b.tenant_id=$1 AND b.product_id=$2 AND b.last_revision>0 ORDER BY b.created_at DESC,b.id DESC LIMIT 101`,[context.tenantId,productId])).rows;
      const suspendDue=(await client.query(`SELECT DISTINCT ON (license_id,invoice_id) license_id,invoice_id,version,due_date::text,approval_reference
        FROM fmcc_atende_native_suspend_due WHERE tenant_id=$1 AND product_id=$2 ORDER BY license_id,invoice_id,version DESC LIMIT 101`,
        [context.tenantId,productId])).rows;
      const suspendDecisions=(await client.query(`SELECT id,command_id,proof_state,proof_outcome,terms FROM fmcc_atende_native_license_decision
        WHERE tenant_id=$1 AND product_id=$2 AND operation_kind='SUSPEND' ORDER BY created_at DESC,id DESC LIMIT 101`,[context.tenantId,productId])).rows;
      const migrationBindings=(await client.query(`SELECT b.id,b.mapping_id,b.subscription_id,b.local_tenant_id,b.last_revision,b.period_end,b.lifecycle_status,b.review_required,
        p.policy_id,p.version,p.enabled,p.source_mapping_id,p.target_mapping_id
        FROM fmcc_atende_native_license_binding b LEFT JOIN LATERAL (SELECT policy_id,version,enabled,source_mapping_id,target_mapping_id
          FROM fmcc_atende_native_migration_policy WHERE tenant_id=b.tenant_id AND product_id=b.product_id AND license_id=b.id ORDER BY version DESC LIMIT 1) p ON true
        WHERE b.tenant_id=$1 AND b.product_id=$2 AND b.last_revision>0 ORDER BY b.created_at DESC,b.id DESC LIMIT 101`,[context.tenantId,productId])).rows;
      const migrationDecisions=(await client.query(`SELECT d.id,d.command_id,d.license_id,d.invoice_id,d.proof_state,d.proof_outcome,
        d.terms->'input' AS input,d.terms->>'periodStart' AS period_start,d.terms->>'periodEnd' AS period_end,
        d.terms->>'amountMinor' AS amount_minor,d.terms#>>'{target,planBinding,local_plan_code}' AS target_plan,
        i.status AS invoice_status,pay.status AS payment_status
        FROM fmcc_atende_native_license_decision d JOIN fmcc_billing_invoice i ON i.tenant_id=d.tenant_id AND i.product_id=d.product_id AND i.id=d.invoice_id
        LEFT JOIN fmcc_billing_provider_payment pay ON pay.tenant_id=i.tenant_id AND pay.invoice_id=i.id
        WHERE d.tenant_id=$1 AND d.product_id=$2 AND d.operation_kind='MIGRATE_PLAN' ORDER BY d.created_at DESC,d.id DESC LIMIT 101`,
        [context.tenantId,productId])).rows;
      const restorationBindings=(await client.query(`SELECT b.id,b.local_tenant_id,b.last_revision,b.lifecycle_status,b.period_end,b.review_required,
        a.action,p.policy_id,p.version,p.enabled,o.invoice_id,i.status invoice_status,pay.status payment_status,i.period_end invoice_period_end,
        i.amount_minor::text amount_minor
        FROM fmcc_atende_native_license_binding b CROSS JOIN (VALUES ('REACTIVATE'),('REFUND_REVOKE')) a(action)
        LEFT JOIN LATERAL (SELECT policy_id,version,enabled FROM fmcc_atende_native_restoration_policy
          WHERE tenant_id=b.tenant_id AND product_id=b.product_id AND license_id=b.id AND action=a.action ORDER BY version DESC LIMIT 1) p ON true
        LEFT JOIN fmcc_atende_native_license_outbox o ON o.tenant_id=b.tenant_id AND o.product_id=b.product_id AND o.license_id=b.id
          AND o.revision=b.last_revision AND o.state='delivered' AND o.review_required IS NULL AND o.receipt->>'projection_sha256'=b.projection_sha256
          AND (a.action='REACTIVATE' AND o.operation_kind='SUSPEND' OR a.action='REFUND_REVOKE' AND o.operation_kind IN ('GRANT','MIGRATE_PLAN','REACTIVATE'))
        LEFT JOIN fmcc_billing_invoice i ON i.tenant_id=b.tenant_id AND i.product_id=b.product_id AND i.subscription_id=b.subscription_id AND i.id=o.invoice_id
        LEFT JOIN fmcc_billing_provider_payment pay ON pay.tenant_id=i.tenant_id AND pay.invoice_id=i.id
        WHERE b.tenant_id=$1 AND b.product_id=$2 AND b.last_revision>0 ORDER BY b.created_at DESC,b.id DESC,a.action LIMIT 101`,[context.tenantId,productId])).rows;
      const restorationDecisions=(await client.query(`SELECT id,command_id,license_id,invoice_id,operation_kind action,proof_state,proof_outcome,
        terms->'input' input,created_at FROM fmcc_atende_native_license_decision WHERE tenant_id=$1 AND product_id=$2
        AND operation_kind IN ('REACTIVATE','REFUND_REVOKE') ORDER BY created_at DESC,id DESC LIMIT 101`,[context.tenantId,productId])).rows;
      const jobs=(await client.query(`SELECT j.id,j.license_id,j.input,j.state,j.attempts,j.run_at,j.expires_at,j.next_at,j.command_id,j.last_error,
        COALESCE(failure.n,0)::int recovery_failures,failure.last_attempt recovery_last_attempt,
        (SELECT count(*)::int FROM fmcc_audit_event a WHERE a.tenant_id=j.tenant_id AND a.resource_id=j.id::text
          AND a.action IN ('atende.license.renewal_recovery_started','atende.license.renewal_recovery_preflight_failed')) renewal_recovery_attempts,
        EXISTS(SELECT 1 FROM fmcc_audit_event a WHERE a.tenant_id=j.tenant_id AND a.resource_id=j.id::text AND a.action='atende.license.lifecycle_recovery_disabled') recovery_disabled,
        EXISTS(SELECT 1 FROM fmcc_audit_event a WHERE a.tenant_id=j.tenant_id AND a.resource_id=j.id::text AND a.action='atende.license.renewal_recovery_completed') recovery_completed
        FROM fmcc_atende_native_lifecycle_job j LEFT JOIN LATERAL (
          SELECT count(*)::int n,max(occurred_at) last_attempt FROM fmcc_audit_event WHERE tenant_id=j.tenant_id AND resource_id=j.id::text AND action='atende.license.lifecycle_recovery_failed'
        ) failure ON true WHERE j.tenant_id=$1 AND j.product_id=$2 ORDER BY j.created_at DESC,j.id DESC LIMIT 101`,[context.tenantId,productId])).rows;
      const asOf = new Date(valid.rows[0].as_of).toISOString();
      await client.query("COMMIT");
      return { asOf, deliveryTotals, mappings: mappings.slice(0, 100), decisions: decisions.slice(0, 100), commands: commands.slice(0, 100), options,
        jobs:{items:jobs.slice(0,100),truncated:jobs.length>100},
        restoration:{bindings:restorationBindings.slice(0,100),decisions:restorationDecisions.slice(0,100),truncated:restorationBindings.length>100||restorationDecisions.length>100},
        migration:{bindings:migrationBindings.slice(0,100),decisions:migrationDecisions.slice(0,100),truncated:migrationBindings.length>100||migrationDecisions.length>100},
        suspension:{bindings:suspendBindings.slice(0,100),due:suspendDue.slice(0,100),decisions:suspendDecisions.slice(0,100),truncated:suspendBindings.length>100||suspendDue.length>100||suspendDecisions.length>100},
        lifecycle: {bindings:lifecycleBindings.slice(0,100),cancellations:cancellations.slice(0,100),truncated:lifecycleBindings.length>100||cancellations.length>100},
        truncated: { mappings: mappings.length > 100, decisions: decisions.length > 100, commands: commands.length > 100 } };
    } catch (error) { await client.query("ROLLBACK"); throw error; }
    finally { client.release(); }
  }
}
