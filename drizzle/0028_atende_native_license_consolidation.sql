-- Preserve the published first-paid migration0027 unchanged. The approved D1-D4
-- runtime has one separate native schema and never interprets the incompatible ledger.
-- Drizzle runs migrations transactionally. Lock all prior tables before checking;
-- any recorded authority requires an explicit, separately reviewed data migration.
DO $$
BEGIN
  LOCK TABLE fmcc_atende_license_contract, fmcc_atende_license_outbox, fmcc_atende_license_payment_evidence, fmcc_atende_license_plan_mapping, fmcc_atende_license_write_binding IN ACCESS EXCLUSIVE MODE;
  IF EXISTS (SELECT 1 FROM fmcc_atende_license_contract)
    OR EXISTS (SELECT 1 FROM fmcc_atende_license_outbox)
    OR EXISTS (SELECT 1 FROM fmcc_atende_license_payment_evidence)
    OR EXISTS (SELECT 1 FROM fmcc_atende_license_plan_mapping)
    OR EXISTS (SELECT 1 FROM fmcc_atende_license_write_binding) THEN
    RAISE EXCEPTION 'ATENDE_C04_EXPLICIT_RECONCILIATION_REQUIRED: published first-paid records must remain intact'
      USING ERRCODE='23514';
  END IF;
END;
$$;
--> statement-breakpoint
CREATE TABLE "fmcc_atende_native_license_binding" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" text NOT NULL,
	"product_id" uuid NOT NULL,
	"source_id" uuid NOT NULL,
	"customer_id" uuid NOT NULL,
	"customer_binding_id" uuid NOT NULL,
	"subscription_id" uuid NOT NULL,
	"local_tenant_id" text NOT NULL,
	"mapping_id" uuid NOT NULL,
	"last_revision" integer DEFAULT 0 NOT NULL,
	"projection_sha256" text,
	"period_start" timestamp with time zone,
	"period_end" timestamp with time zone,
	"review_required" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "fmcc_atende_native_binding_revision_ck" CHECK ("fmcc_atende_native_license_binding"."last_revision" >= 0)
);
--> statement-breakpoint
CREATE TABLE "fmcc_atende_native_license_decision" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" text NOT NULL,
	"product_id" uuid NOT NULL,
	"license_id" uuid NOT NULL,
	"invoice_id" uuid NOT NULL,
	"operation_id" uuid NOT NULL,
	"command_id" uuid NOT NULL,
	"input_hash" text NOT NULL,
	"terms" jsonb NOT NULL,
	"source_snapshot_hash" text NOT NULL,
	"canonical_snapshot_hash" text,
	"proof_state" text DEFAULT 'prepared' NOT NULL,
	"proof_outcome" text,
	"verified_at" timestamp with time zone,
	"proof_revision" integer DEFAULT 0 NOT NULL,
	"proof_claim" uuid,
	"proof_claimed_at" timestamp with time zone,
	"actor_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "fmcc_atende_native_decision_state_ck" CHECK ("fmcc_atende_native_license_decision"."proof_state" in ('prepared','checking','verified','needs_attention'))
);
--> statement-breakpoint
CREATE TABLE "fmcc_atende_native_license_mapping" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" text NOT NULL,
	"product_id" uuid NOT NULL,
	"plan_id" uuid NOT NULL,
	"plan_code" text NOT NULL,
	"mapping_revision" integer DEFAULT 1 NOT NULL,
	"commercial_plan_revision" integer DEFAULT 1 NOT NULL,
	"local_plan_code" text NOT NULL,
	"catalog_version" text NOT NULL,
	"catalog_sha256" text NOT NULL,
	"amount_minor" bigint NOT NULL,
	"currency" text NOT NULL,
	"interval" text NOT NULL,
	"plan_name" text NOT NULL,
	"source_ref" text NOT NULL,
	"actor_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "fmcc_atende_native_mapping_revision_ck" CHECK ("fmcc_atende_native_license_mapping"."mapping_revision" = 1 AND "fmcc_atende_native_license_mapping"."commercial_plan_revision" = 1),
	CONSTRAINT "fmcc_atende_native_mapping_plan_ck" CHECK ("fmcc_atende_native_license_mapping"."local_plan_code" in ('BASIC','STANDARD','PRO','PREMIUM') AND "fmcc_atende_native_license_mapping"."amount_minor">0 AND "fmcc_atende_native_license_mapping"."currency"='BRL')
);
--> statement-breakpoint
CREATE TABLE "fmcc_atende_native_license_outbox" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"product_id" uuid NOT NULL,
	"license_id" uuid NOT NULL,
	"decision_id" uuid NOT NULL,
	"invoice_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"body" text NOT NULL,
	"body_sha256" text NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"claim_token" uuid,
	"lease_until" timestamp with time zone,
	"attempts" integer DEFAULT 0 NOT NULL,
	"apply_attempts" integer DEFAULT 0 NOT NULL,
	"readback_attempts" integer DEFAULT 0 NOT NULL,
	"next_apply_at" timestamp with time zone,
	"next_receipt_at" timestamp with time zone,
	"last_not_found_at" timestamp with time zone,
	"last_not_found_current" jsonb,
	"last_not_found_proof_revision" integer,
	"receipt" jsonb,
	"current_projection" jsonb,
	"review_required" text,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"delivered_at" timestamp with time zone,
	CONSTRAINT "fmcc_atende_native_outbox_state_ck" CHECK ("fmcc_atende_native_license_outbox"."state" in ('pending','processing','unknown','delivered','blocked')),
	CONSTRAINT "fmcc_atende_native_outbox_revision_ck" CHECK ("fmcc_atende_native_license_outbox"."revision">0 AND "fmcc_atende_native_license_outbox"."attempts"="fmcc_atende_native_license_outbox"."apply_attempts"+"fmcc_atende_native_license_outbox"."readback_attempts" AND "fmcc_atende_native_license_outbox"."apply_attempts">=0 AND "fmcc_atende_native_license_outbox"."apply_attempts"<=3 AND "fmcc_atende_native_license_outbox"."readback_attempts">=0 AND "fmcc_atende_native_license_outbox"."readback_attempts"<=12)
);
--> statement-breakpoint
-- Composite foreign keys require their new unique indexes first.
CREATE UNIQUE INDEX "fmcc_atende_native_binding_scope_uq" ON "fmcc_atende_native_license_binding" USING btree ("tenant_id","product_id","id");--> statement-breakpoint
CREATE UNIQUE INDEX "fmcc_atende_native_binding_subscription_uq" ON "fmcc_atende_native_license_binding" USING btree ("tenant_id","product_id","subscription_id");--> statement-breakpoint
CREATE UNIQUE INDEX "fmcc_atende_native_binding_local_tenant_uq" ON "fmcc_atende_native_license_binding" USING btree ("tenant_id","product_id","local_tenant_id");--> statement-breakpoint
CREATE UNIQUE INDEX "fmcc_atende_native_decision_scope_uq" ON "fmcc_atende_native_license_decision" USING btree ("tenant_id","product_id","id");--> statement-breakpoint
CREATE UNIQUE INDEX "fmcc_atende_native_decision_invoice_uq" ON "fmcc_atende_native_license_decision" USING btree ("tenant_id","invoice_id");--> statement-breakpoint
CREATE UNIQUE INDEX "fmcc_atende_native_decision_operation_uq" ON "fmcc_atende_native_license_decision" USING btree ("tenant_id","operation_id");--> statement-breakpoint
CREATE UNIQUE INDEX "fmcc_atende_native_decision_command_uq" ON "fmcc_atende_native_license_decision" USING btree ("tenant_id","command_id");--> statement-breakpoint
CREATE UNIQUE INDEX "fmcc_atende_native_mapping_scope_uq" ON "fmcc_atende_native_license_mapping" USING btree ("tenant_id","product_id","id");--> statement-breakpoint
CREATE UNIQUE INDEX "fmcc_atende_native_mapping_offer_uq" ON "fmcc_atende_native_license_mapping" USING btree ("tenant_id","product_id","plan_code");--> statement-breakpoint
CREATE UNIQUE INDEX "fmcc_atende_native_outbox_invoice_uq" ON "fmcc_atende_native_license_outbox" USING btree ("tenant_id","invoice_id");--> statement-breakpoint
CREATE UNIQUE INDEX "fmcc_atende_native_outbox_revision_uq" ON "fmcc_atende_native_license_outbox" USING btree ("tenant_id","license_id","revision");--> statement-breakpoint
CREATE INDEX "fmcc_atende_native_outbox_claim_idx" ON "fmcc_atende_native_license_outbox" USING btree ("tenant_id","state","created_at");
--> statement-breakpoint
ALTER TABLE "fmcc_atende_native_license_binding" ADD CONSTRAINT "fmcc_atende_native_binding_mapping_fk" FOREIGN KEY ("tenant_id","product_id","mapping_id") REFERENCES "public"."fmcc_atende_native_license_mapping"("tenant_id","product_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fmcc_atende_native_license_decision" ADD CONSTRAINT "fmcc_atende_native_decision_license_fk" FOREIGN KEY ("tenant_id","product_id","license_id") REFERENCES "public"."fmcc_atende_native_license_binding"("tenant_id","product_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fmcc_atende_native_license_decision" ADD CONSTRAINT "fmcc_atende_native_decision_invoice_fk" FOREIGN KEY ("tenant_id","invoice_id") REFERENCES "public"."fmcc_billing_invoice"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fmcc_atende_native_license_mapping" ADD CONSTRAINT "fmcc_atende_native_mapping_product_fk" FOREIGN KEY ("tenant_id","product_id") REFERENCES "public"."fmcc_product_definition"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fmcc_atende_native_license_outbox" ADD CONSTRAINT "fmcc_atende_native_outbox_decision_fk" FOREIGN KEY ("tenant_id","product_id","decision_id") REFERENCES "public"."fmcc_atende_native_license_decision"("tenant_id","product_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint

--> statement-breakpoint
CREATE FUNCTION fmcc_atende_native_license_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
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
    IF (to_jsonb(NEW) - ARRAY['last_revision','projection_sha256','period_start','period_end','review_required'])
      IS DISTINCT FROM
      (to_jsonb(OLD) - ARRAY['last_revision','projection_sha256','period_start','period_end','review_required'])
      OR NEW.last_revision < OLD.last_revision OR NEW.last_revision > OLD.last_revision + 1
    THEN RAISE EXCEPTION 'atende_license_binding_immutable'; END IF;
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER fmcc_atende_native_mapping_immutable BEFORE UPDATE ON fmcc_atende_native_license_mapping
FOR EACH ROW EXECUTE FUNCTION fmcc_atende_native_license_immutable();
--> statement-breakpoint
CREATE TRIGGER fmcc_atende_native_decision_immutable BEFORE UPDATE ON fmcc_atende_native_license_decision
FOR EACH ROW EXECUTE FUNCTION fmcc_atende_native_license_immutable();
--> statement-breakpoint
CREATE TRIGGER fmcc_atende_native_outbox_immutable BEFORE UPDATE ON fmcc_atende_native_license_outbox
FOR EACH ROW EXECUTE FUNCTION fmcc_atende_native_license_immutable();
--> statement-breakpoint
CREATE TRIGGER fmcc_atende_native_binding_immutable BEFORE UPDATE ON fmcc_atende_native_license_binding
FOR EACH ROW EXECUTE FUNCTION fmcc_atende_native_license_immutable();
--> statement-breakpoint
CREATE FUNCTION fmcc_atende_native_mapped_offer_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS(SELECT 1 FROM fmcc_atende_native_license_mapping m WHERE m.tenant_id=OLD.tenant_id AND m.product_id=OLD.product_id AND m.plan_id=OLD.id)
    AND (NEW.id,NEW.tenant_id,NEW.product_id,NEW.plan_code,NEW.name,NEW.interval,NEW.amount_minor,NEW.currency)
      IS DISTINCT FROM (OLD.id,OLD.tenant_id,OLD.product_id,OLD.plan_code,OLD.name,OLD.interval,OLD.amount_minor,OLD.currency)
  THEN RAISE EXCEPTION 'atende_mapped_offer_immutable'; END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER fmcc_atende_native_mapped_offer_immutable BEFORE UPDATE ON fmcc_billing_product_plan
FOR EACH ROW EXECUTE FUNCTION fmcc_atende_native_mapped_offer_immutable();

--> statement-breakpoint
-- Even a still-running old process cannot repopulate the retired authority.
-- Statement triggers also reject no-op UPDATE/DELETE and TRUNCATE attempts.
CREATE FUNCTION fmcc_atende_native_reject_retired_candidate() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'ATENDE_C04_FIRST_PAID_CANDIDATE_RETIRED: use the consolidated native runtime'
    USING ERRCODE='23514';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER fmcc_atende_native_retired_candidate_guard BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON fmcc_atende_license_contract
FOR EACH STATEMENT EXECUTE FUNCTION fmcc_atende_native_reject_retired_candidate();
--> statement-breakpoint
CREATE TRIGGER fmcc_atende_native_retired_candidate_guard BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON fmcc_atende_license_outbox
FOR EACH STATEMENT EXECUTE FUNCTION fmcc_atende_native_reject_retired_candidate();
--> statement-breakpoint
CREATE TRIGGER fmcc_atende_native_retired_candidate_guard BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON fmcc_atende_license_payment_evidence
FOR EACH STATEMENT EXECUTE FUNCTION fmcc_atende_native_reject_retired_candidate();
--> statement-breakpoint
CREATE TRIGGER fmcc_atende_native_retired_candidate_guard BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON fmcc_atende_license_plan_mapping
FOR EACH STATEMENT EXECUTE FUNCTION fmcc_atende_native_reject_retired_candidate();
--> statement-breakpoint
CREATE TRIGGER fmcc_atende_native_retired_candidate_guard BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON fmcc_atende_license_write_binding
FOR EACH STATEMENT EXECUTE FUNCTION fmcc_atende_native_reject_retired_candidate();
