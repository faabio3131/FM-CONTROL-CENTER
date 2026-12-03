CREATE TABLE "fmcc_atende_native_restoration_policy" (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,tenant_id text NOT NULL,product_id uuid NOT NULL,license_id uuid NOT NULL,
 action text NOT NULL,policy_id text NOT NULL,version integer NOT NULL,enabled boolean NOT NULL,approval_reference text NOT NULL,
 actor_id text NOT NULL,created_at timestamp with time zone DEFAULT now() NOT NULL,
 CONSTRAINT fmcc_atende_restore_policy_binding_fk FOREIGN KEY(tenant_id,product_id,license_id) REFERENCES fmcc_atende_native_license_binding(tenant_id,product_id,id),
 CONSTRAINT fmcc_atende_restore_policy_action_ck CHECK(action IN ('REACTIVATE','REFUND_REVOKE')),
 CONSTRAINT fmcc_atende_restore_policy_version_ck CHECK(version>0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX fmcc_atende_restore_policy_revision_uq ON "fmcc_atende_native_restoration_policy"(tenant_id,product_id,license_id,action,version);
--> statement-breakpoint
CREATE TRIGGER fmcc_atende_restore_policy_immutable BEFORE UPDATE ON "fmcc_atende_native_restoration_policy" FOR EACH ROW EXECUTE FUNCTION fmcc_atende_immutable_source_row();
--> statement-breakpoint
ALTER TABLE "fmcc_atende_native_license_decision" DROP CONSTRAINT fmcc_atende_native_decision_kind_ck, ADD CONSTRAINT fmcc_atende_native_decision_kind_ck CHECK (("fmcc_atende_native_license_decision"."operation_kind" in ('GRANT','SUSPEND','MIGRATE_PLAN','REACTIVATE','REFUND_REVOKE') AND "fmcc_atende_native_license_decision"."invoice_id" IS NOT NULL) OR ("fmcc_atende_native_license_decision"."operation_kind"='CANCEL' AND "fmcc_atende_native_license_decision"."invoice_id" IS NULL));
--> statement-breakpoint
ALTER TABLE "fmcc_atende_native_license_decision" DROP CONSTRAINT fmcc_atende_native_decision_retired_ck, ADD CONSTRAINT fmcc_atende_native_decision_retired_ck CHECK ("fmcc_atende_native_license_decision"."proof_state"<>'superseded' OR ("fmcc_atende_native_license_decision"."operation_kind" IN ('SUSPEND','MIGRATE_PLAN','REACTIVATE','REFUND_REVOKE') AND "fmcc_atende_native_license_decision"."proof_claim" IS NULL));
--> statement-breakpoint
DROP INDEX "fmcc_atende_paid_decision_invoice_uq";
--> statement-breakpoint
CREATE UNIQUE INDEX "fmcc_atende_paid_decision_invoice_uq" ON "fmcc_atende_native_license_decision"(tenant_id,invoice_id) WHERE operation_kind IN ('GRANT','MIGRATE_PLAN','REACTIVATE') AND proof_state<>'superseded';
--> statement-breakpoint
ALTER TABLE "fmcc_atende_native_license_outbox" DROP CONSTRAINT fmcc_atende_native_outbox_kind_ck, ADD CONSTRAINT fmcc_atende_native_outbox_kind_ck CHECK (("fmcc_atende_native_license_outbox"."operation_kind" in ('GRANT','SUSPEND','MIGRATE_PLAN','REACTIVATE','REFUND_REVOKE') AND "fmcc_atende_native_license_outbox"."invoice_id" IS NOT NULL) OR ("fmcc_atende_native_license_outbox"."operation_kind"='CANCEL' AND "fmcc_atende_native_license_outbox"."invoice_id" IS NULL));
--> statement-breakpoint
ALTER TABLE "fmcc_atende_native_license_outbox" DROP CONSTRAINT fmcc_atende_native_outbox_retired_ck, ADD CONSTRAINT fmcc_atende_native_outbox_retired_ck CHECK ("fmcc_atende_native_license_outbox"."state"<>'superseded' OR ("fmcc_atende_native_license_outbox"."operation_kind" IN ('SUSPEND','MIGRATE_PLAN','REACTIVATE','REFUND_REVOKE') AND ("fmcc_atende_native_license_outbox"."attempts"=0 OR "fmcc_atende_native_license_outbox"."fence" IS NOT NULL) AND "fmcc_atende_native_license_outbox"."receipt" IS NULL AND "fmcc_atende_native_license_outbox"."claim_token" IS NULL AND "fmcc_atende_native_license_outbox"."lease_until" IS NULL));
--> statement-breakpoint
ALTER TABLE "fmcc_atende_native_license_outbox" DROP CONSTRAINT fmcc_atende_native_outbox_fence_ck, ADD CONSTRAINT fmcc_atende_native_outbox_fence_ck CHECK ("fmcc_atende_native_license_outbox"."fence" IS NULL OR ("fmcc_atende_native_license_outbox"."state"='superseded' AND "fmcc_atende_native_license_outbox"."operation_kind" IN ('SUSPEND','MIGRATE_PLAN','REACTIVATE','REFUND_REVOKE') AND "fmcc_atende_native_license_outbox"."apply_attempts">0 AND "fmcc_atende_native_license_outbox"."fence_attempts">0 AND "fmcc_atende_native_license_outbox"."receipt" IS NULL));
--> statement-breakpoint
DROP INDEX "fmcc_atende_paid_outbox_invoice_uq";
--> statement-breakpoint
CREATE UNIQUE INDEX "fmcc_atende_paid_outbox_invoice_uq" ON "fmcc_atende_native_license_outbox"(tenant_id,invoice_id) WHERE operation_kind IN ('GRANT','MIGRATE_PLAN','REACTIVATE') AND state<>'superseded';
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
    IF NEW.mapping_id IS DISTINCT FROM OLD.mapping_id AND NOT (
      OLD.lifecycle_status='ACTIVE' AND NEW.lifecycle_status='ACTIVE' AND NEW.review_required IS NULL
      AND NEW.last_revision=OLD.last_revision+1 AND EXISTS (
        SELECT 1 FROM fmcc_atende_native_license_outbox o JOIN fmcc_atende_native_license_decision d
          ON d.tenant_id=o.tenant_id AND d.product_id=o.product_id AND d.id=o.decision_id
        WHERE o.tenant_id=OLD.tenant_id AND o.product_id=OLD.product_id AND o.license_id=OLD.id
          AND o.revision=NEW.last_revision AND o.operation_kind='MIGRATE_PLAN' AND d.operation_kind='MIGRATE_PLAN'
          AND o.state='delivered' AND o.review_required IS NULL AND o.receipt IS NOT NULL
          AND o.receipt->>'projection_sha256'=NEW.projection_sha256
          AND o.body::jsonb#>>'{plan_binding,mapping_id}'=NEW.mapping_id::text
          AND d.terms#>>'{target,planBinding,mapping_id}'=NEW.mapping_id::text
          AND d.terms#>>'{snapshot,planBinding,mapping_id}'=OLD.mapping_id::text
      )
    ) THEN RAISE EXCEPTION 'atende_license_mapping_transition_denied'; END IF;
    IF NEW.lifecycle_status IS DISTINCT FROM OLD.lifecycle_status AND NOT (
      ((OLD.lifecycle_status='ACTIVE' AND NEW.lifecycle_status IN ('CANCELLED','PAST_DUE')) OR
       (OLD.lifecycle_status='PAST_DUE' AND NEW.lifecycle_status='ACTIVE' AND NEW.review_required IS NULL))
      AND NEW.last_revision=OLD.last_revision+1 AND EXISTS (
        SELECT 1 FROM fmcc_atende_native_license_outbox o
        WHERE o.tenant_id=OLD.tenant_id AND o.product_id=OLD.product_id AND o.license_id=OLD.id
          AND o.revision=NEW.last_revision AND ((NEW.lifecycle_status='CANCELLED' AND o.operation_kind IN ('CANCEL','REFUND_REVOKE')) OR (NEW.lifecycle_status='PAST_DUE' AND o.operation_kind='SUSPEND') OR (NEW.lifecycle_status='ACTIVE' AND o.operation_kind='REACTIVATE' AND o.review_required IS NULL))
          AND o.state='delivered' AND o.receipt IS NOT NULL
          AND o.receipt->>'projection_sha256'=NEW.projection_sha256
      )
    ) THEN RAISE EXCEPTION 'atende_license_lifecycle_transition_denied'; END IF;
    IF (to_jsonb(NEW) - ARRAY['last_revision','projection_sha256','period_start','period_end','review_required','lifecycle_status','mapping_id'])
      IS DISTINCT FROM
      (to_jsonb(OLD) - ARRAY['last_revision','projection_sha256','period_start','period_end','review_required','lifecycle_status','mapping_id'])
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
   OLD.operation_kind IN ('SUSPEND','MIGRATE_PLAN','REACTIVATE','REFUND_REVOKE') AND OLD.receipt IS NULL AND (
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
   OLD.operation_kind NOT IN ('SUSPEND','MIGRATE_PLAN','REACTIVATE','REFUND_REVOKE') OR EXISTS (SELECT 1 FROM "fmcc_atende_native_license_outbox" o WHERE o.tenant_id=OLD.tenant_id
     AND o.product_id=OLD.product_id AND o.decision_id=OLD.id AND (o.state<>'superseded' OR (o.attempts<>0 AND o.fence IS NULL) OR o.receipt IS NOT NULL))
  ) THEN RAISE EXCEPTION 'atende_retirement_attempted'; END IF;
 END IF;
 RETURN NEW;
END;
$$;
