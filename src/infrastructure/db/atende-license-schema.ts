import { sql } from "drizzle-orm";
import { bigint, bigserial, check, foreignKey, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { billingCustomerBindings, billingCustomers, billingGatewayAccounts, billingInvoices, billingProductPlans, billingProviderPayments, billingSubscriptions } from "./billing-schema";
import { productDefinitions, sourceDefinitions } from "./platform-schema";

/** Independent C04 authorization. A C08 source is an identity reference only;
 * its read credential and config do not authorize a license command. */
export const atendeLicenseWriteBindings = pgTable("fmcc_atende_license_write_binding", {
  id: uuid("id").primaryKey().defaultRandom(), bindingId: uuid("binding_id").notNull(), tenantId: text("tenant_id").notNull(),
  productId: uuid("product_id").notNull(), sourceId: uuid("source_id").notNull().references(() => sourceDefinitions.id),
  customerId: uuid("customer_id").notNull(), customerBindingId: uuid("customer_binding_id").notNull().references(() => billingCustomerBindings.id),
  subscriptionId: uuid("subscription_id").notNull(), localTenantId: text("local_tenant_id").notNull(),
  generation: integer("generation").notNull(), origin: text("origin").notNull(), keyId: text("key_id").notNull(),
  secretRef: text("secret_ref").notNull(), configurationVersion: text("configuration_version").notNull(),
  status: text("status").notNull().default("active"), sourceRef: text("source_ref").notNull(), actorId: text("actor_id").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  revokedAt: timestamp("revoked_at", { withTimezone: true }), revocationRef: text("revocation_ref"),
}, t => [
  uniqueIndex("fmcc_atende_write_binding_tenant_id_uq").on(t.tenantId, t.id),
  uniqueIndex("fmcc_atende_write_binding_version_uq").on(t.tenantId, t.bindingId, t.generation),
  uniqueIndex("fmcc_atende_write_binding_generation_uq").on(t.tenantId, t.productId, t.subscriptionId, t.generation),
  uniqueIndex("fmcc_atende_write_binding_active_uq").on(t.tenantId, t.productId, t.subscriptionId).where(sql`${t.status}='active'`),
  foreignKey({ columns: [t.tenantId, t.productId], foreignColumns: [productDefinitions.tenantId, productDefinitions.id] }),
  foreignKey({ columns: [t.tenantId, t.customerId], foreignColumns: [billingCustomers.tenantId, billingCustomers.id] }),
  foreignKey({ columns: [t.tenantId, t.subscriptionId, t.productId, t.customerId], foreignColumns: [billingSubscriptions.tenantId, billingSubscriptions.id, billingSubscriptions.productId, billingSubscriptions.customerId] }),
  check("fmcc_atende_write_binding_generation_ck", sql`${t.generation}>0`),
  check("fmcc_atende_write_binding_status_ck", sql`${t.status} in ('active','revoked')`),
]);

/** Price, offer and complete published T12 catalog are immutable snapshots. */
export const atendeLicensePlanMappings = pgTable("fmcc_atende_license_plan_mapping", {
  id: uuid("id").primaryKey().defaultRandom(), tenantId: text("tenant_id").notNull(),
  productId: uuid("product_id").notNull(), sourceId: uuid("source_id").notNull().references(() => sourceDefinitions.id),
  commercialPlanId: uuid("commercial_plan_id").notNull().references(() => billingProductPlans.id),
  commercialPlanCode: text("commercial_plan_code").notNull(), mappingRevision: integer("mapping_revision").notNull(),
  offerRevision: integer("offer_revision").notNull(), billingInterval: text("billing_interval").notNull(),
  amountMinor: bigint("amount_minor", { mode: "number" }).notNull(), currency: text("currency").notNull(),
  planCode: text("plan_code").notNull(), catalogVersion: text("catalog_version").notNull(),
  catalogSha256: text("catalog_sha256").notNull(), canonicalCatalog: text("canonical_catalog").notNull(),
  sourceRef: text("source_ref").notNull(), actorId: text("actor_id").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, t => [
  uniqueIndex("fmcc_atende_mapping_tenant_id_uq").on(t.tenantId, t.id),
  uniqueIndex("fmcc_atende_mapping_revision_uq").on(t.tenantId, t.productId, t.sourceId, t.commercialPlanCode, t.mappingRevision),
  foreignKey({ columns: [t.tenantId, t.productId], foreignColumns: [productDefinitions.tenantId, productDefinitions.id] }),
  check("fmcc_atende_mapping_revisions_ck", sql`${t.mappingRevision}>0 and ${t.offerRevision}>0`),
  check("fmcc_atende_mapping_price_ck", sql`${t.amountMinor}>0 and ${t.currency}='BRL' and ${t.billingInterval} in ('monthly','yearly')`),
  check("fmcc_atende_mapping_t12_ck", sql`${t.planCode} in ('BASIC','STANDARD','PRO','PREMIUM') and ${t.catalogSha256} ~ '^[a-f0-9]{64}$'`),
]);

/** Explicit first paid period. No period is inferred from payment or creation
 * timestamps. The payer is derived from the canonical billing customer. */
export const atendeLicenseContracts = pgTable("fmcc_atende_license_contract", {
  id: uuid("id").primaryKey().defaultRandom(), tenantId: text("tenant_id").notNull(), productId: uuid("product_id").notNull(),
  sourceId: uuid("source_id").notNull().references(() => sourceDefinitions.id), subscriptionId: uuid("subscription_id").notNull(),
  customerId: uuid("customer_id").notNull(), customerBindingId: uuid("customer_binding_id").notNull().references(() => billingCustomerBindings.id),
  invoiceId: uuid("invoice_id").notNull(), gatewayAccountId: uuid("gateway_account_id").notNull(),
  providerPaymentId: uuid("provider_payment_id").notNull().references(() => billingProviderPayments.id),
  writeBindingId: uuid("write_binding_id").notNull(), bindingGeneration: integer("binding_generation").notNull(),
  mappingId: uuid("mapping_id").notNull(), externalPaymentRef: text("external_payment_ref").notNull(),
  providerCustomerRef: text("provider_customer_ref").notNull(), amountMinor: bigint("amount_minor", { mode: "number" }).notNull(),
  currency: text("currency").notNull(), periodStart: timestamp("period_start", { withTimezone: true }).notNull(),
  periodEnd: timestamp("period_end", { withTimezone: true }).notNull(), sourceRef: text("source_ref").notNull(), actorId: text("actor_id").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, t => [
  uniqueIndex("fmcc_atende_contract_tenant_id_uq").on(t.tenantId, t.id),
  uniqueIndex("fmcc_atende_contract_invoice_uq").on(t.tenantId, t.invoiceId),
  foreignKey({ columns: [t.tenantId, t.invoiceId], foreignColumns: [billingInvoices.tenantId, billingInvoices.id] }),
  foreignKey({ columns: [t.tenantId, t.subscriptionId, t.productId, t.customerId], foreignColumns: [billingSubscriptions.tenantId, billingSubscriptions.id, billingSubscriptions.productId, billingSubscriptions.customerId] }),
  foreignKey({ columns: [t.tenantId, t.gatewayAccountId], foreignColumns: [billingGatewayAccounts.tenantId, billingGatewayAccounts.id] }),
  foreignKey({ columns: [t.tenantId, t.writeBindingId, t.bindingGeneration], foreignColumns: [atendeLicenseWriteBindings.tenantId, atendeLicenseWriteBindings.bindingId, atendeLicenseWriteBindings.generation] }),
  foreignKey({ columns: [t.tenantId, t.mappingId], foreignColumns: [atendeLicensePlanMappings.tenantId, atendeLicensePlanMappings.id] }),
  check("fmcc_atende_contract_period_ck", sql`${t.periodStart}<${t.periodEnd}`),
  check("fmcc_atende_contract_amount_ck", sql`${t.amountMinor}>0 and ${t.currency}='BRL' and ${t.bindingGeneration}>0`),
]);

/** Starting an observation invalidates all earlier positive evidence by its
 * monotonic sequence before network I/O. A finalized row cannot be rewritten. */
export const atendeLicensePaymentEvidence = pgTable("fmcc_atende_license_payment_evidence", {
  id: uuid("id").primaryKey().defaultRandom(), sequence: bigserial("sequence", { mode: "number" }).notNull(),
  tenantId: text("tenant_id").notNull(), productId: uuid("product_id").notNull(), contractId: uuid("contract_id").notNull(),
  invoiceId: uuid("invoice_id").notNull(), observationId: uuid("observation_id").notNull(),
  scopeFingerprint: text("scope_fingerprint").notNull(), state: text("state").notNull().default("observing"),
  outcome: text("outcome").notNull().default("needs_attention"), actorId: text("actor_id").notNull(),
  startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
  observedAt: timestamp("observed_at", { withTimezone: true }), expiresAt: timestamp("expires_at", { withTimezone: true }),
}, t => [
  uniqueIndex("fmcc_atende_evidence_tenant_id_uq").on(t.tenantId, t.id),
  uniqueIndex("fmcc_atende_evidence_observation_uq").on(t.tenantId, t.observationId),
  index("fmcc_atende_evidence_latest_idx").on(t.tenantId, t.contractId, t.sequence),
  foreignKey({ columns: [t.tenantId, t.contractId], foreignColumns: [atendeLicenseContracts.tenantId, atendeLicenseContracts.id] }),
  foreignKey({ columns: [t.tenantId, t.invoiceId], foreignColumns: [billingInvoices.tenantId, billingInvoices.id] }),
  check("fmcc_atende_evidence_state_ck", sql`${t.state} in ('observing','recorded')`),
  check("fmcc_atende_evidence_outcome_ck", sql`${t.outcome} in ('settled_verified','unpaid_verified','reversed_verified','needs_attention')`),
  check("fmcc_atende_evidence_hash_ck", sql`${t.scopeFingerprint} ~ '^[a-f0-9]{64}$'`),
  check("fmcc_atende_evidence_window_ck", sql`(${t.state}='observing' and ${t.outcome}='needs_attention' and ${t.observedAt} is null and ${t.expiresAt} is null) or (${t.state}='recorded' and ${t.observedAt} is not null and ${t.expiresAt} is not null and ${t.expiresAt}>${t.observedAt} and ${t.expiresAt}<=${t.observedAt}+interval '15 minutes')`),
]);

/** One immutable first command per subscription and invoice. Uncertain sends
 * are recovered by authenticated receipt lookup, never by automatic POST. */
export const atendeLicenseOutbox = pgTable("fmcc_atende_license_outbox", {
  id: uuid("id").primaryKey().defaultRandom(), tenantId: text("tenant_id").notNull(), productId: uuid("product_id").notNull(),
  sourceId: uuid("source_id").notNull(), subscriptionId: uuid("subscription_id").notNull(), invoiceId: uuid("invoice_id").notNull(),
  contractId: uuid("contract_id").notNull(), writeBindingId: uuid("write_binding_id").notNull(), bindingGeneration: integer("binding_generation").notNull(),
  evidenceId: uuid("evidence_id").notNull(), commandId: uuid("command_id").notNull(), licenseId: uuid("license_id").notNull(),
  rawBody: text("raw_body").notNull(), bodySha256: text("body_sha256").notNull(), state: text("state").notNull().default("pending"),
  attempts: integer("attempts").notNull().default(0), claimToken: uuid("claim_token"),
  leaseUntil: timestamp("lease_until", { withTimezone: true }), lastError: text("last_error"),
  receipt: jsonb("receipt").$type<Record<string, unknown>>(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  appliedAt: timestamp("applied_at", { withTimezone: true }),
}, t => [
  uniqueIndex("fmcc_atende_outbox_command_uq").on(t.commandId), uniqueIndex("fmcc_atende_outbox_license_uq").on(t.licenseId),
  uniqueIndex("fmcc_atende_outbox_first_subscription_uq").on(t.tenantId, t.productId, t.subscriptionId),
  uniqueIndex("fmcc_atende_outbox_invoice_uq").on(t.tenantId, t.invoiceId),
  index("fmcc_atende_outbox_queue_idx").on(t.tenantId, t.state, t.createdAt),
  foreignKey({ columns: [t.tenantId, t.contractId], foreignColumns: [atendeLicenseContracts.tenantId, atendeLicenseContracts.id] }),
  foreignKey({ columns: [t.tenantId, t.writeBindingId, t.bindingGeneration], foreignColumns: [atendeLicenseWriteBindings.tenantId, atendeLicenseWriteBindings.bindingId, atendeLicenseWriteBindings.generation] }),
  foreignKey({ columns: [t.tenantId, t.evidenceId], foreignColumns: [atendeLicensePaymentEvidence.tenantId, atendeLicensePaymentEvidence.id] }),
  foreignKey({ columns: [t.tenantId, t.invoiceId], foreignColumns: [billingInvoices.tenantId, billingInvoices.id] }),
  check("fmcc_atende_outbox_state_ck", sql`${t.state} in ('pending','leased','uncertain','applied','needs_attention')`),
  check("fmcc_atende_outbox_hash_ck", sql`${t.bodySha256} ~ '^[a-f0-9]{64}$' and ${t.attempts}>=0 and ${t.bindingGeneration}>0`),
  check("fmcc_atende_outbox_lease_ck", sql`(${t.state}='leased' and ${t.claimToken} is not null and ${t.leaseUntil} is not null) or (${t.state}<>'leased' and ${t.claimToken} is null and ${t.leaseUntil} is null)`),
]);
