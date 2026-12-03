import type { AtendeMappingInput, AtendePrepareInput } from "@/domain/billing/atende-native-license";
import type { RestorationAction,RestorationInput } from "@/domain/billing/atende-native-restoration";
import type { AtendeMigrationInput } from "@/domain/billing/atende-native-migration";
import type { AtendeSuspensionInput } from "@/domain/billing/atende-native-suspension";
import type { AtendeCancellationInput } from "@/domain/billing/atende-native-lifecycle";
import type { CommandLicensePlanCode } from "@/domain/integration/atendevendeia-license-contract";
import type { AtendeLicenseOptions, AtendeLicenseReceiverHandoff } from "@/infrastructure/billing/postgres-atende-license-repository";

export type LicenseOptions = Omit<AtendeLicenseOptions, "invoices"> & {
  invoices: (Omit<AtendeLicenseOptions["invoices"][number], "periodEnd"> & { periodEnd: string | null })[];
};
export interface LicenseMappingView {
  id: string; plan_code: string; local_plan_code: CommandLicensePlanCode;
  mapping_revision: number; commercial_plan_revision: number;
  catalog_version: string; catalog_sha256: string; amount_minor: string;
  currency: string; interval: string; source_ref: string; created_at: string;
}
export interface LicenseDecisionView {
  id: string; license_id: string; invoice_id: string; command_id: string;
  terms: AtendePrepareInput & { expectedRevision: number; projectionStart: string; projectionEnd: string };
  proof_state: string; proof_outcome: string | null; proof_revision: number;
  proof_claimed_at: string | null; verified_at: string | null; created_at: string;
}
export interface LicenseCommandView {
  id: string; license_id: string; decision_id: string; invoice_id: string | null;
  lifecycleAction?: "CANCEL" | "SUSPEND" | "MIGRATE_PLAN" | RestorationAction; effectiveAt?: string; financialObservedAt?:string;
  fence_attempts?:number;next_fence_at?:string|null;fence?:{fenced_at:string;body_sha256:string}|null;
  revision: number; body_sha256: string; state: string; attempts: number;
  receipt: { revision: number; applied_at: string; projection_sha256: string } | null;
  current_projection: { revision: number | null; projection_sha256: string | null; integrity: string } | null;
  review_required: string | null; last_error: string | null;
  created_at: string; delivered_at: string | null; lease_until: string | null;
  apply_attempts: number; readback_attempts: number; next_apply_at: string | null; next_receipt_at: string | null;
  last_not_found_at: string | null; last_not_found_proof_revision: number | null;
  receiverHandoff: AtendeLicenseReceiverHandoff;
}
export interface AtendeLicenseView {
  observedAt: number;
  asOf: string;
  deliveryTotals: { pending: number; processing: number; unknown: number; delivered: number; blocked: number; superseded?: number };
  truncated: { mappings: boolean; decisions: boolean; commands: boolean };
  mappings: LicenseMappingView[]; decisions: LicenseDecisionView[]; commands: LicenseCommandView[];
  options: LicenseOptions;
  jobs?:{items:{id:string;license_id:string;kind:string;state:string;attempts:number;run_at:string;expires_at:string;next_at:string;command_id:string|null;last_error:string|null;recoverExpired?:boolean;recoveryFailures?:number;recoveryLastAttempt?:string|null;recoveryOf?:string|null;recoveryDisabled?:boolean;recoveryCompleted?:boolean;renewalRecoveryAttempts?:number}[];truncated:boolean};
  restoration?:{
    bindings:{id:string;local_tenant_id:string;last_revision:number;lifecycle_status:string;period_end:string|null;review_required:string|null;action:RestorationAction;policy_id:string|null;version:number|null;enabled:boolean|null;invoice_id:string|null;invoice_status:string|null;payment_status:string|null;invoice_period_end:string|null;amount_minor:string|null}[];
    decisions:{id:string;command_id:string;license_id:string;invoice_id:string;action:RestorationAction;proof_state:string;proof_outcome:string|null;input:RestorationInput;created_at:string}[];
    truncated:boolean;
  };
  migration?: {
    bindings:{id:string;mapping_id:string;subscription_id:string;local_tenant_id:string;last_revision:number;period_end:string|null;lifecycle_status:string;review_required:string|null;policy_id:string|null;version:number|null;enabled:boolean|null;source_mapping_id:string|null;target_mapping_id:string|null}[];
    decisions:{id:string;command_id:string;license_id:string;invoice_id:string;proof_state:string;proof_outcome:string|null;input:AtendeMigrationInput;period_start:string;period_end:string;amount_minor:string;target_plan:CommandLicensePlanCode;invoice_status:string;payment_status:string|null}[];
    truncated:boolean;
  };
  suspension?: {
    bindings:{id:string;subscription_id:string;local_tenant_id:string;last_revision:number;period_end:string|null;lifecycle_status:string;review_required:string|null;policy_id:string|null;version:number|null;enabled:boolean|null;calendar_revision:string|null}[];
    due:{license_id:string;invoice_id:string;version:number;due_date:string;approval_reference:string}[];
    decisions:{id:string;command_id:string;proof_state:string;proof_outcome:string|null;terms:AtendeSuspensionInput}[];
    truncated:boolean;
  };
  lifecycle: { bindings: {id:string;local_tenant_id:string;last_revision:number;period_end:string|null;lifecycle_status:string;review_required:string|null;policy_id:string|null;version:number|null;enabled:boolean|null;approval_reference:string|null}[];
    cancellations: {id:string;license_id:string;command_id:string;terms:AtendeCancellationInput;created_at:string}[];truncated:boolean };
  capabilities: { deliveryEnabled: boolean; verificationEnabled: boolean; workerEnabled: boolean; renewalInvoiceEnabled: boolean; cancellationEnabled: boolean; suspensionEnabled?: boolean; migrationEnabled?:boolean;restorationEnabled?:boolean;jobsEnabled?:boolean;recoveryEnabled?:boolean;
    maxApplyAttempts: number; maxReceiptAttempts: number };
}
export type LicenseAction =
  | { action: "publish_mapping"; input: AtendeMappingInput }
  | { action: "prepare"; input: AtendePrepareInput }
  | { action: "verify_and_queue"; decisionId: string }
  | { action: "dispatch" | "reconcile" | "retry_exact" | "fence_suspension" | "fence_migration" | "fence_restoration"; commandId: string };

const invalid = (): never => { throw new Error("license_view_unavailable"); };
const record = (v: unknown): Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v)
  ? v as Record<string, unknown> : invalid();
const string = (v: unknown): string => typeof v === "string" && v.length <= 2048 ? v : invalid();
const amount = (v: unknown): string => typeof v === "string" && /^\d+$/.test(v) && Number.isSafeInteger(Number(v)) ? v : invalid();
const nullableString = (v: unknown): string | null => v === null ? null : string(v);
const integer = (v: unknown): number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : invalid();
const boolean = (v: unknown): boolean => typeof v === "boolean" ? v : invalid();
function date(value: unknown): string {
  const v = value instanceof Date ? value.toISOString() : string(value);
  if (v.length !== 24 || !Number.isFinite(Date.parse(v)) || new Date(v).toISOString() !== v) return invalid();
  return v;
}
const nullableDate = (v: unknown): string | null => v === null ? null : date(v);
function rows<T>(value: unknown, read: (row: Record<string, unknown>) => T): T[] {
  if (!Array.isArray(value) || value.length > 100) return invalid();
  return value.map(v => read(record(v)));
}
const restorationAction=(v:unknown):RestorationAction=>v==="REACTIVATE"||v==="REFUND_REVOKE"?v:invalid();
const planCode = (v: unknown): CommandLicensePlanCode => ["BASIC", "STANDARD", "PRO", "PREMIUM"].includes(string(v))
  ? v as CommandLicensePlanCode : invalid();

/** Select only display fields. Missing/invalid data never becomes an empty or
 * permissive UI. Dates are normalized for both SSR and the JSON refresh path. */
export function readAtendeLicenseView(value: unknown, observedAt?: number): AtendeLicenseView {
  const v = record(value), options = record(v.options), capabilities = record(v.capabilities);
  const truncated = record(options.truncated), recordTruncation = record(v.truncated), totals = record(v.deliveryTotals);
  const asOf = date(v.asOf), lifecycle = record(v.lifecycle);
  const suspension = v.suspension===undefined ? null : record(v.suspension);
  if(capabilities.suspensionEnabled===true&&!suspension)return invalid();
  const migration=v.migration===undefined?null:record(v.migration);
  if(capabilities.migrationEnabled===true&&!migration)return invalid();
  const restoration=v.restoration===undefined?null:record(v.restoration);
  if(capabilities.restorationEnabled===true&&!restoration)return invalid();
  const jobs=v.jobs===undefined?null:record(v.jobs);
  if(capabilities.jobsEnabled===true&&!jobs)return invalid();
  return {
    ...(jobs?{jobs:{items:rows(jobs.items,j=>{
      const i=record(j.input),o=record(i.operation),kind=string(o.kind);
      if(!["RENEW_PROOF","MIGRATION_PROOF","SUSPEND","RESTORATION"].includes(kind))return invalid();
      const action=kind==="RESTORATION"?restorationAction(record(o.input).action):kind;
      return {id:string(j.id),license_id:string(j.license_id),kind:action,state:string(j.state),attempts:integer(j.attempts),run_at:date(j.run_at),expires_at:date(j.expires_at),next_at:date(j.next_at),command_id:nullableString(j.command_id),last_error:nullableString(j.last_error),
        ...(i.recoverExpired===undefined?{}:{recoverExpired:boolean(i.recoverExpired)}),
        ...(j.recovery_failures===undefined?{}:{recoveryFailures:integer(j.recovery_failures),recoveryLastAttempt:nullableDate(j.recovery_last_attempt)}),
        ...(j.recovery_disabled===undefined?{}:{recoveryDisabled:boolean(j.recovery_disabled)}),
        ...(j.recovery_completed===undefined?{}:{recoveryCompleted:boolean(j.recovery_completed)}),
        ...(j.renewal_recovery_attempts===undefined?{}:{renewalRecoveryAttempts:integer(j.renewal_recovery_attempts)}),
        recoveryOf:typeof i.approvalReference==="string"&&i.approvalReference.startsWith("recovery:")?i.approvalReference.slice(9):null};
    }),truncated:boolean(jobs.truncated)}}:{}),
    ...(restoration?{restoration:{
      bindings:rows(restoration.bindings,b=>({id:string(b.id),local_tenant_id:string(b.local_tenant_id),last_revision:integer(b.last_revision),
        lifecycle_status:string(b.lifecycle_status),period_end:nullableDate(b.period_end),review_required:nullableString(b.review_required),
        action:restorationAction(b.action),policy_id:nullableString(b.policy_id),version:b.version===null?null:integer(b.version),
        enabled:b.enabled===null?null:boolean(b.enabled),invoice_id:nullableString(b.invoice_id),invoice_status:nullableString(b.invoice_status),
        payment_status:nullableString(b.payment_status),invoice_period_end:nullableDate(b.invoice_period_end),amount_minor:b.amount_minor===null?null:amount(b.amount_minor)})),
      decisions:rows(restoration.decisions,d=>{const i=record(d.input);return {id:string(d.id),command_id:string(d.command_id),
        license_id:string(d.license_id),invoice_id:string(d.invoice_id),action:restorationAction(d.action),proof_state:string(d.proof_state),
        proof_outcome:nullableString(d.proof_outcome),created_at:date(d.created_at),
        input:{action:restorationAction(i.action),operationId:string(i.operationId),licenseId:string(i.licenseId),invoiceId:string(i.invoiceId),
          expectedRevision:integer(i.expectedRevision),policyId:string(i.policyId),policyVersion:integer(i.policyVersion),
          approvalReference:string(i.approvalReference),consentReference:nullableString(i.consentReference)}};}),
      truncated:boolean(restoration.truncated),
    }}:{}),
    ...(migration?{migration:{
      bindings:rows(migration.bindings,b=>({id:string(b.id),mapping_id:string(b.mapping_id),subscription_id:string(b.subscription_id),
        local_tenant_id:string(b.local_tenant_id),last_revision:integer(b.last_revision),period_end:nullableDate(b.period_end),
        lifecycle_status:string(b.lifecycle_status),review_required:nullableString(b.review_required),policy_id:nullableString(b.policy_id),
        version:b.version===null?null:integer(b.version),enabled:b.enabled===null?null:boolean(b.enabled),
        source_mapping_id:nullableString(b.source_mapping_id),target_mapping_id:nullableString(b.target_mapping_id)})),
      decisions:rows(migration.decisions,d=>{const i=record(d.input);return {id:string(d.id),command_id:string(d.command_id),
        license_id:string(d.license_id),invoice_id:string(d.invoice_id),proof_state:string(d.proof_state),proof_outcome:nullableString(d.proof_outcome),
        input:{operationId:string(i.operationId),licenseId:string(i.licenseId),expectedRevision:integer(i.expectedRevision),targetMappingId:string(i.targetMappingId),
          periodEnd:date(i.periodEnd),policyId:string(i.policyId),policyVersion:integer(i.policyVersion),approvalReference:string(i.approvalReference),consentReference:string(i.consentReference)},
        period_start:date(d.period_start),period_end:date(d.period_end),amount_minor:amount(d.amount_minor),target_plan:planCode(d.target_plan),
        invoice_status:string(d.invoice_status),payment_status:nullableString(d.payment_status)};}),
      truncated:boolean(migration.truncated),
    }}:{}),
    ...(suspension?{suspension:{
      bindings:rows(suspension.bindings,b=>({id:string(b.id),subscription_id:string(b.subscription_id),local_tenant_id:string(b.local_tenant_id),
        last_revision:integer(b.last_revision),period_end:nullableDate(b.period_end),lifecycle_status:string(b.lifecycle_status),
        review_required:nullableString(b.review_required),policy_id:nullableString(b.policy_id),version:b.version===null?null:integer(b.version),
        enabled:b.enabled===null?null:boolean(b.enabled),calendar_revision:nullableString(b.calendar_revision)})),
      due:rows(suspension.due,d=>({license_id:string(d.license_id),invoice_id:string(d.invoice_id),version:integer(d.version),
        due_date:/^20\d{2}-\d{2}-\d{2}$/.test(string(d.due_date))?string(d.due_date):invalid(),approval_reference:string(d.approval_reference)})),
      decisions:rows(suspension.decisions,d=>{const t=record(d.terms);return {id:string(d.id),command_id:string(d.command_id),proof_state:string(d.proof_state),
        proof_outcome:nullableString(d.proof_outcome),terms:{operationId:string(t.operationId),licenseId:string(t.licenseId),invoiceId:string(t.invoiceId),
          expectedRevision:integer(t.expectedRevision),policyId:string(t.policyId),policyVersion:integer(t.policyVersion),approvalReference:string(t.approvalReference)}};}),
      truncated:boolean(suspension.truncated),
    }}:{}),
    observedAt: observedAt ?? Date.parse(asOf), asOf,
    deliveryTotals: { pending: integer(totals.pending), processing: integer(totals.processing), unknown: integer(totals.unknown),
      delivered: integer(totals.delivered), blocked: integer(totals.blocked), ...(totals.superseded===undefined?{}:{superseded:integer(totals.superseded)}) },
    truncated: { mappings: boolean(recordTruncation.mappings), decisions: boolean(recordTruncation.decisions), commands: boolean(recordTruncation.commands) },
    capabilities: { deliveryEnabled: boolean(capabilities.deliveryEnabled),
      verificationEnabled: boolean(capabilities.verificationEnabled), workerEnabled: boolean(capabilities.workerEnabled), renewalInvoiceEnabled: boolean(capabilities.renewalInvoiceEnabled), cancellationEnabled: boolean(capabilities.cancellationEnabled), ...(capabilities.suspensionEnabled === undefined ? {} : { suspensionEnabled: boolean(capabilities.suspensionEnabled) }),
      ...(capabilities.migrationEnabled===undefined?{}:{migrationEnabled:boolean(capabilities.migrationEnabled)}),
      ...(capabilities.restorationEnabled===undefined?{}:{restorationEnabled:boolean(capabilities.restorationEnabled)}),
      ...(capabilities.jobsEnabled===undefined?{}:{jobsEnabled:boolean(capabilities.jobsEnabled)}),
      ...(capabilities.recoveryEnabled===undefined?{}:{recoveryEnabled:boolean(capabilities.recoveryEnabled)}),
      maxApplyAttempts: integer(capabilities.maxApplyAttempts), maxReceiptAttempts: integer(capabilities.maxReceiptAttempts) },
    lifecycle: { truncated: boolean(lifecycle.truncated), bindings: rows(lifecycle.bindings,b=>({id:string(b.id),local_tenant_id:string(b.local_tenant_id),last_revision:integer(b.last_revision),period_end:nullableDate(b.period_end),lifecycle_status:string(b.lifecycle_status),review_required:nullableString(b.review_required),policy_id:nullableString(b.policy_id),version:b.version===null?null:integer(b.version),enabled:b.enabled===null?null:boolean(b.enabled),approval_reference:nullableString(b.approval_reference)})),
      cancellations:rows(lifecycle.cancellations,d=>{const t=record(d.terms);return {id:string(d.id),license_id:string(d.license_id),command_id:string(d.command_id),created_at:date(d.created_at),terms:{operationId:string(t.operationId),licenseId:string(t.licenseId),expectedRevision:integer(t.expectedRevision),effectiveAt:date(t.effectiveAt),policyId:string(t.policyId),policyVersion:integer(t.policyVersion),approvalReference:string(t.approvalReference),consentReference:string(t.consentReference)}};}) },
    options: {
      plans: rows(options.plans, p => ({ id: string(p.id), planCode: string(p.planCode), name: string(p.name),
        amountMinor: amount(p.amountMinor), currency: string(p.currency), interval: string(p.interval), status: string(p.status) })),
      invoices: rows(options.invoices, i => ({ id: string(i.id), customerId: string(i.customerId), customerReference: string(i.customerReference),
        subscriptionId: string(i.subscriptionId), planCode: string(i.planCode), amountMinor: amount(i.amountMinor), currency: string(i.currency),
        status: string(i.status), periodEnd: nullableDate(i.periodEnd), provider: string(i.provider), gatewayAccountId: string(i.gatewayAccountId),
        paymentStatus: string(i.paymentStatus), providerCustomerRef: nullableString(i.providerCustomerRef), decisionId: nullableString(i.decisionId) })),
      sources: rows(options.sources, s => ({ id: string(s.id), name: string(s.name), origin: string(s.origin) })),
      truncated: { plans: boolean(truncated.plans), invoices: boolean(truncated.invoices), sources: boolean(truncated.sources) },
    },
    mappings: rows(v.mappings, m => ({ id: string(m.id), plan_code: string(m.plan_code), local_plan_code: planCode(m.local_plan_code),
      mapping_revision: integer(m.mapping_revision), commercial_plan_revision: integer(m.commercial_plan_revision),
      catalog_version: string(m.catalog_version), catalog_sha256: string(m.catalog_sha256), amount_minor: amount(m.amount_minor),
      currency: string(m.currency), interval: string(m.interval), source_ref: string(m.source_ref), created_at: date(m.created_at) })),
    decisions: rows(v.decisions, d => {
      const t = record(d.terms), adoption = t.adoptionReference === null ? null : record(t.adoptionReference);
      return { id: string(d.id), license_id: string(d.license_id), invoice_id: string(d.invoice_id), command_id: string(d.command_id),
        proof_state: string(d.proof_state), proof_outcome: nullableString(d.proof_outcome), proof_revision: integer(d.proof_revision),
        proof_claimed_at: nullableDate(d.proof_claimed_at),
        verified_at: nullableDate(d.verified_at), created_at: date(d.created_at),
        terms: { operationId: string(t.operationId), invoiceId: string(t.invoiceId), sourceId: string(t.sourceId), mappingId: string(t.mappingId),
          periodStart: date(t.periodStart), periodEnd: date(t.periodEnd), providerCustomerRef: string(t.providerCustomerRef), sourceRef: string(t.sourceRef),
          expectedProjectionSha256: nullableString(t.expectedProjectionSha256),
          adoptionReference: adoption ? { adoption_id: string(adoption.adoption_id), version: integer(adoption.version) } : null,
          ...(t.lifecycleOperation === undefined ? {} : t.lifecycleOperation === "RENEW" ? { lifecycleOperation: "RENEW" as const } : invalid()),
          expectedRevision: integer(t.expectedRevision), projectionStart: date(t.projectionStart), projectionEnd: date(t.projectionEnd) } };
    }),
    commands: rows(v.commands, c => {
      const receipt = c.receipt === null ? null : record(c.receipt), projection = c.current_projection === null ? null : record(c.current_projection);
      const handoff = record(c.receiverHandoff), scope = record(handoff.scope), plan = record(handoff.planBinding);
      const adoption = handoff.adoptionReference === null ? null : record(handoff.adoptionReference);
      return { id: string(c.id), license_id: string(c.license_id), decision_id: string(c.decision_id), invoice_id: nullableString(c.invoice_id),
        ...(c.lifecycleAction===undefined ? (c.invoice_id===null?invalid():{}) : c.lifecycleAction==="CANCEL" && c.invoice_id===null ? {lifecycleAction:"CANCEL" as const,effectiveAt:date(c.effectiveAt)} : c.lifecycleAction==="SUSPEND" && c.invoice_id!==null ? {lifecycleAction:"SUSPEND" as const,effectiveAt:date(c.effectiveAt)} : c.lifecycleAction==="MIGRATE_PLAN"&&c.invoice_id!==null?{lifecycleAction:"MIGRATE_PLAN" as const,effectiveAt:date(c.effectiveAt),financialObservedAt:date(c.financialObservedAt)}:(c.lifecycleAction==="REACTIVATE"||c.lifecycleAction==="REFUND_REVOKE")&&c.invoice_id!==null?{lifecycleAction:restorationAction(c.lifecycleAction),effectiveAt:date(c.effectiveAt),financialObservedAt:date(c.financialObservedAt)}:invalid()),
        ...(c.fence_attempts===undefined?{}:{fence_attempts:integer(c.fence_attempts),next_fence_at:nullableDate(c.next_fence_at),
          fence:c.fence===null?null:{fenced_at:date(record(c.fence).fenced_at),body_sha256:string(record(c.fence).body_sha256)}}),
        revision: integer(c.revision), body_sha256: string(c.body_sha256), state: string(c.state), attempts: integer(c.attempts),
        review_required: nullableString(c.review_required), last_error: nullableString(c.last_error), created_at: date(c.created_at),
        delivered_at: nullableDate(c.delivered_at), lease_until: nullableDate(c.lease_until),
        apply_attempts: integer(c.apply_attempts), readback_attempts: integer(c.readback_attempts), next_apply_at: nullableDate(c.next_apply_at),
        next_receipt_at: nullableDate(c.next_receipt_at), last_not_found_at: nullableDate(c.last_not_found_at),
        last_not_found_proof_revision: c.last_not_found_proof_revision === null ? null : integer(c.last_not_found_proof_revision),
        receiverHandoff: { scope: { command_tenant_id: string(scope.command_tenant_id), command_product_id: string(scope.command_product_id),
          command_source_id: string(scope.command_source_id), command_customer_id: string(scope.command_customer_id),
          customer_binding_id: string(scope.customer_binding_id), command_subscription_id: string(scope.command_subscription_id), local_tenant_id: string(scope.local_tenant_id) },
          licenseId: string(handoff.licenseId), planBinding: { mapping_id: string(plan.mapping_id), mapping_revision: integer(plan.mapping_revision),
            commercial_plan_code: string(plan.commercial_plan_code), commercial_plan_revision: integer(plan.commercial_plan_revision), local_plan_code: planCode(plan.local_plan_code),
            catalog_version: string(plan.catalog_version), catalog_sha256: string(plan.catalog_sha256) },
          expectedProjectionSha256: nullableString(handoff.expectedProjectionSha256),
          adoptionReference: adoption ? { adoption_id: string(adoption.adoption_id), version: integer(adoption.version) } : null },
        receipt: receipt ? { revision: integer(receipt.revision), applied_at: date(receipt.applied_at), projection_sha256: string(receipt.projection_sha256) } : null,
        current_projection: projection ? { revision: projection.revision === null ? null : integer(projection.revision),
          projection_sha256: nullableString(projection.projection_sha256), integrity: string(projection.integrity) } : null };
    }),
  };
}

export function moneyLabel(amountMinor: string, currency: string): string {
  if (!/^\d+$/.test(amountMinor) || !Number.isSafeInteger(Number(amountMinor)) || !/^[A-Z]{3}$/.test(currency)) return "Valor indisponível";
  return new Intl.NumberFormat("pt-BR", { style: "currency", currency }).format(Number(amountMinor) / 100);
}
export function dateLabel(value: string | null): string {
  return value ? new Intl.DateTimeFormat("pt-BR", { dateStyle: "short", timeStyle: "medium", timeZone: "UTC" }).format(new Date(value)) + " UTC" : "Não registrado";
}
export function utcInput(value: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?$/.test(value)) return null;
  const parsed = new Date(value + "Z");
  if (!Number.isFinite(parsed.getTime())) return null;
  const iso = parsed.toISOString();
  const normalized = value.length === 16 ? value + ":00.000" : value.length === 19 ? value + ".000" : value.padEnd(23, "0");
  return iso === normalized + "Z" ? iso : null;
}
const proofFresh = (date: string | null, now: number): boolean => date !== null && Date.parse(date) <= now && now - Date.parse(date) <= 300_000;
const due = (date: string | null, now: number): boolean => date === null || Date.parse(date) <= now;
export function commandActions(view: AtendeLicenseView, command: LicenseCommandView, canWrite: boolean, now = view.observedAt): ("dispatch" | "reconcile" | "retry_exact" | "fence_suspension" | "fence_migration" | "fence_restoration")[] {
  if (!canWrite || !view.capabilities.deliveryEnabled) return [];
  const applyAvailable = command.apply_attempts < view.capabilities.maxApplyAttempts && due(command.next_apply_at, now);
  const receiptAvailable = command.readback_attempts < view.capabilities.maxReceiptAttempts && due(command.next_receipt_at, now);
  if (command.state === "pending" && !command.review_required) return applyAvailable && (!command.lifecycleAction || (command.lifecycleAction==="CANCEL"?view.capabilities.cancellationEnabled&&Date.parse(command.effectiveAt??"")<=now:command.lifecycleAction==="MIGRATE_PLAN"?view.capabilities.migrationEnabled&&proofFresh(command.financialObservedAt??null,now)&&Date.parse(command.effectiveAt??"")<=now:["REACTIVATE","REFUND_REVOKE"].includes(command.lifecycleAction)?view.capabilities.restorationEnabled&&proofFresh(command.financialObservedAt??null,now)&&Date.parse(command.effectiveAt??"")<=now:view.capabilities.suspensionEnabled&&proofFresh(command.effectiveAt??null,now))) ? ["dispatch"] : [];
  if (command.state === "processing") return receiptAvailable && command.lease_until && Date.parse(command.lease_until) <= now ? ["reconcile"] : [];
  const actions: ("reconcile" | "retry_exact" | "fence_suspension" | "fence_migration" | "fence_restoration")[] = receiptAvailable && ["unknown", "delivered", "blocked"].includes(command.state) ? ["reconcile"] : [];
  if(command.lifecycleAction==="REACTIVATE"||command.lifecycleAction==="REFUND_REVOKE"){
    if(view.capabilities.restorationEnabled&&["unknown","blocked"].includes(command.state)&&!command.receipt&&!command.fence&&command.apply_attempts>0&&command.fence_attempts!==undefined&&command.fence_attempts<12&&due(command.next_fence_at??null,now)&&command.financialObservedAt&&now-Date.parse(command.financialObservedAt)>300_000)actions.push("fence_restoration");
    return actions;
  }
  if(command.lifecycleAction==="MIGRATE_PLAN"){
    if(view.capabilities.migrationEnabled&&["unknown","blocked"].includes(command.state)&&!command.receipt&&!command.fence&&command.apply_attempts>0&&
      command.fence_attempts!==undefined&&command.fence_attempts<12&&due(command.next_fence_at??null,now)&&command.financialObservedAt&&now-Date.parse(command.financialObservedAt)>300_000)actions.push("fence_migration");
    return actions;
  }
  if(command.lifecycleAction==="SUSPEND"){
    if(view.capabilities.suspensionEnabled&&["unknown","blocked"].includes(command.state)&&!command.receipt&&!command.fence&&command.apply_attempts>0&&
      command.fence_attempts!==undefined&&command.fence_attempts<12&&due(command.next_fence_at??null,now)&&command.effectiveAt&&now-Date.parse(command.effectiveAt)>300_000)actions.push("fence_suspension");
    return actions;
  }
  if(command.lifecycleAction==="CANCEL") {
    if(view.capabilities.cancellationEnabled && Date.parse(command.effectiveAt??"")<=now && command.state==="unknown" && !command.receipt && !command.review_required && command.apply_attempts>0 && applyAvailable && proofFresh(command.last_not_found_at,now))actions.push("retry_exact");
    return actions;
  }
  const decision = view.decisions.find(d => d.id === command.decision_id);
  if (command.state === "unknown" && !command.receipt && !command.review_required && command.apply_attempts > 0 && applyAvailable &&
    proofFresh(command.last_not_found_at, now) && command.last_not_found_proof_revision !== null && decision?.proof_state === "verified" &&
    decision.proof_outcome === "settled_verified" && decision.proof_revision > command.last_not_found_proof_revision &&
    proofFresh(decision.verified_at, now) && decision.verified_at! >= command.last_not_found_at!) actions.push("retry_exact");
  return actions;
}
export function canVerify(view: AtendeLicenseView, decision: LicenseDecisionView, canWrite: boolean, now = view.observedAt): boolean {
  if (!canWrite || !view.capabilities.verificationEnabled || !["prepared", "needs_attention", "verified", "checking"].includes(decision.proof_state)) return false;
  if (decision.proof_state === "checking" && (!decision.proof_claimed_at || Date.parse(decision.proof_claimed_at) + 45_000 > now)) return false;
  const command = view.commands.find(c => c.id === decision.command_id);
  return !command || !command.review_required && (command.state === "pending" ||
    command.state === "blocked" && command.apply_attempts === 0 && command.receipt === null) ||
    command.state === "unknown" && (!command.review_required || command.review_required === "canonical_changed") &&
      command.receipt === null && command.apply_attempts < view.capabilities.maxApplyAttempts && proofFresh(command.last_not_found_at, now);
}
export function licenseOrigin(value: string): string | null {
  try {
    const url = new URL(value.trim());
    return url.protocol === "https:" && !url.username && !url.password && url.pathname === "/" && !url.search && !url.hash ? url.origin : null;
  } catch { return null; }
}
export const deliveryLabels: Record<string, string> = { pending: "Aguardando entrega", processing: "Em processamento",
  unknown: "Resultado incerto", delivered: "Entrega registrada", blocked: "Entrega bloqueada", superseded:"Retirada definitivamente" };
export const proofLabels: Record<string, string> = { prepared: "Termos preparados", checking: "Verificação em andamento",
  verified: "Pagamento verificado", needs_attention: "Pagamento requer atenção" };
export const proofOutcomeLabels: Record<string, string> = { settled_verified: "Liquidação verificada", unpaid_verified: "Pagamento não liquidado",
  reversed_verified: "Reversão verificada", needs_attention: "Verificação inconclusiva" };
export const integrityLabels: Record<string, string> = { CONSISTENT: "Projeção consistente na consulta",
  MISMATCH: "Projeção divergente", UNMANAGED: "Assinatura local sem vínculo Command", ABSENT: "Projeção ausente" };

export function readActionResult(action: LicenseAction, value: unknown): Record<string, unknown> {
  const result = record(value);
  if (action.action === "publish_mapping") {
    if (!string(result.id) || result.plan_code !== action.input.planCode || result.local_plan_code !== action.input.localPlanCode || result.source_ref !== action.input.sourceRef) return invalid();
  } else if (action.action === "prepare") {
    if (!string(result.id) || record(result.terms).operationId !== action.input.operationId) return invalid();
  } else if (action.action === "verify_and_queue") {
    if (result.decisionId !== action.decisionId || !["pending", "processing", "unknown", "delivered", "blocked", "needs_attention"].includes(string(result.state)) ||
      !(result.commandId === null || typeof result.commandId === "string" && result.commandId.length > 0)) return invalid();
  } else if (result.commandId !== action.commandId || !["pending", "processing", "unknown", "delivered", "blocked", ...(["fence_suspension","fence_migration","fence_restoration"].includes(action.action)?["superseded"]:[])].includes(string(result.state)) ||
    !(result.reviewRequired === null || typeof result.reviewRequired === "string")) return invalid();
  return result;
}

export function failureMessage(status: number, code: unknown): string {
  if (status === 401 || status === 403) return "Acesso não autorizado. Confira sua sessão, permissão FM e senha de reautenticação.";
  const messages: Record<string, string> = {
    "atende.license.payment_readback_disabled": "A verificação de pagamento está desativada pela configuração da FM.",
    "atende.license.sender_disabled": "A entrega de licenças está desativada pela configuração da FM.",
    "atende.license.mapping_immutable": "Este plano já possui um vínculo imutável. Consulte o vínculo publicado.",
    "atende.license.immutable_offer_mismatch": "A oferta, a fatura ou o vínculo de plano mudou. Atualize a consulta e revise os dados.",
    "atende.license.canonical_payment_not_settled": "A fatura e o pagamento ainda não têm quitação canônica confirmada.",
    "atende.license.proof_in_progress": "A verificação ainda está em andamento. Atualize a consulta após o prazo de processamento.",
    "atende.license.delivery_in_progress": "A entrega ainda está em andamento. Aguarde o prazo e consulte o recibo.",
    "atende.license.prior_command_unresolved": "Existe uma operação anterior pendente de resolução para esta licença. Consulte o histórico.",
    "atende.license.invoice_period_conflict": "O fim do período deve coincidir com a vigência registrada na fatura.",
    "atende.license.same_plan_active_extension_required": "A extensão exige a mesma oferta, licença vigente e período pago contíguo.",
    "atende.license.initial_period_not_current": "O período da primeira concessão deve estar vigente no momento da preparação.",
    "atende.license.retry_exact_not_authorized": "A recuperação ainda exige consulta recente sem recibo e uma nova verificação financeira. Atualize o histórico.",
    "atende.license.retry_projection_changed": "A projeção no AtendeVendeIA mudou. A recuperação exige revisão específica.",
    "atende.license.apply_budget_exhausted": "O limite de tentativas de entrega foi atingido. Encaminhe o histórico para revisão operacional.",
    "atende.license.receipt_budget_exhausted": "O limite de consultas de recibo foi atingido. Encaminhe o histórico para revisão operacional.",
    "atende.license.apply_backoff_required": "Aguarde o prazo indicado para a próxima tentativa e atualize a consulta.",
    "atende.license.receipt_backoff_required": "Aguarde o prazo indicado para a próxima consulta de recibo.",
  };
  return typeof code === "string" && Object.hasOwn(messages, code) ? messages[code]
    : status === 400 ? "Confira os campos e a referência da aprovação antes de prosseguir."
      : status === 409 ? "Os dados ou o estado da operação mudaram. Atualize a consulta e revise o histórico."
        : "Não foi possível confirmar o resultado. Atualize a consulta antes de prosseguir; preserve o identificador da operação.";
}
