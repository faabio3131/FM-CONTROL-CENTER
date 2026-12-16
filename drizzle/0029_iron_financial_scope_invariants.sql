-- Additive financial invariants; replace legacy uniqueness without deleting rows.
-- Any inconsistent legacy record aborts migration; do not silently rewrite payment history.
ALTER TABLE "fmcc_billing_subscription" ADD CONSTRAINT "fmcc_billing_sub_superseded_scope_fk" FOREIGN KEY ("tenant_id", "supersedes_subscription_id", "product_id", "customer_id") REFERENCES "fmcc_billing_subscription" ("tenant_id", "id", "product_id", "customer_id");
--> statement-breakpoint
ALTER TABLE "fmcc_billing_subscription" ADD CONSTRAINT "fmcc_billing_sub_no_self_ck" CHECK ("fmcc_billing_subscription"."supersedes_subscription_id" is null or "fmcc_billing_subscription"."supersedes_subscription_id" <> "fmcc_billing_subscription"."id");
--> statement-breakpoint
ALTER TABLE "fmcc_billing_subscription" ADD CONSTRAINT "fmcc_billing_sub_cancel_status_ck" CHECK ("fmcc_billing_subscription"."provider_cancel_status" is null or "fmcc_billing_subscription"."provider_cancel_status" in ('pending','done','failed','review'));
--> statement-breakpoint
ALTER TABLE "fmcc_billing_subscription" ADD CONSTRAINT "fmcc_billing_sub_cancel_attempts_ck" CHECK ("fmcc_billing_subscription"."provider_cancel_attempts" >= 0);
--> statement-breakpoint
ALTER TABLE "fmcc_billing_subscription" ADD CONSTRAINT "fmcc_billing_sub_status_ck" CHECK ("fmcc_billing_subscription"."status" in ('pending','active','past_due','suspended','cancelled'));
--> statement-breakpoint
DROP INDEX "fmcc_billing_sub_one_upgrade_uq";
--> statement-breakpoint
CREATE UNIQUE INDEX "fmcc_billing_sub_one_upgrade_uq" ON "fmcc_billing_subscription" ("tenant_id", "product_id", "supersedes_subscription_id") WHERE "fmcc_billing_subscription"."supersedes_subscription_id" is not null and ("fmcc_billing_subscription"."status" <> 'cancelled' or "fmcc_billing_subscription"."paid_through" is not null);
--> statement-breakpoint
CREATE UNIQUE INDEX "fmcc_billing_invoice_scope_subscription_uq" ON "fmcc_billing_invoice" ("tenant_id", "id", "product_id", "subscription_id");
--> statement-breakpoint
ALTER TABLE "fmcc_billing_iron_entitlement_outbox" ADD CONSTRAINT "fmcc_iron_outbox_invoice_scope_fk" FOREIGN KEY ("tenant_id", "invoice_id", "product_id", "subscription_id") REFERENCES "fmcc_billing_invoice" ("tenant_id", "id", "product_id", "subscription_id");
--> statement-breakpoint
ALTER TABLE "fmcc_billing_iron_entitlement_outbox" ADD CONSTRAINT "fmcc_iron_outbox_lease_ck" CHECK (("fmcc_billing_iron_entitlement_outbox"."status" = 'processing' and "fmcc_billing_iron_entitlement_outbox"."lease_until" is not null and "fmcc_billing_iron_entitlement_outbox"."claim_token" is not null) or ("fmcc_billing_iron_entitlement_outbox"."status" <> 'processing' and "fmcc_billing_iron_entitlement_outbox"."lease_until" is null and "fmcc_billing_iron_entitlement_outbox"."claim_token" is null));
--> statement-breakpoint
ALTER TABLE "fmcc_billing_gateway_event" ADD CONSTRAINT "fmcc_billing_gateway_event_status_ck" CHECK ("fmcc_billing_gateway_event"."status" in ('received','processing','retry','processed','blocked'));
--> statement-breakpoint
ALTER TABLE "fmcc_billing_gateway_event" ADD CONSTRAINT "fmcc_billing_gateway_event_attempts_ck" CHECK ("fmcc_billing_gateway_event"."attempts" >= 0 and "fmcc_billing_gateway_event"."attempts" <= 12);
--> statement-breakpoint
ALTER TABLE "fmcc_billing_gateway_event" ADD CONSTRAINT "fmcc_billing_gateway_event_lease_ck" CHECK (("fmcc_billing_gateway_event"."status" = 'processing' and "fmcc_billing_gateway_event"."lease_until" is not null and "fmcc_billing_gateway_event"."claim_token" is not null) or ("fmcc_billing_gateway_event"."status" <> 'processing' and "fmcc_billing_gateway_event"."lease_until" is null and "fmcc_billing_gateway_event"."claim_token" is null));
--> statement-breakpoint
-- Historical sandbox requests refer to IRON-side external subscription IDs, not FMCC ledger IDs.
-- Preserve completed and reconciliation-required records. Only confirmed expiry releases the cycle.
CREATE UNIQUE INDEX fmcc_iron_plan_change_cycle_nonexpired_uq
  ON fmcc_iron_plan_change_request (tenant_id,product_id,gym_id,source_subscription_id,renewal_at)
  WHERE status <> 'expired';
--> statement-breakpoint
DO $$
DECLARE old_constraint text;
BEGIN
  SELECT conname INTO STRICT old_constraint FROM pg_constraint
    WHERE conrelid='fmcc_iron_plan_change_request'::regclass AND contype='u'
      AND pg_get_constraintdef(oid)='UNIQUE (tenant_id, product_id, gym_id, source_subscription_id, renewal_at)';
  EXECUTE format('ALTER TABLE fmcc_iron_plan_change_request DROP CONSTRAINT %I',old_constraint);
END $$;
--> statement-breakpoint
ALTER TABLE fmcc_iron_plan_change_request
  ADD CONSTRAINT fmcc_iron_plan_change_status_ck CHECK (status IN ('awaiting_authorization','awaiting_difference','awaiting_late_settlement','renewal_scheduled','awaiting_renewal','completed','expired','reconciliation_required')),
  ADD CONSTRAINT fmcc_iron_plan_change_retry_ck CHECK (retry_count >= 0),
  ADD CONSTRAINT fmcc_iron_plan_change_external_ids_ck CHECK (source_subscription_id <> target_subscription_id),
  ADD CONSTRAINT fmcc_iron_plan_change_lease_ck CHECK ((lease_token IS NULL) = (lease_until IS NULL)),
  ADD CONSTRAINT fmcc_iron_plan_change_terms_hash_ck CHECK (terms_hash ~ '^[0-9a-f]{64}$');
--> statement-breakpoint
ALTER TABLE fmcc_iron_ai_credit_outbox ADD CONSTRAINT fmcc_iron_ai_outbox_lease_ck CHECK (
    (status='processing' AND lease_until IS NOT NULL AND claim_token IS NOT NULL) OR
    (status<>'processing' AND lease_until IS NULL AND claim_token IS NULL));
--> statement-breakpoint
ALTER TABLE fmcc_iron_cakto_readback_inbox ADD CONSTRAINT fmcc_iron_cakto_readback_lease_ck CHECK (
    (status='processing' AND lease_until IS NOT NULL AND claim_token IS NOT NULL) OR
    (status<>'processing' AND lease_until IS NULL AND claim_token IS NULL));
