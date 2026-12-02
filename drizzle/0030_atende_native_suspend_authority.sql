CREATE TABLE "fmcc_atende_native_suspend_policy" (
 "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
 "tenant_id" text NOT NULL, "product_id" uuid NOT NULL, "license_id" uuid NOT NULL,
 "policy_id" text NOT NULL, "version" integer NOT NULL, "enabled" boolean NOT NULL,
 "approval_reference" text NOT NULL, "actor_id" text NOT NULL, "created_at" timestamp with time zone DEFAULT now() NOT NULL,
 "calendar" jsonb NOT NULL, "calendar_sha256" text NOT NULL,
 CONSTRAINT "fmcc_atende_suspend_policy_version_ck" CHECK ("version">0),
 CONSTRAINT "fmcc_atende_suspend_policy_hash_ck" CHECK ("calendar_sha256" ~ '^[a-f0-9]{64}$'),
 CONSTRAINT "fmcc_atende_suspend_policy_binding_fk" FOREIGN KEY ("tenant_id","product_id","license_id")
 REFERENCES "fmcc_atende_native_license_binding" ("tenant_id","product_id","id") ON DELETE NO ACTION
);
--> statement-breakpoint
CREATE UNIQUE INDEX "fmcc_atende_suspend_policy_revision_uq" ON "fmcc_atende_native_suspend_policy" ("tenant_id","product_id","license_id","version");
--> statement-breakpoint
CREATE TABLE "fmcc_atende_native_suspend_due" (
 "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
 "tenant_id" text NOT NULL, "product_id" uuid NOT NULL, "license_id" uuid NOT NULL, "invoice_id" uuid NOT NULL,
 "version" integer NOT NULL, "due_date" date NOT NULL, "approval_reference" text NOT NULL,
 "actor_id" text NOT NULL, "created_at" timestamp with time zone DEFAULT now() NOT NULL,
 CONSTRAINT "fmcc_atende_suspend_due_version_ck" CHECK ("version">0),
 CONSTRAINT "fmcc_atende_suspend_due_binding_fk" FOREIGN KEY ("tenant_id","product_id","license_id")
 REFERENCES "fmcc_atende_native_license_binding" ("tenant_id","product_id","id") ON DELETE NO ACTION,
 CONSTRAINT "fmcc_atende_suspend_due_invoice_fk" FOREIGN KEY ("tenant_id","invoice_id")
 REFERENCES "fmcc_billing_invoice" ("tenant_id","id") ON DELETE NO ACTION
);
--> statement-breakpoint
CREATE UNIQUE INDEX "fmcc_atende_suspend_due_revision_uq" ON "fmcc_atende_native_suspend_due" ("tenant_id","product_id","license_id","invoice_id","version");
--> statement-breakpoint
CREATE TRIGGER fmcc_atende_suspend_policy_immutable BEFORE UPDATE ON "fmcc_atende_native_suspend_policy"
 FOR EACH ROW EXECUTE FUNCTION fmcc_atende_immutable_source_row();
--> statement-breakpoint
CREATE TRIGGER fmcc_atende_suspend_due_immutable BEFORE UPDATE ON "fmcc_atende_native_suspend_due"
 FOR EACH ROW EXECUTE FUNCTION fmcc_atende_immutable_source_row();
