-- NFCore sold only through FM Command + Cakto (Bloco Comercial 1, 25/12/2026).
-- Raw-SQL-owned like the IRON Cakto tables: no secret, raw payload or buyer PII.
-- The canonical customer/subscription stay in fmcc_billing_*; these tables only
-- bind them to the NFCore acquisition, queue authenticated Cakto observations
-- and deliver the signed NFCore commercial events in order.
CREATE TABLE fmcc_nfcore_acquisition_link (
  subscription_id uuid PRIMARY KEY,
  tenant_id text NOT NULL,
  product_id uuid NOT NULL,
  customer_id uuid NOT NULL,
  acquisition_id text NOT NULL CHECK(acquisition_id ~ '^acq-[0-9a-f]{32}$'),
  plan_code text NOT NULL CHECK(plan_code ~ '^[A-Z][A-Z0-9_]{1,63}$'),
  nfcore_plan_id text NOT NULL CHECK(nfcore_plan_id ~ '^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$'),
  nfcore_price_id text NOT NULL CHECK(nfcore_price_id ~ '^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$'),
  cakto_offer_id text NOT NULL,
  opened boolean NOT NULL DEFAULT false,
  last_invoice_ref uuid,
  -- FM-approved plan change waiting for the buyer's payment of the target Cakto offer.
  pending_plan_code text CHECK(pending_plan_code ~ '^[A-Z][A-Z0-9_]{1,63}$'),
  pending_nfcore_plan_id text,
  pending_nfcore_price_id text,
  pending_cakto_offer_id text,
  CHECK((pending_plan_code IS NULL) = (pending_nfcore_plan_id IS NULL) AND
        (pending_plan_code IS NULL) = (pending_nfcore_price_id IS NULL) AND
        (pending_plan_code IS NULL) = (pending_cakto_offer_id IS NULL)),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(tenant_id,product_id,acquisition_id),
  FOREIGN KEY(tenant_id,subscription_id,product_id,customer_id)
    REFERENCES fmcc_billing_subscription(tenant_id,id,product_id,customer_id)
);
--> statement-breakpoint
CREATE TABLE fmcc_nfcore_cakto_inbox (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id text NOT NULL,
  product_id uuid NOT NULL,
  subscription_id uuid NOT NULL REFERENCES fmcc_nfcore_acquisition_link(subscription_id),
  payment_id uuid NOT NULL,
  source_event text NOT NULL CHECK(source_event IN ('purchase_approved','subscription_renewed','subscription_late_recovered','refund','chargeback','subscription_canceled','subscription_late','subscription_renewal_refused')),
  observation jsonb NOT NULL,
  fingerprint text NOT NULL CHECK(fingerprint ~ '^[0-9a-f]{64}$'),
  status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','processing','retry','applied','ignored','blocked')),
  attempts integer NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 12),
  available_at timestamptz NOT NULL DEFAULT now(),
  lease_until timestamptz,
  claim_token uuid,
  last_error_code text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(tenant_id,product_id,subscription_id,payment_id,source_event),
  FOREIGN KEY(tenant_id,product_id) REFERENCES fmcc_product_definition(tenant_id,id)
);
--> statement-breakpoint
CREATE INDEX fmcc_nfcore_cakto_inbox_ready_idx ON fmcc_nfcore_cakto_inbox(tenant_id,product_id,status,available_at,created_at);
--> statement-breakpoint
CREATE TABLE fmcc_nfcore_event_outbox (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id text NOT NULL,
  product_id uuid NOT NULL,
  subscription_id uuid NOT NULL REFERENCES fmcc_nfcore_acquisition_link(subscription_id),
  event_id text NOT NULL CHECK(event_id ~ '^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$'),
  event_type text NOT NULL CHECK(event_type IN ('sale_confirmed','subscription_renewed','subscription_payment_late','subscription_recovered','subscription_canceled','refund_confirmed','chargeback_confirmed','subscription_plan_changed')),
  envelope jsonb NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','processing','retry','delivered','blocked')),
  attempts integer NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 12),
  available_at timestamptz NOT NULL DEFAULT now(),
  lease_until timestamptz,
  claim_token uuid,
  last_http_status integer,
  last_error_code text,
  delivered_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(tenant_id,product_id,event_id),
  FOREIGN KEY(tenant_id,product_id) REFERENCES fmcc_product_definition(tenant_id,id)
);
--> statement-breakpoint
CREATE INDEX fmcc_nfcore_event_outbox_order_idx ON fmcc_nfcore_event_outbox(tenant_id,product_id,subscription_id,created_at,id);
