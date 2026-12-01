-- Generated from atende-license-schema.ts. Unique target indexes precede
-- composite foreign keys because these five related tables are created together.
CREATE TABLE "fmcc_atende_license_contract" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" text NOT NULL,
	"product_id" uuid NOT NULL,
	"source_id" uuid NOT NULL,
	"subscription_id" uuid NOT NULL,
	"customer_id" uuid NOT NULL,
	"customer_binding_id" uuid NOT NULL,
	"invoice_id" uuid NOT NULL,
	"gateway_account_id" uuid NOT NULL,
	"provider_payment_id" uuid NOT NULL,
	"write_binding_id" uuid NOT NULL,
	"binding_generation" integer NOT NULL,
	"mapping_id" uuid NOT NULL,
	"external_payment_ref" text NOT NULL,
	"provider_customer_ref" text NOT NULL,
	"amount_minor" bigint NOT NULL,
	"currency" text NOT NULL,
	"period_start" timestamp with time zone NOT NULL,
	"period_end" timestamp with time zone NOT NULL,
	"source_ref" text NOT NULL,
	"actor_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "fmcc_atende_contract_period_ck" CHECK ("fmcc_atende_license_contract"."period_start"<"fmcc_atende_license_contract"."period_end"),
	CONSTRAINT "fmcc_atende_contract_amount_ck" CHECK ("fmcc_atende_license_contract"."amount_minor">0 and "fmcc_atende_license_contract"."currency"='BRL' and "fmcc_atende_license_contract"."binding_generation">0)
);
--> statement-breakpoint
CREATE TABLE "fmcc_atende_license_outbox" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" text NOT NULL,
	"product_id" uuid NOT NULL,
	"source_id" uuid NOT NULL,
	"subscription_id" uuid NOT NULL,
	"invoice_id" uuid NOT NULL,
	"contract_id" uuid NOT NULL,
	"write_binding_id" uuid NOT NULL,
	"binding_generation" integer NOT NULL,
	"evidence_id" uuid NOT NULL,
	"command_id" uuid NOT NULL,
	"license_id" uuid NOT NULL,
	"raw_body" text NOT NULL,
	"body_sha256" text NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"claim_token" uuid,
	"lease_until" timestamp with time zone,
	"last_error" text,
	"receipt" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"applied_at" timestamp with time zone,
	CONSTRAINT "fmcc_atende_outbox_state_ck" CHECK ("fmcc_atende_license_outbox"."state" in ('pending','leased','uncertain','applied','needs_attention')),
	CONSTRAINT "fmcc_atende_outbox_hash_ck" CHECK ("fmcc_atende_license_outbox"."body_sha256" ~ '^[a-f0-9]{64}$' and "fmcc_atende_license_outbox"."attempts">=0 and "fmcc_atende_license_outbox"."binding_generation">0),
	CONSTRAINT "fmcc_atende_outbox_lease_ck" CHECK (("fmcc_atende_license_outbox"."state"='leased' and "fmcc_atende_license_outbox"."claim_token" is not null and "fmcc_atende_license_outbox"."lease_until" is not null) or ("fmcc_atende_license_outbox"."state"<>'leased' and "fmcc_atende_license_outbox"."claim_token" is null and "fmcc_atende_license_outbox"."lease_until" is null))
);
--> statement-breakpoint
CREATE TABLE "fmcc_atende_license_payment_evidence" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"sequence" bigserial NOT NULL,
	"tenant_id" text NOT NULL,
	"product_id" uuid NOT NULL,
	"contract_id" uuid NOT NULL,
	"invoice_id" uuid NOT NULL,
	"observation_id" uuid NOT NULL,
	"scope_fingerprint" text NOT NULL,
	"state" text DEFAULT 'observing' NOT NULL,
	"outcome" text DEFAULT 'needs_attention' NOT NULL,
	"actor_id" text NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"observed_at" timestamp with time zone,
	"expires_at" timestamp with time zone,
	CONSTRAINT "fmcc_atende_evidence_state_ck" CHECK ("fmcc_atende_license_payment_evidence"."state" in ('observing','recorded')),
	CONSTRAINT "fmcc_atende_evidence_outcome_ck" CHECK ("fmcc_atende_license_payment_evidence"."outcome" in ('settled_verified','unpaid_verified','reversed_verified','needs_attention')),
	CONSTRAINT "fmcc_atende_evidence_hash_ck" CHECK ("fmcc_atende_license_payment_evidence"."scope_fingerprint" ~ '^[a-f0-9]{64}$'),
	CONSTRAINT "fmcc_atende_evidence_window_ck" CHECK (("fmcc_atende_license_payment_evidence"."state"='observing' and "fmcc_atende_license_payment_evidence"."outcome"='needs_attention' and "fmcc_atende_license_payment_evidence"."observed_at" is null and "fmcc_atende_license_payment_evidence"."expires_at" is null) or ("fmcc_atende_license_payment_evidence"."state"='recorded' and "fmcc_atende_license_payment_evidence"."observed_at" is not null and "fmcc_atende_license_payment_evidence"."expires_at" is not null and "fmcc_atende_license_payment_evidence"."expires_at">"fmcc_atende_license_payment_evidence"."observed_at" and "fmcc_atende_license_payment_evidence"."expires_at"<="fmcc_atende_license_payment_evidence"."observed_at"+interval '15 minutes'))
);
--> statement-breakpoint
CREATE TABLE "fmcc_atende_license_plan_mapping" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" text NOT NULL,
	"product_id" uuid NOT NULL,
	"source_id" uuid NOT NULL,
	"commercial_plan_id" uuid NOT NULL,
	"commercial_plan_code" text NOT NULL,
	"mapping_revision" integer NOT NULL,
	"offer_revision" integer NOT NULL,
	"billing_interval" text NOT NULL,
	"amount_minor" bigint NOT NULL,
	"currency" text NOT NULL,
	"plan_code" text NOT NULL,
	"catalog_version" text NOT NULL,
	"catalog_sha256" text NOT NULL,
	"canonical_catalog" text NOT NULL,
	"source_ref" text NOT NULL,
	"actor_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "fmcc_atende_mapping_revisions_ck" CHECK ("fmcc_atende_license_plan_mapping"."mapping_revision">0 and "fmcc_atende_license_plan_mapping"."offer_revision">0),
	CONSTRAINT "fmcc_atende_mapping_price_ck" CHECK ("fmcc_atende_license_plan_mapping"."amount_minor">0 and "fmcc_atende_license_plan_mapping"."currency"='BRL' and "fmcc_atende_license_plan_mapping"."billing_interval" in ('monthly','yearly')),
	CONSTRAINT "fmcc_atende_mapping_t12_ck" CHECK ("fmcc_atende_license_plan_mapping"."plan_code" in ('BASIC','STANDARD','PRO','PREMIUM') and "fmcc_atende_license_plan_mapping"."catalog_sha256" ~ '^[a-f0-9]{64}$')
);
--> statement-breakpoint
CREATE TABLE "fmcc_atende_license_write_binding" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"binding_id" uuid NOT NULL,
	"tenant_id" text NOT NULL,
	"product_id" uuid NOT NULL,
	"source_id" uuid NOT NULL,
	"customer_id" uuid NOT NULL,
	"customer_binding_id" uuid NOT NULL,
	"subscription_id" uuid NOT NULL,
	"local_tenant_id" text NOT NULL,
	"generation" integer NOT NULL,
	"origin" text NOT NULL,
	"key_id" text NOT NULL,
	"secret_ref" text NOT NULL,
	"configuration_version" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"source_ref" text NOT NULL,
	"actor_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone,
	"revocation_ref" text,
	CONSTRAINT "fmcc_atende_write_binding_generation_ck" CHECK ("fmcc_atende_license_write_binding"."generation">0),
	CONSTRAINT "fmcc_atende_write_binding_status_ck" CHECK ("fmcc_atende_license_write_binding"."status" in ('active','revoked'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "fmcc_atende_contract_tenant_id_uq" ON "fmcc_atende_license_contract" USING btree ("tenant_id","id");
--> statement-breakpoint
CREATE UNIQUE INDEX "fmcc_atende_contract_invoice_uq" ON "fmcc_atende_license_contract" USING btree ("tenant_id","invoice_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "fmcc_atende_outbox_command_uq" ON "fmcc_atende_license_outbox" USING btree ("command_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "fmcc_atende_outbox_license_uq" ON "fmcc_atende_license_outbox" USING btree ("license_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "fmcc_atende_outbox_first_subscription_uq" ON "fmcc_atende_license_outbox" USING btree ("tenant_id","product_id","subscription_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "fmcc_atende_outbox_invoice_uq" ON "fmcc_atende_license_outbox" USING btree ("tenant_id","invoice_id");
--> statement-breakpoint
CREATE INDEX "fmcc_atende_outbox_queue_idx" ON "fmcc_atende_license_outbox" USING btree ("tenant_id","state","created_at");
--> statement-breakpoint
CREATE UNIQUE INDEX "fmcc_atende_evidence_tenant_id_uq" ON "fmcc_atende_license_payment_evidence" USING btree ("tenant_id","id");
--> statement-breakpoint
CREATE UNIQUE INDEX "fmcc_atende_evidence_observation_uq" ON "fmcc_atende_license_payment_evidence" USING btree ("tenant_id","observation_id");
--> statement-breakpoint
CREATE INDEX "fmcc_atende_evidence_latest_idx" ON "fmcc_atende_license_payment_evidence" USING btree ("tenant_id","contract_id","sequence");
--> statement-breakpoint
CREATE UNIQUE INDEX "fmcc_atende_mapping_tenant_id_uq" ON "fmcc_atende_license_plan_mapping" USING btree ("tenant_id","id");
--> statement-breakpoint
CREATE UNIQUE INDEX "fmcc_atende_mapping_revision_uq" ON "fmcc_atende_license_plan_mapping" USING btree ("tenant_id","product_id","source_id","commercial_plan_code","mapping_revision");
--> statement-breakpoint
CREATE UNIQUE INDEX "fmcc_atende_write_binding_tenant_id_uq" ON "fmcc_atende_license_write_binding" USING btree ("tenant_id","id");
--> statement-breakpoint
CREATE UNIQUE INDEX "fmcc_atende_write_binding_version_uq" ON "fmcc_atende_license_write_binding" USING btree ("tenant_id","binding_id","generation");
--> statement-breakpoint
CREATE UNIQUE INDEX "fmcc_atende_write_binding_generation_uq" ON "fmcc_atende_license_write_binding" USING btree ("tenant_id","product_id","subscription_id","generation");
--> statement-breakpoint
CREATE UNIQUE INDEX "fmcc_atende_write_binding_active_uq" ON "fmcc_atende_license_write_binding" USING btree ("tenant_id","product_id","subscription_id") WHERE "fmcc_atende_license_write_binding"."status"='active';
--> statement-breakpoint
ALTER TABLE "fmcc_atende_license_contract" ADD CONSTRAINT "fmcc_atende_license_contract_source_id_fmcc_source_definition_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."fmcc_source_definition"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "fmcc_atende_license_contract" ADD CONSTRAINT "fmcc_atende_license_contract_customer_binding_id_fmcc_billing_customer_binding_id_fk" FOREIGN KEY ("customer_binding_id") REFERENCES "public"."fmcc_billing_customer_binding"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "fmcc_atende_license_contract" ADD CONSTRAINT "fmcc_atende_license_contract_provider_payment_id_fmcc_billing_provider_payment_id_fk" FOREIGN KEY ("provider_payment_id") REFERENCES "public"."fmcc_billing_provider_payment"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "fmcc_atende_license_contract" ADD CONSTRAINT "fmcc_atende_license_contract_tenant_id_invoice_id_fmcc_billing_invoice_tenant_id_id_fk" FOREIGN KEY ("tenant_id","invoice_id") REFERENCES "public"."fmcc_billing_invoice"("tenant_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "fmcc_atende_license_contract" ADD CONSTRAINT "fmcc_atende_license_contract_tenant_id_subscription_id_product_id_customer_id_fmcc_billing_subscription_tenant_id_id_product_id_customer_id_fk" FOREIGN KEY ("tenant_id","subscription_id","product_id","customer_id") REFERENCES "public"."fmcc_billing_subscription"("tenant_id","id","product_id","customer_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "fmcc_atende_license_contract" ADD CONSTRAINT "fmcc_atende_license_contract_tenant_id_gateway_account_id_fmcc_billing_gateway_account_tenant_id_id_fk" FOREIGN KEY ("tenant_id","gateway_account_id") REFERENCES "public"."fmcc_billing_gateway_account"("tenant_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "fmcc_atende_license_contract" ADD CONSTRAINT "fmcc_atende_license_contract_tenant_id_write_binding_id_binding_generation_fmcc_atende_license_write_binding_tenant_id_binding_id_generation_fk" FOREIGN KEY ("tenant_id","write_binding_id","binding_generation") REFERENCES "public"."fmcc_atende_license_write_binding"("tenant_id","binding_id","generation") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "fmcc_atende_license_contract" ADD CONSTRAINT "fmcc_atende_license_contract_tenant_id_mapping_id_fmcc_atende_license_plan_mapping_tenant_id_id_fk" FOREIGN KEY ("tenant_id","mapping_id") REFERENCES "public"."fmcc_atende_license_plan_mapping"("tenant_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "fmcc_atende_license_outbox" ADD CONSTRAINT "fmcc_atende_license_outbox_tenant_id_contract_id_fmcc_atende_license_contract_tenant_id_id_fk" FOREIGN KEY ("tenant_id","contract_id") REFERENCES "public"."fmcc_atende_license_contract"("tenant_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "fmcc_atende_license_outbox" ADD CONSTRAINT "fmcc_atende_license_outbox_tenant_id_write_binding_id_binding_generation_fmcc_atende_license_write_binding_tenant_id_binding_id_generation_fk" FOREIGN KEY ("tenant_id","write_binding_id","binding_generation") REFERENCES "public"."fmcc_atende_license_write_binding"("tenant_id","binding_id","generation") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "fmcc_atende_license_outbox" ADD CONSTRAINT "fmcc_atende_license_outbox_tenant_id_evidence_id_fmcc_atende_license_payment_evidence_tenant_id_id_fk" FOREIGN KEY ("tenant_id","evidence_id") REFERENCES "public"."fmcc_atende_license_payment_evidence"("tenant_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "fmcc_atende_license_outbox" ADD CONSTRAINT "fmcc_atende_license_outbox_tenant_id_invoice_id_fmcc_billing_invoice_tenant_id_id_fk" FOREIGN KEY ("tenant_id","invoice_id") REFERENCES "public"."fmcc_billing_invoice"("tenant_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "fmcc_atende_license_payment_evidence" ADD CONSTRAINT "fmcc_atende_license_payment_evidence_tenant_id_contract_id_fmcc_atende_license_contract_tenant_id_id_fk" FOREIGN KEY ("tenant_id","contract_id") REFERENCES "public"."fmcc_atende_license_contract"("tenant_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "fmcc_atende_license_payment_evidence" ADD CONSTRAINT "fmcc_atende_license_payment_evidence_tenant_id_invoice_id_fmcc_billing_invoice_tenant_id_id_fk" FOREIGN KEY ("tenant_id","invoice_id") REFERENCES "public"."fmcc_billing_invoice"("tenant_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "fmcc_atende_license_plan_mapping" ADD CONSTRAINT "fmcc_atende_license_plan_mapping_source_id_fmcc_source_definition_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."fmcc_source_definition"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "fmcc_atende_license_plan_mapping" ADD CONSTRAINT "fmcc_atende_license_plan_mapping_commercial_plan_id_fmcc_billing_product_plan_id_fk" FOREIGN KEY ("commercial_plan_id") REFERENCES "public"."fmcc_billing_product_plan"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "fmcc_atende_license_plan_mapping" ADD CONSTRAINT "fmcc_atende_license_plan_mapping_tenant_id_product_id_fmcc_product_definition_tenant_id_id_fk" FOREIGN KEY ("tenant_id","product_id") REFERENCES "public"."fmcc_product_definition"("tenant_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "fmcc_atende_license_write_binding" ADD CONSTRAINT "fmcc_atende_license_write_binding_source_id_fmcc_source_definition_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."fmcc_source_definition"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "fmcc_atende_license_write_binding" ADD CONSTRAINT "fmcc_atende_license_write_binding_customer_binding_id_fmcc_billing_customer_binding_id_fk" FOREIGN KEY ("customer_binding_id") REFERENCES "public"."fmcc_billing_customer_binding"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "fmcc_atende_license_write_binding" ADD CONSTRAINT "fmcc_atende_license_write_binding_tenant_id_product_id_fmcc_product_definition_tenant_id_id_fk" FOREIGN KEY ("tenant_id","product_id") REFERENCES "public"."fmcc_product_definition"("tenant_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "fmcc_atende_license_write_binding" ADD CONSTRAINT "fmcc_atende_license_write_binding_tenant_id_customer_id_fmcc_billing_customer_tenant_id_id_fk" FOREIGN KEY ("tenant_id","customer_id") REFERENCES "public"."fmcc_billing_customer"("tenant_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "fmcc_atende_license_write_binding" ADD CONSTRAINT "fmcc_atende_license_write_binding_tenant_id_subscription_id_product_id_customer_id_fmcc_billing_subscription_tenant_id_id_product_id_customer_id_fk" FOREIGN KEY ("tenant_id","subscription_id","product_id","customer_id") REFERENCES "public"."fmcc_billing_subscription"("tenant_id","id","product_id","customer_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
-- Guard against accidental updates through a second repository. These tables
-- have no application DELETE operation; historical FK references remain intact.
CREATE FUNCTION fmcc_atende_immutable_source_row() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 RAISE EXCEPTION 'atende_license_immutable_source' USING ERRCODE='23514';
END $$;
CREATE TRIGGER fmcc_atende_mapping_immutable BEFORE UPDATE ON fmcc_atende_license_plan_mapping FOR EACH ROW EXECUTE FUNCTION fmcc_atende_immutable_source_row();
CREATE TRIGGER fmcc_atende_contract_immutable BEFORE UPDATE ON fmcc_atende_license_contract FOR EACH ROW EXECUTE FUNCTION fmcc_atende_immutable_source_row();
--> statement-breakpoint
CREATE FUNCTION fmcc_atende_binding_transition() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF (to_jsonb(NEW)-ARRAY['status','revoked_at','revocation_ref']) IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['status','revoked_at','revocation_ref'])
    OR OLD.status<>'active' OR NEW.status<>'revoked' OR NEW.revoked_at IS NULL OR NEW.revocation_ref IS NULL THEN
  RAISE EXCEPTION 'atende_license_binding_transition_denied' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER fmcc_atende_binding_guard BEFORE UPDATE ON fmcc_atende_license_write_binding FOR EACH ROW EXECUTE FUNCTION fmcc_atende_binding_transition();
--> statement-breakpoint
CREATE FUNCTION fmcc_atende_evidence_transition() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF OLD.state<>'observing' OR NEW.state<>'recorded' OR
  (to_jsonb(NEW)-ARRAY['state','outcome','observed_at','expires_at']) IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['state','outcome','observed_at','expires_at']) THEN
  RAISE EXCEPTION 'atende_license_evidence_transition_denied' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER fmcc_atende_evidence_guard BEFORE UPDATE ON fmcc_atende_license_payment_evidence FOR EACH ROW EXECUTE FUNCTION fmcc_atende_evidence_transition();
--> statement-breakpoint
CREATE FUNCTION fmcc_atende_outbox_payload_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF (to_jsonb(NEW)-ARRAY['state','attempts','claim_token','lease_until','last_error','receipt','updated_at','applied_at']) IS DISTINCT FROM
    (to_jsonb(OLD)-ARRAY['state','attempts','claim_token','lease_until','last_error','receipt','updated_at','applied_at']) THEN
  RAISE EXCEPTION 'atende_license_outbox_payload_immutable' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER fmcc_atende_outbox_payload_guard BEFORE UPDATE ON fmcc_atende_license_outbox FOR EACH ROW EXECUTE FUNCTION fmcc_atende_outbox_payload_immutable();
