import { sql } from "drizzle-orm";
import { bigint, boolean, check, date, foreignKey, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { billingInvoices } from "./billing-schema";
import { productDefinitions } from "./platform-schema";

/** Native Atende metadata references canonical billing; it is not another billing ledger. */
export const atendeNativeLicenseMappings = pgTable("fmcc_atende_native_license_mapping", {
  id: uuid("id").defaultRandom().primaryKey(), tenantId: text("tenant_id").notNull(),
  productId: uuid("product_id").notNull(), planId: uuid("plan_id").notNull(),
  planCode: text("plan_code").notNull(), mappingRevision: integer("mapping_revision").notNull().default(1),
  commercialPlanRevision: integer("commercial_plan_revision").notNull().default(1),
  localPlanCode: text("local_plan_code").notNull(), catalogVersion: text("catalog_version").notNull(),
  catalogSha256: text("catalog_sha256").notNull(), amountMinor: bigint("amount_minor", { mode: "number" }).notNull(),
  currency: text("currency").notNull(), interval: text("interval").notNull(),
  planName: text("plan_name").notNull(), sourceRef: text("source_ref").notNull(), actorId: text("actor_id").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, t => [
  uniqueIndex("fmcc_atende_native_mapping_scope_uq").on(t.tenantId, t.productId, t.id),
  uniqueIndex("fmcc_atende_native_mapping_offer_uq").on(t.tenantId, t.productId, t.planCode),
  foreignKey({ name: "fmcc_atende_native_mapping_product_fk", columns: [t.tenantId, t.productId], foreignColumns: [productDefinitions.tenantId, productDefinitions.id] }),
  check("fmcc_atende_native_mapping_revision_ck", sql`${t.mappingRevision} = 1 AND ${t.commercialPlanRevision} = 1`),
  check("fmcc_atende_native_mapping_plan_ck", sql`${t.localPlanCode} in ('BASIC','STANDARD','PRO','PREMIUM') AND ${t.amountMinor}>0 AND ${t.currency}='BRL'`),
]);
export const atendeNativeLicenseBindings = pgTable("fmcc_atende_native_license_binding", {
  id: uuid("id").defaultRandom().primaryKey(), tenantId: text("tenant_id").notNull(),
  productId: uuid("product_id").notNull(), sourceId: uuid("source_id").notNull(), customerId: uuid("customer_id").notNull(),
  customerBindingId: uuid("customer_binding_id").notNull(), subscriptionId: uuid("subscription_id").notNull(),
  localTenantId: text("local_tenant_id").notNull(), mappingId: uuid("mapping_id").notNull(),
  lastRevision: integer("last_revision").notNull().default(0), projectionSha256: text("projection_sha256"),
  periodStart: timestamp("period_start", { withTimezone: true }), periodEnd: timestamp("period_end", { withTimezone: true }),
  lifecycleStatus: text("lifecycle_status").notNull().default("ACTIVE"),
  reviewRequired: text("review_required"), createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, t => [
  uniqueIndex("fmcc_atende_native_binding_scope_uq").on(t.tenantId, t.productId, t.id),
  uniqueIndex("fmcc_atende_native_binding_subscription_uq").on(t.tenantId, t.productId, t.subscriptionId),
  uniqueIndex("fmcc_atende_native_binding_local_tenant_uq").on(t.tenantId, t.productId, t.localTenantId),
  foreignKey({ name: "fmcc_atende_native_binding_mapping_fk", columns: [t.tenantId, t.productId, t.mappingId], foreignColumns: [atendeNativeLicenseMappings.tenantId, atendeNativeLicenseMappings.productId, atendeNativeLicenseMappings.id] }),
  check("fmcc_atende_native_binding_revision_ck", sql`${t.lastRevision} >= 0`),
  check("fmcc_atende_native_binding_status_ck", sql`${t.lifecycleStatus} in ('ACTIVE','CANCELLED','PAST_DUE')`),
]);
export const atendeNativeLicenseDecisions = pgTable("fmcc_atende_native_license_decision", {
  id: uuid("id").defaultRandom().primaryKey(), tenantId: text("tenant_id").notNull(), productId: uuid("product_id").notNull(),
  licenseId: uuid("license_id").notNull(), invoiceId: uuid("invoice_id"), operationKind: text("operation_kind").notNull().default("GRANT"), operationId: uuid("operation_id").notNull(),
  commandId: uuid("command_id").notNull(), inputHash: text("input_hash").notNull(),
  terms: jsonb("terms").notNull(), sourceSnapshotHash: text("source_snapshot_hash").notNull(),
  canonicalSnapshotHash: text("canonical_snapshot_hash"), proofState: text("proof_state").notNull().default("prepared"),
  proofOutcome: text("proof_outcome"), verifiedAt: timestamp("verified_at", { withTimezone: true }),
  proofRevision: integer("proof_revision").notNull().default(0),
  proofClaim: uuid("proof_claim"), proofClaimedAt: timestamp("proof_claimed_at", { withTimezone: true }),
  actorId: text("actor_id").notNull(), createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, t => [
  uniqueIndex("fmcc_atende_native_decision_scope_uq").on(t.tenantId, t.productId, t.id),
  uniqueIndex("fmcc_atende_native_decision_invoice_uq").on(t.tenantId, t.invoiceId,t.operationKind).where(sql`${t.proofState}<>'superseded'`),
  uniqueIndex("fmcc_atende_paid_decision_invoice_uq").on(t.tenantId,t.invoiceId).where(sql`${t.operationKind} IN ('GRANT','MIGRATE_PLAN','REACTIVATE') AND ${t.proofState}<>'superseded'`),
  uniqueIndex("fmcc_atende_native_decision_operation_uq").on(t.tenantId, t.operationId),
  uniqueIndex("fmcc_atende_native_decision_command_uq").on(t.tenantId, t.commandId),
  foreignKey({ name: "fmcc_atende_native_decision_license_fk", columns: [t.tenantId, t.productId, t.licenseId], foreignColumns: [atendeNativeLicenseBindings.tenantId, atendeNativeLicenseBindings.productId, atendeNativeLicenseBindings.id] }),
  foreignKey({ name: "fmcc_atende_native_decision_invoice_fk", columns: [t.tenantId, t.invoiceId], foreignColumns: [billingInvoices.tenantId, billingInvoices.id] }),
  check("fmcc_atende_native_decision_kind_ck", sql`(${t.operationKind} in ('GRANT','SUSPEND','MIGRATE_PLAN','REACTIVATE','REFUND_REVOKE') AND ${t.invoiceId} IS NOT NULL) OR (${t.operationKind}='CANCEL' AND ${t.invoiceId} IS NULL)`),
  check("fmcc_atende_native_decision_retired_ck",sql`${t.proofState}<>'superseded' OR (${t.operationKind} IN ('SUSPEND','MIGRATE_PLAN','REACTIVATE','REFUND_REVOKE') AND ${t.proofClaim} IS NULL)`),
  check("fmcc_atende_native_decision_state_ck", sql`${t.proofState} in ('prepared','checking','verified','needs_attention','superseded')`),
]);
export const atendeNativeLicenseOutbox = pgTable("fmcc_atende_native_license_outbox", {
  id: uuid("id").primaryKey(), tenantId: text("tenant_id").notNull(), productId: uuid("product_id").notNull(),
  licenseId: uuid("license_id").notNull(), decisionId: uuid("decision_id").notNull(), invoiceId: uuid("invoice_id"), operationKind: text("operation_kind").notNull().default("GRANT"),
  revision: integer("revision").notNull(), body: text("body").notNull(), bodySha256: text("body_sha256").notNull(),
  state: text("state").notNull().default("pending"), claimToken: uuid("claim_token"),
  leaseUntil: timestamp("lease_until", { withTimezone: true }), attempts: integer("attempts").notNull().default(0),
  applyAttempts: integer("apply_attempts").notNull().default(0), readbackAttempts: integer("readback_attempts").notNull().default(0),
  nextApplyAt: timestamp("next_apply_at", { withTimezone: true }), nextReceiptAt: timestamp("next_receipt_at", { withTimezone: true }),
  fenceAttempts: integer("fence_attempts").notNull().default(0), nextFenceAt: timestamp("next_fence_at", { withTimezone: true }), fence: jsonb("fence"),
  lastNotFoundAt: timestamp("last_not_found_at", { withTimezone: true }), lastNotFoundCurrent: jsonb("last_not_found_current"),
  lastNotFoundProofRevision: integer("last_not_found_proof_revision"),
  receipt: jsonb("receipt"), currentProjection: jsonb("current_projection"), reviewRequired: text("review_required"),
  lastError: text("last_error"), createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  deliveredAt: timestamp("delivered_at", { withTimezone: true }),
}, t => [
  uniqueIndex("fmcc_atende_native_outbox_invoice_uq").on(t.tenantId, t.invoiceId,t.operationKind).where(sql`${t.state}<>'superseded'`),
  uniqueIndex("fmcc_atende_paid_outbox_invoice_uq").on(t.tenantId,t.invoiceId).where(sql`${t.operationKind} IN ('GRANT','MIGRATE_PLAN','REACTIVATE') AND ${t.state}<>'superseded'`),
  uniqueIndex("fmcc_atende_native_outbox_revision_uq").on(t.tenantId, t.licenseId, t.revision).where(sql`${t.state}<>'superseded'`),
  foreignKey({ name: "fmcc_atende_native_outbox_decision_fk", columns: [t.tenantId, t.productId, t.decisionId], foreignColumns: [atendeNativeLicenseDecisions.tenantId, atendeNativeLicenseDecisions.productId, atendeNativeLicenseDecisions.id] }),
  index("fmcc_atende_native_outbox_claim_idx").on(t.tenantId, t.state, t.createdAt),
  check("fmcc_atende_native_outbox_kind_ck", sql`(${t.operationKind} in ('GRANT','SUSPEND','MIGRATE_PLAN','REACTIVATE','REFUND_REVOKE') AND ${t.invoiceId} IS NOT NULL) OR (${t.operationKind}='CANCEL' AND ${t.invoiceId} IS NULL)`),
  check("fmcc_atende_native_outbox_retired_ck",sql`${t.state}<>'superseded' OR (${t.operationKind} IN ('SUSPEND','MIGRATE_PLAN','REACTIVATE','REFUND_REVOKE') AND (${t.attempts}=0 OR ${t.fence} IS NOT NULL) AND ${t.receipt} IS NULL AND ${t.claimToken} IS NULL AND ${t.leaseUntil} IS NULL)`),
  check("fmcc_atende_native_outbox_state_ck", sql`${t.state} in ('pending','processing','unknown','delivered','blocked','superseded')`),
  check("fmcc_atende_native_outbox_revision_ck", sql`${t.revision}>0 AND ${t.attempts}=${t.applyAttempts}+${t.readbackAttempts}+${t.fenceAttempts} AND ${t.applyAttempts}>=0 AND ${t.applyAttempts}<=3 AND ${t.readbackAttempts}>=0 AND ${t.readbackAttempts}<=12 AND ${t.fenceAttempts}>=0 AND ${t.fenceAttempts}<=12`),
  check("fmcc_atende_native_outbox_fence_ck",sql`${t.fence} IS NULL OR (${t.state}='superseded' AND ${t.operationKind} IN ('SUSPEND','MIGRATE_PLAN','REACTIVATE','REFUND_REVOKE') AND ${t.applyAttempts}>0 AND ${t.fenceAttempts}>0 AND ${t.receipt} IS NULL)`),
]);

/** Explicit versioned per-license policy; no inherited or default cancellation. */
export const atendeNativeLifecyclePolicies = pgTable("fmcc_atende_native_lifecycle_policy", {
  id: uuid("id").defaultRandom().primaryKey(), tenantId: text("tenant_id").notNull(),
  productId: uuid("product_id").notNull(), licenseId: uuid("license_id").notNull(),
  policyId: text("policy_id").notNull(), version: integer("version").notNull(),
  enabled: boolean("enabled").notNull(), approvalReference: text("approval_reference").notNull(),
  actorId: text("actor_id").notNull(), createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, t => [
  uniqueIndex("fmcc_atende_native_policy_revision_uq").on(t.tenantId, t.productId, t.licenseId, t.version),
  foreignKey({ name: "fmcc_atende_native_policy_binding_fk", columns: [t.tenantId, t.productId, t.licenseId],
    foreignColumns: [atendeNativeLicenseBindings.tenantId, atendeNativeLicenseBindings.productId, atendeNativeLicenseBindings.id] }),
  check("fmcc_atende_native_policy_version_ck", sql`${t.version} > 0`),
]);

/** Native SUSPEND policy and exact reviewed calendar; independent of CANCEL. */
export const atendeNativeSuspendPolicies = pgTable("fmcc_atende_native_suspend_policy", {
  id: uuid("id").defaultRandom().primaryKey(), tenantId: text("tenant_id").notNull(),
  productId: uuid("product_id").notNull(), licenseId: uuid("license_id").notNull(),
  policyId: text("policy_id").notNull(), version: integer("version").notNull(), enabled: boolean("enabled").notNull(),
  approvalReference: text("approval_reference").notNull(), actorId: text("actor_id").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  calendar: jsonb("calendar").notNull(), calendarSha256: text("calendar_sha256").notNull(),
}, t => [
  uniqueIndex("fmcc_atende_suspend_policy_revision_uq").on(t.tenantId,t.productId,t.licenseId,t.version),
  foreignKey({name:"fmcc_atende_suspend_policy_binding_fk",columns:[t.tenantId,t.productId,t.licenseId],
    foreignColumns:[atendeNativeLicenseBindings.tenantId,atendeNativeLicenseBindings.productId,atendeNativeLicenseBindings.id]}),
  check("fmcc_atende_suspend_policy_version_ck",sql`${t.version} > 0`),
  check("fmcc_atende_suspend_policy_hash_ck",sql`${t.calendarSha256} ~ '^[a-f0-9]{64}$'`),
]);
/** Contractual civil due date for an existing invoice. No synthetic invoice. */
export const atendeNativeSuspendDue = pgTable("fmcc_atende_native_suspend_due", {
  id: uuid("id").defaultRandom().primaryKey(), tenantId: text("tenant_id").notNull(),
  productId: uuid("product_id").notNull(), licenseId: uuid("license_id").notNull(), invoiceId: uuid("invoice_id").notNull(),
  version: integer("version").notNull(), dueDate: date("due_date",{mode:"string"}).notNull(),
  approvalReference: text("approval_reference").notNull(), actorId: text("actor_id").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, t => [
  uniqueIndex("fmcc_atende_suspend_due_revision_uq").on(t.tenantId,t.productId,t.licenseId,t.invoiceId,t.version),
  foreignKey({name:"fmcc_atende_suspend_due_binding_fk",columns:[t.tenantId,t.productId,t.licenseId],
    foreignColumns:[atendeNativeLicenseBindings.tenantId,atendeNativeLicenseBindings.productId,atendeNativeLicenseBindings.id]}),
  foreignKey({name:"fmcc_atende_suspend_due_invoice_fk",columns:[t.tenantId,t.invoiceId],
    foreignColumns:[billingInvoices.tenantId,billingInvoices.id]}),
  check("fmcc_atende_suspend_due_version_ck",sql`${t.version} > 0`),
]);

/** Explicit per-license next-cycle approval. Target price/catalogue comes from
 * the immutable native mapping, not from caller-supplied money. */
export const atendeNativeMigrationPolicies=pgTable("fmcc_atende_native_migration_policy",{
  id:uuid("id").defaultRandom().primaryKey(),tenantId:text("tenant_id").notNull(),productId:uuid("product_id").notNull(),
  licenseId:uuid("license_id").notNull(),policyId:text("policy_id").notNull(),version:integer("version").notNull(),
  enabled:boolean("enabled").notNull(),approvalReference:text("approval_reference").notNull(),actorId:text("actor_id").notNull(),
  createdAt:timestamp("created_at",{withTimezone:true}).defaultNow().notNull(),
  sourceMappingId:uuid("source_mapping_id").notNull(),targetMappingId:uuid("target_mapping_id").notNull(),
  targetOfferSha256:text("target_offer_sha256").notNull(),
},t=>[
  uniqueIndex("fmcc_atende_migrate_policy_revision_uq").on(t.tenantId,t.productId,t.licenseId,t.version),
  foreignKey({name:"fmcc_atende_migrate_policy_binding_fk",columns:[t.tenantId,t.productId,t.licenseId],
    foreignColumns:[atendeNativeLicenseBindings.tenantId,atendeNativeLicenseBindings.productId,atendeNativeLicenseBindings.id]}),
  foreignKey({name:"fmcc_atende_migrate_policy_source_fk",columns:[t.tenantId,t.productId,t.sourceMappingId],
    foreignColumns:[atendeNativeLicenseMappings.tenantId,atendeNativeLicenseMappings.productId,atendeNativeLicenseMappings.id]}),
  foreignKey({name:"fmcc_atende_migrate_policy_target_fk",columns:[t.tenantId,t.productId,t.targetMappingId],
    foreignColumns:[atendeNativeLicenseMappings.tenantId,atendeNativeLicenseMappings.productId,atendeNativeLicenseMappings.id]}),
  check("fmcc_atende_migrate_policy_version_ck",sql`${t.version}>0`),
  check("fmcc_atende_migrate_policy_target_ck",sql`${t.sourceMappingId}<>${t.targetMappingId} AND ${t.targetOfferSha256} ~ '^[a-f0-9]{64}$'`),
]);

/** Explicit policy per action; cancellation authority is never inherited. */
export const atendeNativeRestorationPolicies=pgTable("fmcc_atende_native_restoration_policy",{
 id:uuid("id").defaultRandom().primaryKey(),tenantId:text("tenant_id").notNull(),productId:uuid("product_id").notNull(),licenseId:uuid("license_id").notNull(),
 action:text("action").notNull(),policyId:text("policy_id").notNull(),version:integer("version").notNull(),enabled:boolean("enabled").notNull(),
 approvalReference:text("approval_reference").notNull(),actorId:text("actor_id").notNull(),createdAt:timestamp("created_at",{withTimezone:true}).defaultNow().notNull(),
},t=>[
 uniqueIndex("fmcc_atende_restore_policy_revision_uq").on(t.tenantId,t.productId,t.licenseId,t.action,t.version),
 foreignKey({name:"fmcc_atende_restore_policy_binding_fk",columns:[t.tenantId,t.productId,t.licenseId],
 foreignColumns:[atendeNativeLicenseBindings.tenantId,atendeNativeLicenseBindings.productId,atendeNativeLicenseBindings.id]}),
 check("fmcc_atende_restore_policy_action_ck",sql`${t.action} IN ('REACTIVATE','REFUND_REVOKE')`),
 check("fmcc_atende_restore_policy_version_ck",sql`${t.version}>0`),
]);

export const atendeNativeLifecycleJobs=pgTable("fmcc_atende_native_lifecycle_job",{
 id:uuid("id").primaryKey(),tenantId:text("tenant_id").notNull(),productId:uuid("product_id").notNull(),licenseId:uuid("license_id").notNull(),
 actorId:text("actor_id").notNull(),input:jsonb("input").notNull(),inputSha256:text("input_sha256").notNull(),
 runAt:timestamp("run_at",{withTimezone:true}).notNull(),expiresAt:timestamp("expires_at",{withTimezone:true}).notNull(),
 nextAt:timestamp("next_at",{withTimezone:true}).notNull(),state:text("state").notNull().default("pending"),attempts:integer("attempts").notNull().default(0),
 claimToken:uuid("claim_token"),leaseUntil:timestamp("lease_until",{withTimezone:true}),commandId:uuid("command_id"),lastError:text("last_error"),
 createdAt:timestamp("created_at",{withTimezone:true}).defaultNow().notNull(),
},t=>[
 foreignKey({name:"fmcc_atende_job_binding_fk",columns:[t.tenantId,t.productId,t.licenseId],
 foreignColumns:[atendeNativeLicenseBindings.tenantId,atendeNativeLicenseBindings.productId,atendeNativeLicenseBindings.id]}),
 uniqueIndex("fmcc_atende_job_active_license_uq").on(t.tenantId,t.productId,t.licenseId).where(sql`${t.state} IN ('pending','processing')`),
 index("fmcc_atende_job_due_idx").on(t.tenantId,t.state,t.nextAt),
 check("fmcc_atende_job_state_ck",sql`${t.state} IN ('pending','processing','admitted','needs_attention','cancelled') AND ${t.attempts} BETWEEN 0 AND 12`),
 check("fmcc_atende_job_window_ck",sql`${t.runAt}<${t.expiresAt} AND ${t.nextAt}>=${t.runAt} AND ${t.inputSha256} ~ '^[a-f0-9]{64}$'`),
 check("fmcc_atende_job_claim_ck",sql`(${t.state}='processing')=(${t.claimToken} IS NOT NULL AND ${t.leaseUntil} IS NOT NULL) AND (${t.state}='admitted')=(${t.commandId} IS NOT NULL)`),
]);
