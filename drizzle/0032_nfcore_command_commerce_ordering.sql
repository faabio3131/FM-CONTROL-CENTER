-- NFCore via FM Command: Codex P1 fixes on #251 (25/12/2026).
-- 1) One payment, one fact: Cakto observations are deduplicated by the provider's
--    normalized event key (pay:/late:/refund:/cancel: + order id), not by the
--    source event name, so subscription_renewed and subscription_late_recovered
--    for the same order never become two paid cycles.
-- 2) Delivery order is a per-subscription sequence assigned under the
--    acquisition-link row lock, never the transaction-start created_at.
ALTER TABLE fmcc_nfcore_cakto_inbox ADD COLUMN event_key text;
--> statement-breakpoint
UPDATE fmcc_nfcore_cakto_inbox SET event_key = CASE
  WHEN source_event IN ('purchase_approved','subscription_renewed','subscription_late_recovered') THEN 'pay:'
  WHEN source_event IN ('subscription_late','subscription_renewal_refused') THEN 'late:'
  WHEN source_event IN ('refund','chargeback') THEN 'refund:'
  ELSE 'cancel:' END || payment_id::text;
--> statement-breakpoint
ALTER TABLE fmcc_nfcore_cakto_inbox ALTER COLUMN event_key SET NOT NULL;
--> statement-breakpoint
ALTER TABLE fmcc_nfcore_cakto_inbox ADD CONSTRAINT fmcc_nfcore_cakto_inbox_event_key_ck
  CHECK (event_key ~ '^(pay|late|refund|cancel):[A-Za-z0-9_-]{6,128}$');
--> statement-breakpoint
DO $$
DECLARE previous text;
BEGIN
  FOR previous IN SELECT conname FROM pg_constraint
    WHERE conrelid = 'fmcc_nfcore_cakto_inbox'::regclass AND contype = 'u'
  LOOP
    EXECUTE format('ALTER TABLE fmcc_nfcore_cakto_inbox DROP CONSTRAINT %I', previous);
  END LOOP;
END $$;
--> statement-breakpoint
ALTER TABLE fmcc_nfcore_cakto_inbox ADD CONSTRAINT fmcc_nfcore_cakto_inbox_event_key_uq
  UNIQUE (tenant_id, product_id, subscription_id, event_key);
--> statement-breakpoint
ALTER TABLE fmcc_nfcore_acquisition_link ADD COLUMN next_event_seq bigint NOT NULL DEFAULT 0
  CHECK (next_event_seq >= 0);
--> statement-breakpoint
ALTER TABLE fmcc_nfcore_event_outbox ADD COLUMN seq bigint;
--> statement-breakpoint
UPDATE fmcc_nfcore_event_outbox o SET seq = r.n FROM (
  SELECT id, row_number() OVER (PARTITION BY subscription_id ORDER BY created_at, id) AS n
  FROM fmcc_nfcore_event_outbox) r WHERE o.id = r.id;
--> statement-breakpoint
UPDATE fmcc_nfcore_acquisition_link l SET next_event_seq = COALESCE(
  (SELECT max(o.seq) FROM fmcc_nfcore_event_outbox o WHERE o.subscription_id = l.subscription_id), 0);
--> statement-breakpoint
ALTER TABLE fmcc_nfcore_event_outbox ALTER COLUMN seq SET NOT NULL;
--> statement-breakpoint
ALTER TABLE fmcc_nfcore_event_outbox ADD CONSTRAINT fmcc_nfcore_event_outbox_seq_ck CHECK (seq > 0);
--> statement-breakpoint
ALTER TABLE fmcc_nfcore_event_outbox ADD CONSTRAINT fmcc_nfcore_event_outbox_seq_uq UNIQUE (subscription_id, seq);
--> statement-breakpoint
DROP INDEX fmcc_nfcore_event_outbox_order_idx;
--> statement-breakpoint
CREATE INDEX fmcc_nfcore_event_outbox_order_idx ON fmcc_nfcore_event_outbox(tenant_id,product_id,subscription_id,seq);
