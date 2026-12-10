CREATE TABLE "fmcc_atende_native_lifecycle_policy" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" text NOT NULL,
	"product_id" uuid NOT NULL,
	"license_id" uuid NOT NULL,
	"policy_id" text NOT NULL,
	"version" integer NOT NULL,
	"enabled" boolean NOT NULL,
	"approval_reference" text NOT NULL,
	"actor_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "fmcc_atende_native_policy_version_ck" CHECK ("fmcc_atende_native_lifecycle_policy"."version" > 0)
);
--> statement-breakpoint
ALTER TABLE "fmcc_atende_native_license_decision" ALTER COLUMN "invoice_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "fmcc_atende_native_license_outbox" ALTER COLUMN "invoice_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "fmcc_atende_native_license_binding" ADD COLUMN "lifecycle_status" text DEFAULT 'ACTIVE' NOT NULL;--> statement-breakpoint
ALTER TABLE "fmcc_atende_native_license_decision" ADD COLUMN "operation_kind" text DEFAULT 'GRANT' NOT NULL;--> statement-breakpoint
ALTER TABLE "fmcc_atende_native_license_outbox" ADD COLUMN "operation_kind" text DEFAULT 'GRANT' NOT NULL;--> statement-breakpoint
ALTER TABLE "fmcc_atende_native_lifecycle_policy" ADD CONSTRAINT "fmcc_atende_native_policy_binding_fk" FOREIGN KEY ("tenant_id","product_id","license_id") REFERENCES "public"."fmcc_atende_native_license_binding"("tenant_id","product_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "fmcc_atende_native_policy_revision_uq" ON "fmcc_atende_native_lifecycle_policy" USING btree ("tenant_id","product_id","license_id","version");--> statement-breakpoint
ALTER TABLE "fmcc_atende_native_license_binding" ADD CONSTRAINT "fmcc_atende_native_binding_status_ck" CHECK ("fmcc_atende_native_license_binding"."lifecycle_status" in ('ACTIVE','CANCELLED'));--> statement-breakpoint
ALTER TABLE "fmcc_atende_native_license_decision" ADD CONSTRAINT "fmcc_atende_native_decision_kind_ck" CHECK (("fmcc_atende_native_license_decision"."operation_kind"='GRANT' AND "fmcc_atende_native_license_decision"."invoice_id" IS NOT NULL) OR ("fmcc_atende_native_license_decision"."operation_kind"='CANCEL' AND "fmcc_atende_native_license_decision"."invoice_id" IS NULL));--> statement-breakpoint
ALTER TABLE "fmcc_atende_native_license_outbox" ADD CONSTRAINT "fmcc_atende_native_outbox_kind_ck" CHECK (("fmcc_atende_native_license_outbox"."operation_kind"='GRANT' AND "fmcc_atende_native_license_outbox"."invoice_id" IS NOT NULL) OR ("fmcc_atende_native_license_outbox"."operation_kind"='CANCEL' AND "fmcc_atende_native_license_outbox"."invoice_id" IS NULL));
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
      OLD.lifecycle_status='ACTIVE' AND NEW.lifecycle_status='CANCELLED'
      AND NEW.last_revision=OLD.last_revision+1 AND EXISTS (
        SELECT 1 FROM fmcc_atende_native_license_outbox o
        WHERE o.tenant_id=OLD.tenant_id AND o.product_id=OLD.product_id AND o.license_id=OLD.id
          AND o.revision=NEW.last_revision AND o.operation_kind='CANCEL'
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
CREATE TRIGGER fmcc_atende_native_policy_immutable BEFORE UPDATE ON fmcc_atende_native_lifecycle_policy
FOR EACH ROW EXECUTE FUNCTION fmcc_atende_immutable_source_row();
