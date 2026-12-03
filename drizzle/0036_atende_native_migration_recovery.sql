ALTER TABLE "fmcc_atende_native_license_decision" DROP CONSTRAINT fmcc_atende_native_decision_retired_ck, ADD CONSTRAINT fmcc_atende_native_decision_retired_ck CHECK (proof_state<>'superseded' OR (operation_kind IN ('SUSPEND','MIGRATE_PLAN') AND proof_claim IS NULL));
--> statement-breakpoint
ALTER TABLE "fmcc_atende_native_license_outbox" DROP CONSTRAINT fmcc_atende_native_outbox_retired_ck, ADD CONSTRAINT fmcc_atende_native_outbox_retired_ck CHECK (state<>'superseded' OR (operation_kind IN ('SUSPEND','MIGRATE_PLAN') AND (attempts=0 OR fence IS NOT NULL) AND receipt IS NULL AND claim_token IS NULL AND lease_until IS NULL)),
 DROP CONSTRAINT fmcc_atende_native_outbox_fence_ck, ADD CONSTRAINT fmcc_atende_native_outbox_fence_ck CHECK (fence IS NULL OR (state='superseded' AND operation_kind IN ('SUSPEND','MIGRATE_PLAN') AND apply_attempts>0 AND fence_attempts>0 AND receipt IS NULL));
--> statement-breakpoint
CREATE UNIQUE INDEX fmcc_atende_paid_decision_invoice_uq ON "fmcc_atende_native_license_decision" (tenant_id,invoice_id) WHERE operation_kind IN ('GRANT','MIGRATE_PLAN') AND proof_state<>'superseded';
--> statement-breakpoint
CREATE UNIQUE INDEX fmcc_atende_paid_outbox_invoice_uq ON "fmcc_atende_native_license_outbox" (tenant_id,invoice_id) WHERE operation_kind IN ('GRANT','MIGRATE_PLAN') AND state<>'superseded';
--> statement-breakpoint
CREATE OR REPLACE FUNCTION fmcc_atende_suspend_retirement_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_TABLE_NAME='fmcc_atende_native_license_outbox' THEN
  IF OLD.state='superseded' AND NEW IS DISTINCT FROM OLD THEN RAISE EXCEPTION 'atende_retirement_immutable'; END IF;
  IF NEW.state='superseded' AND OLD.state<>'superseded' AND NOT (
   OLD.operation_kind IN ('SUSPEND','MIGRATE_PLAN') AND OLD.receipt IS NULL AND (
    (OLD.state IN ('pending','blocked') AND OLD.attempts=0 AND OLD.claim_token IS NULL AND OLD.lease_until IS NULL AND NEW.fence IS NULL)
    OR (OLD.state='processing' AND OLD.apply_attempts>0 AND OLD.fence_attempts>0 AND OLD.claim_token IS NOT NULL
      AND COALESCE(NEW.fence->>'schema_version'='atendevendeia.command.license.fence-record.v1'
        AND NEW.fence->>'command_id'=OLD.id::text AND NEW.fence->>'license_id'=OLD.license_id::text
        AND NEW.fence->>'body_sha256'=OLD.body_sha256 AND NEW.fence->>'revision'=OLD.revision::text
        AND NEW.fence->'scope'=OLD.body::jsonb->'scope'
        AND NEW.fence->>'expected_revision'=OLD.body::jsonb->>'expected_revision'
        AND NEW.fence->>'expected_projection_sha256'=OLD.body::jsonb->>'expected_projection_sha256',false))
   )
  ) THEN RAISE EXCEPTION 'atende_retirement_attempted'; END IF;
 ELSE
  IF OLD.proof_state='superseded' AND NEW IS DISTINCT FROM OLD THEN RAISE EXCEPTION 'atende_retirement_immutable'; END IF;
  IF NEW.proof_state='superseded' AND OLD.proof_state<>'superseded' AND (
   OLD.operation_kind NOT IN ('SUSPEND','MIGRATE_PLAN') OR EXISTS (SELECT 1 FROM "fmcc_atende_native_license_outbox" o WHERE o.tenant_id=OLD.tenant_id
     AND o.product_id=OLD.product_id AND o.decision_id=OLD.id AND (o.state<>'superseded' OR (o.attempts<>0 AND o.fence IS NULL) OR o.receipt IS NOT NULL))
  ) THEN RAISE EXCEPTION 'atende_retirement_attempted'; END IF;
 END IF;
 RETURN NEW;
END;
$$;
