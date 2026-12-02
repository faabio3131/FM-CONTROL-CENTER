ALTER TABLE "fmcc_atende_native_license_decision" DROP CONSTRAINT "fmcc_atende_native_decision_state_ck", ADD CONSTRAINT "fmcc_atende_native_decision_state_ck" CHECK (proof_state IN ('prepared','checking','verified','needs_attention','superseded')), ADD CONSTRAINT "fmcc_atende_native_decision_retired_ck" CHECK (proof_state<>'superseded' OR (operation_kind='SUSPEND' AND proof_claim IS NULL));
--> statement-breakpoint
ALTER TABLE "fmcc_atende_native_license_outbox" DROP CONSTRAINT "fmcc_atende_native_outbox_state_ck", ADD CONSTRAINT "fmcc_atende_native_outbox_state_ck" CHECK (state IN ('pending','processing','unknown','delivered','blocked','superseded')), ADD CONSTRAINT "fmcc_atende_native_outbox_retired_ck" CHECK (state<>'superseded' OR (operation_kind='SUSPEND' AND attempts=0 AND receipt IS NULL AND claim_token IS NULL AND lease_until IS NULL));
--> statement-breakpoint
DROP INDEX fmcc_atende_native_decision_invoice_uq;
--> statement-breakpoint
CREATE UNIQUE INDEX fmcc_atende_native_decision_invoice_uq ON "fmcc_atende_native_license_decision" (tenant_id,invoice_id,operation_kind) WHERE proof_state<>'superseded';
--> statement-breakpoint
DROP INDEX fmcc_atende_native_outbox_invoice_uq;
--> statement-breakpoint
CREATE UNIQUE INDEX fmcc_atende_native_outbox_invoice_uq ON "fmcc_atende_native_license_outbox" (tenant_id,invoice_id,operation_kind) WHERE state<>'superseded';
--> statement-breakpoint
DROP INDEX fmcc_atende_native_outbox_revision_uq;
--> statement-breakpoint
CREATE UNIQUE INDEX fmcc_atende_native_outbox_revision_uq ON "fmcc_atende_native_license_outbox" (tenant_id,license_id,revision) WHERE state<>'superseded';
--> statement-breakpoint
CREATE FUNCTION fmcc_atende_suspend_retirement_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_TABLE_NAME='fmcc_atende_native_license_outbox' THEN
  IF OLD.state='superseded' AND NEW IS DISTINCT FROM OLD THEN RAISE EXCEPTION 'atende_retirement_immutable'; END IF;
  IF NEW.state='superseded' AND OLD.state<>'superseded' AND NOT (
   OLD.operation_kind='SUSPEND' AND OLD.state IN ('pending','blocked') AND OLD.attempts=0 AND OLD.receipt IS NULL
   AND OLD.claim_token IS NULL AND OLD.lease_until IS NULL
  ) THEN RAISE EXCEPTION 'atende_retirement_attempted'; END IF;
 ELSE
  IF OLD.proof_state='superseded' AND NEW IS DISTINCT FROM OLD THEN RAISE EXCEPTION 'atende_retirement_immutable'; END IF;
  IF NEW.proof_state='superseded' AND OLD.proof_state<>'superseded' AND (
   OLD.operation_kind<>'SUSPEND' OR EXISTS (SELECT 1 FROM "fmcc_atende_native_license_outbox" o WHERE o.tenant_id=OLD.tenant_id
     AND o.product_id=OLD.product_id AND o.decision_id=OLD.id AND (o.state<>'superseded' OR o.attempts<>0 OR o.receipt IS NOT NULL))
  ) THEN RAISE EXCEPTION 'atende_retirement_attempted'; END IF;
 END IF;
 RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER fmcc_atende_suspend_retirement_outbox BEFORE UPDATE ON "fmcc_atende_native_license_outbox" FOR EACH ROW EXECUTE FUNCTION fmcc_atende_suspend_retirement_guard();
--> statement-breakpoint
CREATE TRIGGER fmcc_atende_suspend_retirement_decision BEFORE UPDATE ON "fmcc_atende_native_license_decision" FOR EACH ROW EXECUTE FUNCTION fmcc_atende_suspend_retirement_guard();
