ALTER TABLE "fmcc_atende_native_license_binding" DROP CONSTRAINT "fmcc_atende_native_binding_status_ck", ADD CONSTRAINT "fmcc_atende_native_binding_status_ck" CHECK (lifecycle_status IN ('ACTIVE','CANCELLED','PAST_DUE'));
--> statement-breakpoint
ALTER TABLE "fmcc_atende_native_license_decision" DROP CONSTRAINT "fmcc_atende_native_decision_kind_ck", ADD CONSTRAINT "fmcc_atende_native_decision_kind_ck" CHECK ((operation_kind IN ('GRANT','SUSPEND') AND invoice_id IS NOT NULL) OR (operation_kind='CANCEL' AND invoice_id IS NULL));
--> statement-breakpoint
DROP INDEX "fmcc_atende_native_decision_invoice_uq";
--> statement-breakpoint
CREATE UNIQUE INDEX "fmcc_atende_native_decision_invoice_uq" ON "fmcc_atende_native_license_decision" (tenant_id,invoice_id,operation_kind);
--> statement-breakpoint
ALTER TABLE "fmcc_atende_native_license_outbox" DROP CONSTRAINT "fmcc_atende_native_outbox_kind_ck", ADD CONSTRAINT "fmcc_atende_native_outbox_kind_ck" CHECK ((operation_kind IN ('GRANT','SUSPEND') AND invoice_id IS NOT NULL) OR (operation_kind='CANCEL' AND invoice_id IS NULL));
--> statement-breakpoint
DROP INDEX "fmcc_atende_native_outbox_invoice_uq";
--> statement-breakpoint
CREATE UNIQUE INDEX "fmcc_atende_native_outbox_invoice_uq" ON "fmcc_atende_native_license_outbox" (tenant_id,invoice_id,operation_kind);
--> statement-breakpoint
CREATE OR REPLACE FUNCTION fmcc_atende_native_license_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'fmcc_atende_native_license_mapping' THEN
    IF NEW IS DISTINCT FROM OLD THEN RAISE EXCEPTION 'atende_license_mapping_immutable'; END IF;
  ELSIF TG_TABLE_NAME = 'fmcc_atende_native_license_decision' THEN
    IF (to_jsonb(NEW) - ARRAY['canonical_snapshot_hash','proof_state','proof_outcome','verified_at','proof_claim','proof_claimed_at','proof_revision'])
      IS DISTINCT FROM
      (to_jsonb(OLD) - ARRAY['canonical_snapshot_hash','proof_state','proof_outcome','verified_at','proof_claim','proof_claimed_at','proof_revision'])
    THEN RAISE EXCEPTION 'atende_license_terms_immutable'; END IF;
    IF NEW.proof_revision < OLD.proof_revision OR NEW.proof_revision > OLD.proof_revision + 1
    THEN RAISE EXCEPTION 'atende_license_proof_revision_invalid'; END IF;
  ELSIF TG_TABLE_NAME = 'fmcc_atende_native_license_outbox' THEN
    IF (to_jsonb(NEW) - ARRAY['state','claim_token','lease_until','attempts','apply_attempts','readback_attempts','next_apply_at','next_receipt_at','last_not_found_at','last_not_found_current','last_not_found_proof_revision','receipt','current_projection','review_required','last_error','delivered_at'])
      IS DISTINCT FROM
      (to_jsonb(OLD) - ARRAY['state','claim_token','lease_until','attempts','apply_attempts','readback_attempts','next_apply_at','next_receipt_at','last_not_found_at','last_not_found_current','last_not_found_proof_revision','receipt','current_projection','review_required','last_error','delivered_at'])
    THEN RAISE EXCEPTION 'atende_license_command_immutable'; END IF;
    IF NEW.attempts < OLD.attempts OR NEW.apply_attempts < OLD.apply_attempts OR NEW.readback_attempts < OLD.readback_attempts
    THEN RAISE EXCEPTION 'atende_license_attempt_budget_immutable'; END IF;
    IF OLD.receipt IS NOT NULL AND NEW.receipt IS DISTINCT FROM OLD.receipt
    THEN RAISE EXCEPTION 'atende_license_receipt_immutable'; END IF;
  ELSIF TG_TABLE_NAME = 'fmcc_atende_native_license_binding' THEN
    IF NEW.lifecycle_status IS DISTINCT FROM OLD.lifecycle_status AND NOT (
      OLD.lifecycle_status='ACTIVE' AND NEW.lifecycle_status IN ('CANCELLED','PAST_DUE')
      AND NEW.last_revision=OLD.last_revision+1 AND EXISTS (
        SELECT 1 FROM fmcc_atende_native_license_outbox o
        WHERE o.tenant_id=OLD.tenant_id AND o.product_id=OLD.product_id AND o.license_id=OLD.id
          AND o.revision=NEW.last_revision AND ((NEW.lifecycle_status='CANCELLED' AND o.operation_kind='CANCEL') OR (NEW.lifecycle_status='PAST_DUE' AND o.operation_kind='SUSPEND'))
          AND o.state='delivered' AND o.receipt IS NOT NULL
          AND o.receipt->>'projection_sha256'=NEW.projection_sha256
      )
    ) THEN RAISE EXCEPTION 'atende_license_lifecycle_transition_denied'; END IF;
    IF (to_jsonb(NEW) - ARRAY['last_revision','projection_sha256','period_start','period_end','review_required','lifecycle_status'])
      IS DISTINCT FROM
      (to_jsonb(OLD) - ARRAY['last_revision','projection_sha256','period_start','period_end','review_required','lifecycle_status'])
      OR NEW.last_revision < OLD.last_revision OR NEW.last_revision > OLD.last_revision + 1
    THEN RAISE EXCEPTION 'atende_license_binding_immutable'; END IF;
  END IF;
  RETURN NEW;
END;
$$;
