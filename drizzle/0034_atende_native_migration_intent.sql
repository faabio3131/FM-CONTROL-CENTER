CREATE TABLE "fmcc_atende_native_migration_policy" (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL, tenant_id text NOT NULL, product_id uuid NOT NULL,
  license_id uuid NOT NULL, policy_id text NOT NULL, version integer NOT NULL, enabled boolean NOT NULL,
  approval_reference text NOT NULL, actor_id text NOT NULL, created_at timestamp with time zone DEFAULT now() NOT NULL,
  source_mapping_id uuid NOT NULL,target_mapping_id uuid NOT NULL,target_offer_sha256 text NOT NULL,
  CONSTRAINT fmcc_atende_migrate_policy_version_ck CHECK (version>0),
  CONSTRAINT fmcc_atende_migrate_policy_target_ck CHECK (source_mapping_id<>target_mapping_id AND target_offer_sha256 ~ '^[a-f0-9]{64}$'),
  CONSTRAINT fmcc_atende_migrate_policy_binding_fk FOREIGN KEY (tenant_id,product_id,license_id) REFERENCES fmcc_atende_native_license_binding(tenant_id,product_id,id),
  CONSTRAINT fmcc_atende_migrate_policy_source_fk FOREIGN KEY (tenant_id,product_id,source_mapping_id) REFERENCES fmcc_atende_native_license_mapping(tenant_id,product_id,id),
  CONSTRAINT fmcc_atende_migrate_policy_target_fk FOREIGN KEY (tenant_id,product_id,target_mapping_id) REFERENCES fmcc_atende_native_license_mapping(tenant_id,product_id,id)
);
--> statement-breakpoint
CREATE UNIQUE INDEX fmcc_atende_migrate_policy_revision_uq ON "fmcc_atende_native_migration_policy" (tenant_id,product_id,license_id,version);
--> statement-breakpoint
CREATE TRIGGER fmcc_atende_migrate_policy_immutable BEFORE UPDATE ON "fmcc_atende_native_migration_policy" FOR EACH ROW EXECUTE FUNCTION fmcc_atende_immutable_source_row();
--> statement-breakpoint
ALTER TABLE "fmcc_atende_native_license_decision" DROP CONSTRAINT fmcc_atende_native_decision_kind_ck, ADD CONSTRAINT fmcc_atende_native_decision_kind_ck CHECK ((operation_kind IN ('GRANT','SUSPEND','MIGRATE_PLAN') AND invoice_id IS NOT NULL) OR (operation_kind='CANCEL' AND invoice_id IS NULL));
