ALTER TABLE "fmcc_atende_native_license_outbox" ADD COLUMN fence_attempts integer DEFAULT 0 NOT NULL, ADD COLUMN next_fence_at timestamp with time zone, ADD COLUMN fence jsonb;
--> statement-breakpoint
ALTER TABLE "fmcc_atende_native_license_outbox" DROP CONSTRAINT fmcc_atende_native_outbox_retired_ck, ADD CONSTRAINT fmcc_atende_native_outbox_retired_ck CHECK (state<>'superseded' OR (operation_kind='SUSPEND' AND (attempts=0 OR fence IS NOT NULL) AND receipt IS NULL AND claim_token IS NULL AND lease_until IS NULL)), DROP CONSTRAINT fmcc_atende_native_outbox_revision_ck, ADD CONSTRAINT fmcc_atende_native_outbox_revision_ck CHECK (revision>0 AND attempts=apply_attempts+readback_attempts+fence_attempts AND apply_attempts>=0 AND apply_attempts<=3 AND readback_attempts>=0 AND readback_attempts<=12 AND fence_attempts>=0 AND fence_attempts<=12), ADD CONSTRAINT fmcc_atende_native_outbox_fence_ck CHECK (fence IS NULL OR (state='superseded' AND operation_kind='SUSPEND' AND apply_attempts>0 AND fence_attempts>0 AND receipt IS NULL));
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
    IF (to_jsonb(NEW) - ARRAY['state','claim_token','lease_until','attempts','apply_attempts','readback_attempts','next_apply_at','next_receipt_at','fence_attempts','next_fence_at','fence','last_not_found_at','last_not_found_current','last_not_found_proof_revision','receipt','current_projection','review_required','last_error','delivered_at'])
      IS DISTINCT FROM
      (to_jsonb(OLD) - ARRAY['state','claim_token','lease_until','attempts','apply_attempts','readback_attempts','next_apply_at','next_receipt_at','fence_attempts','next_fence_at','fence','last_not_found_at','last_not_found_current','last_not_found_proof_revision','receipt','current_projection','review_required','last_error','delivered_at'])
    THEN RAISE EXCEPTION 'atende_license_command_immutable'; END IF;
    IF NEW.attempts < OLD.attempts OR NEW.apply_attempts < OLD.apply_attempts OR NEW.readback_attempts < OLD.readback_attempts OR NEW.fence_attempts < OLD.fence_attempts
    THEN RAISE EXCEPTION 'atende_license_attempt_budget_immutable'; END IF;
    IF OLD.receipt IS NOT NULL AND NEW.receipt IS DISTINCT FROM OLD.receipt
    THEN RAISE EXCEPTION 'atende_license_receipt_immutable'; END IF;
    IF OLD.fence IS NOT NULL AND NEW.fence IS DISTINCT FROM OLD.fence THEN RAISE EXCEPTION 'atende_license_fence_immutable'; END IF;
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
--> statement-breakpoint
CREATE OR REPLACE FUNCTION fmcc_atende_suspend_retirement_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_TABLE_NAME='fmcc_atende_native_license_outbox' THEN
  IF OLD.state='superseded' AND NEW IS DISTINCT FROM OLD THEN RAISE EXCEPTION 'atende_retirement_immutable'; END IF;
  IF NEW.state='superseded' AND OLD.state<>'superseded' AND NOT (
   OLD.operation_kind='SUSPEND' AND OLD.receipt IS NULL AND (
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
   OLD.operation_kind<>'SUSPEND' OR EXISTS (SELECT 1 FROM "fmcc_atende_native_license_outbox" o WHERE o.tenant_id=OLD.tenant_id
     AND o.product_id=OLD.product_id AND o.decision_id=OLD.id AND (o.state<>'superseded' OR (o.attempts<>0 AND o.fence IS NULL) OR o.receipt IS NOT NULL))
  ) THEN RAISE EXCEPTION 'atende_retirement_attempted'; END IF;
 END IF;
 RETURN NEW;
END;
$$;
