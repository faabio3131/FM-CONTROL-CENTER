CREATE TABLE "fmcc_atende_native_lifecycle_job"(
 id uuid PRIMARY KEY NOT NULL,tenant_id text NOT NULL,product_id uuid NOT NULL,license_id uuid NOT NULL,actor_id text NOT NULL,input jsonb NOT NULL,
 input_sha256 text NOT NULL,run_at timestamp with time zone NOT NULL,expires_at timestamp with time zone NOT NULL,next_at timestamp with time zone NOT NULL,
 state text DEFAULT 'pending' NOT NULL,attempts integer DEFAULT 0 NOT NULL,claim_token uuid,lease_until timestamp with time zone,command_id uuid,last_error text,
 created_at timestamp with time zone DEFAULT now() NOT NULL,
 CONSTRAINT fmcc_atende_job_binding_fk FOREIGN KEY(tenant_id,product_id,license_id) REFERENCES fmcc_atende_native_license_binding(tenant_id,product_id,id),
 CONSTRAINT fmcc_atende_job_state_ck CHECK ("fmcc_atende_native_lifecycle_job"."state" IN ('pending','processing','admitted','needs_attention','cancelled') AND "fmcc_atende_native_lifecycle_job"."attempts" BETWEEN 0 AND 12),
 CONSTRAINT fmcc_atende_job_window_ck CHECK ("fmcc_atende_native_lifecycle_job"."run_at"<"fmcc_atende_native_lifecycle_job"."expires_at" AND "fmcc_atende_native_lifecycle_job"."next_at">="fmcc_atende_native_lifecycle_job"."run_at" AND "fmcc_atende_native_lifecycle_job"."input_sha256" ~ '^[a-f0-9]{64}$'),
 CONSTRAINT fmcc_atende_job_claim_ck CHECK (("fmcc_atende_native_lifecycle_job"."state"='processing')=("fmcc_atende_native_lifecycle_job"."claim_token" IS NOT NULL AND "fmcc_atende_native_lifecycle_job"."lease_until" IS NOT NULL) AND ("fmcc_atende_native_lifecycle_job"."state"='admitted')=("fmcc_atende_native_lifecycle_job"."command_id" IS NOT NULL))
);
--> statement-breakpoint
CREATE UNIQUE INDEX fmcc_atende_job_active_license_uq ON "fmcc_atende_native_lifecycle_job"(tenant_id,product_id,license_id) WHERE state IN ('pending','processing');
--> statement-breakpoint
CREATE INDEX fmcc_atende_job_due_idx ON "fmcc_atende_native_lifecycle_job"(tenant_id,state,next_at);
--> statement-breakpoint
CREATE FUNCTION fmcc_atende_job_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF OLD.state IN ('admitted','needs_attention','cancelled') AND NEW IS DISTINCT FROM OLD THEN RAISE EXCEPTION 'atende_job_terminal_immutable'; END IF;
 IF (to_jsonb(NEW)-ARRAY['state','attempts','next_at','claim_token','lease_until','command_id','last_error']) IS DISTINCT FROM
    (to_jsonb(OLD)-ARRAY['state','attempts','next_at','claim_token','lease_until','command_id','last_error'])
 OR NEW.attempts<OLD.attempts OR NEW.attempts>OLD.attempts+1 THEN RAISE EXCEPTION 'atende_job_intent_immutable'; END IF;
 IF NEW.state='admitted' AND NOT EXISTS(
 SELECT 1 FROM "fmcc_atende_native_license_outbox" o WHERE o.tenant_id=OLD.tenant_id AND o.product_id=OLD.product_id AND o.license_id=OLD.license_id AND o.id=NEW.command_id
 AND o.state<>'superseded' AND EXISTS(SELECT 1 FROM "fmcc_atende_native_license_decision" d WHERE d.tenant_id=o.tenant_id AND d.id=o.decision_id
 AND (OLD.input#>>'{operation,decisionId}'=d.id::text OR OLD.input#>>'{operation,input,operationId}'=d.operation_id::text)))
 THEN RAISE EXCEPTION 'atende_job_command_scope_denied'; END IF;
 RETURN NEW;
END;$$;
--> statement-breakpoint
CREATE TRIGGER fmcc_atende_job_guard_trigger BEFORE UPDATE ON "fmcc_atende_native_lifecycle_job" FOR EACH ROW EXECUTE FUNCTION fmcc_atende_job_guard();
