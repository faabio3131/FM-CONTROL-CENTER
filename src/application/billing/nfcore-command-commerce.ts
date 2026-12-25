import { createHash, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { pool as defaultPool } from "@/infrastructure/db/client";
import { CaktoPaymentProvider } from "@/infrastructure/subscription/cakto-payment-provider";
import { WebhookRejectedError, type PaymentEvent } from "@/domain/billing/cakto-payment-provider-contract";
import { requirePermission, type TenantContext } from "@/domain/security/tenant-context";
import {
  deliveryOutcome, nfcoreCaktoProviderEnv, nfcoreCommerceConfig, NfcoreCommerceError, nfcoreEnvelope,
  nfcoreSignatureHeader, nfcoreTransition, retryDelaySeconds, verifyCheckoutHandoff,
  type NfcoreCommerceConfig, type NfcoreOffer,
} from "@/domain/billing/nfcore-command-commerce";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SOURCE_EVENTS = new Set(["purchase_approved", "subscription_renewed", "subscription_late_recovered",
  "refund", "chargeback", "subscription_canceled", "subscription_late", "subscription_renewal_refused"]);
const MAX_ATTEMPTS = 12;
const EVENT_KEY = /^(pay|late|refund|cancel):[A-Za-z0-9_-]{6,128}$/;
const PAYMENT_SUCCESS = new Set(["purchase_approved", "subscription_renewed", "subscription_late_recovered"]);
/** Thrown inside the effect transaction when this worker no longer owns the inbox claim. */
class ClaimLost extends Error {}
type Link = { subscription_id: string; customer_id: string; acquisition_id: string; plan_code: string;
  nfcore_plan_id: string; nfcore_price_id: string; cakto_offer_id: string; opened: boolean;
  last_invoice_ref: string | null; next_event_seq: string; pending_plan_code: string | null; pending_nfcore_plan_id: string | null;
  pending_nfcore_price_id: string | null; pending_cakto_offer_id: string | null };
type InboxJob = { id: string; subscription_id: string; payment_id: string; source_event: string; event_key: string;
  observation: Omit<PaymentEvent, "occurredAt"> & { occurredAt: string }; attempts: number; claim_token: string };
type OutboxJob = { id: string; envelope: Record<string, unknown>; attempts: number; claim_token: string };
export type WorkerResult = "idle" | "applied" | "delivered" | "ignored" | "retry" | "blocked";

/**
 * FM Command is the only NFCore sales channel (owner decision 25/12/2026):
 * signed NFCore hand-off → canonical Command customer/subscription → Cakto
 * checkout with sck=subscription → HMAC webhook → authenticated Cakto readback
 * → ordered, signed NFCore commercial event. Cancellation, refund and
 * chargeback revoke access and emission on the NFCore side (not only AI quota).
 */
export class NfcoreCommandCommerce {
  readonly config: NfcoreCommerceConfig;
  constructor(private readonly env: Record<string, string | undefined> = process.env,
    private readonly db: Pool = defaultPool, private readonly now: () => Date = () => new Date()) {
    this.config = nfcoreCommerceConfig(env);
  }

  private provider() { return new CaktoPaymentProvider(nfcoreCaktoProviderEnv(this.config, this.env), this.now); }

  private async tx<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.db.connect();
    try {
      await client.query("BEGIN");
      const result = await work(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally { client.release(); }
  }

  /** Canonical FM catalog must carry the exact plan price the Cakto offer charges. */
  private async requireCanonicalPlan(client: PoolClient, offer: NfcoreOffer) {
    const plan = await client.query(`SELECT 1 FROM fmcc_billing_product_plan WHERE tenant_id=$1 AND product_id=$2
      AND plan_code=$3 AND status='active' AND interval=$4 AND amount_minor=$5 AND currency='BRL'`,
      [this.config.tenantId, this.config.productId, offer.planCode,
        offer.interval === "month" ? "monthly" : "yearly", offer.amountMinor]);
    if (plan.rowCount !== 1) throw new NfcoreCommerceError("nfcore.canonical_plan_unavailable");
  }

  /** Idempotent per NFCore acquisition: the same hand-off always reaches the same subscription. */
  async startCheckout(query: URLSearchParams): Promise<string> {
    const { acquisitionId, offer } = verifyCheckoutHandoff(this.config, query, this.now());
    const subscriptionId = await this.tx(async client => {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",
        [JSON.stringify(["nfcore.checkout.v1", this.config.tenantId, this.config.productId, acquisitionId])]);
      await this.requireCanonicalPlan(client, offer);
      const existing = await client.query<Link>(`SELECT * FROM fmcc_nfcore_acquisition_link
        WHERE tenant_id=$1 AND product_id=$2 AND acquisition_id=$3`,
        [this.config.tenantId, this.config.productId, acquisitionId]);
      if (existing.rows[0]) {
        const link = existing.rows[0];
        if (link.nfcore_plan_id !== offer.nfcorePlanId || link.nfcore_price_id !== offer.nfcorePriceId || link.opened)
          throw new NfcoreCommerceError("nfcore.acquisition_already_bound");
        return link.subscription_id;
      }
      const customer = await client.query<{ id: string }>(`INSERT INTO fmcc_billing_customer(tenant_id,external_customer_id)
        VALUES($1,$2) ON CONFLICT(tenant_id,external_customer_id) DO UPDATE SET external_customer_id=EXCLUDED.external_customer_id
        RETURNING id`, [this.config.tenantId, "nfcore-acq:" + acquisitionId]);
      const subscription = await client.query<{ id: string }>(`INSERT INTO fmcc_billing_subscription
        (tenant_id,product_id,customer_id,plan_code,status) VALUES($1,$2,$3,$4,'pending') RETURNING id`,
        [this.config.tenantId, this.config.productId, customer.rows[0].id, offer.planCode]);
      await client.query(`INSERT INTO fmcc_nfcore_acquisition_link(subscription_id,tenant_id,product_id,customer_id,
        acquisition_id,plan_code,nfcore_plan_id,nfcore_price_id,cakto_offer_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [subscription.rows[0].id, this.config.tenantId, this.config.productId, customer.rows[0].id, acquisitionId,
          offer.planCode, offer.nfcorePlanId, offer.nfcorePriceId, offer.offerId]);
      return subscription.rows[0].id;
    });
    const url = new URL(offer.checkoutUrl);
    url.searchParams.set("sck", subscriptionId);
    return url.toString();
  }

  /** Durable observation only; no payment effect before the authenticated readback. */
  async acceptWebhook(headers: Headers, raw: string): Promise<"queued" | "ignored" | "duplicate"> {
    const event = this.provider().verifyWebhook(headers, raw);
    if (!event || event.offerInterval === "one_time") return "ignored";
    const source = String((JSON.parse(raw) as { event?: unknown }).event ?? "");
    if (!SOURCE_EVENTS.has(source)) return "ignored";
    if (!event.paymentRef || !UUID.test(event.paymentRef) || !UUID.test(event.subscriptionRef)
      || !EVENT_KEY.test(event.eventId))
      throw new WebhookRejectedError("webhook.body_invalid");
    // One fact per order: the provider's normalized key (pay:/late:/refund:/cancel: + order),
    // so two payment-success notices for one order can never become two paid cycles.
    const result = await this.db.query(`INSERT INTO fmcc_nfcore_cakto_inbox
      (tenant_id,product_id,subscription_id,payment_id,source_event,event_key,observation,fingerprint)
      SELECT $1,$2,l.subscription_id,$4,$5,$6,$7,$8 FROM fmcc_nfcore_acquisition_link l
      WHERE l.tenant_id=$1 AND l.product_id=$2 AND l.subscription_id=$3
      ON CONFLICT ON CONSTRAINT fmcc_nfcore_cakto_inbox_event_key_uq DO NOTHING RETURNING id`,
      [this.config.tenantId, this.config.productId, event.subscriptionRef, event.paymentRef, source, event.eventId,
        JSON.stringify(event), createHash("sha256").update(raw).digest("hex")]);
    if (result.rowCount === 1) return "queued";
    if (source === "purchase_approved") {
      // The same paid order seen first as a renewal of a subscription that is not open yet:
      // the opening sale is the stronger fact for that one payment, so it takes the row over.
      const upgraded = await this.db.query(`UPDATE fmcc_nfcore_cakto_inbox i SET source_event='purchase_approved',
        observation=$5,updated_at=now() FROM fmcc_nfcore_acquisition_link l
        WHERE i.tenant_id=$1 AND i.product_id=$2 AND i.subscription_id=$3 AND i.event_key=$4
          AND i.source_event IN ('subscription_renewed','subscription_late_recovered')
          AND i.status IN ('pending','retry','processing')
          AND l.subscription_id=i.subscription_id AND NOT l.opened RETURNING i.id`,
        [this.config.tenantId, this.config.productId, event.subscriptionRef, event.eventId, JSON.stringify(event)]);
      if (upgraded.rowCount === 1) return "queued";
    }
    const known = await this.db.query(`SELECT 1 FROM fmcc_nfcore_acquisition_link WHERE tenant_id=$1 AND product_id=$2
      AND subscription_id=$3`, [this.config.tenantId, this.config.productId, event.subscriptionRef]);
    return known.rowCount ? "duplicate" : "ignored";
  }

  private async settleInbox(id: string, claim: string, status: string, code: string | null, attempts: number) {
    await this.db.query(`UPDATE fmcc_nfcore_cakto_inbox SET status=$3,last_error_code=$4,lease_until=NULL,
      claim_token=NULL,available_at=now()+($5::int*interval '1 second'),updated_at=now() WHERE id=$1 AND claim_token=$2`,
      [id, claim, status, code, status === "retry" ? retryDelaySeconds(attempts) : 0]);
  }

  /** One authenticated Cakto observation → at most one ordered NFCore event. */
  async processInboxOne(transport: typeof fetch = fetch): Promise<WorkerResult> {
    const exhausted = await this.db.query(`UPDATE fmcc_nfcore_cakto_inbox SET status='blocked',lease_until=NULL,
      claim_token=NULL,last_error_code='nfcore.inbox_attempts_exhausted',updated_at=now()
      WHERE tenant_id=$1 AND product_id=$2 AND attempts>=$3 AND
      (status IN ('pending','retry') OR (status='processing' AND lease_until<=now()))`,
      [this.config.tenantId, this.config.productId, MAX_ATTEMPTS]);
    if (exhausted.rowCount) return "blocked";
    const claim = await this.db.query<InboxJob>(`UPDATE fmcc_nfcore_cakto_inbox SET status='processing',
      attempts=attempts+1,claim_token=$3,lease_until=now()+interval '90 seconds',updated_at=now()
      WHERE id=(SELECT q.id FROM fmcc_nfcore_cakto_inbox q WHERE q.tenant_id=$1 AND q.product_id=$2 AND q.attempts<$4
        AND ((q.status IN ('pending','retry') AND q.available_at<=now()) OR (q.status='processing' AND q.lease_until<now()))
        ORDER BY q.created_at,q.id LIMIT 1 FOR UPDATE SKIP LOCKED)
      RETURNING id,subscription_id,payment_id,source_event,event_key,observation,attempts,claim_token`,
      [this.config.tenantId, this.config.productId, randomUUID(), MAX_ATTEMPTS]);
    const job = claim.rows[0];
    if (!job) return "idle";
    let confirmed: Awaited<ReturnType<CaktoPaymentProvider["confirmFinancialEvent"]>>;
    try {
      const observation = { ...job.observation, occurredAt: new Date(job.observation.occurredAt) };
      confirmed = await this.provider().confirmFinancialEvent(observation, job.source_event, transport);
    } catch (error) {
      const code = error instanceof Error ? error.message : "cakto.readback_unavailable";
      const terminal = /^cakto\.readback_(binding_invalid|timestamp_invalid)$/.test(code);
      await this.settleInbox(job.id, job.claim_token, terminal ? "blocked" : "retry", code, job.attempts);
      return terminal ? "blocked" : "retry";
    }
    if (!confirmed) { await this.settleInbox(job.id, job.claim_token, "ignored", "cakto.readback_reversed", job.attempts); return "ignored"; }
    if (confirmed.requiresFinancialReview) {
      await this.settleInbox(job.id, job.claim_token, "blocked", "cakto.readback_requires_review", job.attempts);
      return "blocked";
    }
    const verified = confirmed.event;
    try {
      const outcome = await this.tx(async client => {
        // Fencing: lock this inbox row and prove the claim is still ours before any effect.
        // A worker whose lease expired and was reclaimed (or settled) writes nothing.
        const owned = await client.query(`SELECT 1 FROM fmcc_nfcore_cakto_inbox WHERE id=$1 AND claim_token=$2
          AND status='processing' FOR UPDATE`, [job.id, job.claim_token]);
        if (owned.rowCount !== 1) throw new ClaimLost();
        const linkRow = await client.query<Link>(`SELECT * FROM fmcc_nfcore_acquisition_link WHERE tenant_id=$1
          AND product_id=$2 AND subscription_id=$3 FOR UPDATE`,
          [this.config.tenantId, this.config.productId, job.subscription_id]);
        const link = linkRow.rows[0];
        if (!link) throw new NfcoreCommerceError("nfcore.link_missing");
        const role = verified.offerId === link.cakto_offer_id ? "current" as const
          : verified.offerId !== undefined && verified.offerId === link.pending_cakto_offer_id ? "pending" as const
          : "other" as const;
        const transition = nfcoreTransition(job.source_event, link.opened, role);
        if (transition === "wait") return "wait" as const;
        if (transition === "ignore") {
          const settled = await client.query(`UPDATE fmcc_nfcore_cakto_inbox SET status='ignored',
            last_error_code='nfcore.superseded_offer',lease_until=NULL,claim_token=NULL,updated_at=now()
            WHERE id=$1 AND claim_token=$2`, [job.id, job.claim_token]);
          if (settled.rowCount !== 1) throw new ClaimLost();
          return "ignored" as const;
        }
        const planId = transition.planChange ? link.pending_nfcore_plan_id! : link.nfcore_plan_id;
        const priceId = transition.planChange ? link.pending_nfcore_price_id! : link.nfcore_price_id;
        const envelope = nfcoreEnvelope(this.config, {
          eventId: `cakto-${job.event_key}`, eventType: transition.eventType,
          occurredAt: verified.occurredAt, customerId: link.customer_id, subscriptionId: link.subscription_id,
          invoiceRef: job.payment_id, acquisitionId: link.acquisition_id, planId, priceId,
        });
        // Delivery order = this sequence, assigned while the link row lock is held.
        const sequence = await client.query<{ next_event_seq: string }>(`UPDATE fmcc_nfcore_acquisition_link
          SET next_event_seq=next_event_seq+1 WHERE subscription_id=$1 RETURNING next_event_seq`, [link.subscription_id]);
        const inserted = await client.query(`INSERT INTO fmcc_nfcore_event_outbox(tenant_id,product_id,subscription_id,seq,
          event_id,event_type,envelope) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(tenant_id,product_id,event_id) DO NOTHING`,
          [this.config.tenantId, this.config.productId, link.subscription_id, sequence.rows[0].next_event_seq,
            envelope.event_id, envelope.event_type, JSON.stringify(envelope)]);
        if (inserted.rowCount !== 1) {
          // The same fact was already queued: settle without a second effect.
          const settled = await client.query(`UPDATE fmcc_nfcore_cakto_inbox SET status='applied',last_error_code=NULL,
            lease_until=NULL,claim_token=NULL,updated_at=now() WHERE id=$1 AND claim_token=$2`, [job.id, job.claim_token]);
          if (settled.rowCount !== 1) throw new ClaimLost();
          return "applied" as const;
        }
        if (transition.planChange) {
          await client.query(`UPDATE fmcc_nfcore_acquisition_link SET plan_code=pending_plan_code,
            nfcore_plan_id=pending_nfcore_plan_id,nfcore_price_id=pending_nfcore_price_id,cakto_offer_id=pending_cakto_offer_id,
            pending_plan_code=NULL,pending_nfcore_plan_id=NULL,pending_nfcore_price_id=NULL,pending_cakto_offer_id=NULL,
            last_invoice_ref=$2::uuid,updated_at=now() WHERE subscription_id=$1`, [link.subscription_id, job.payment_id]);
          await client.query(`UPDATE fmcc_billing_subscription SET plan_code=$4 WHERE tenant_id=$1 AND product_id=$2 AND id=$3`,
            [this.config.tenantId, this.config.productId, link.subscription_id, link.pending_plan_code]);
        } else {
          await client.query(`UPDATE fmcc_nfcore_acquisition_link SET opened=opened OR $2::boolean,
            last_invoice_ref=CASE WHEN $3::boolean THEN $4::uuid ELSE last_invoice_ref END,updated_at=now() WHERE subscription_id=$1`,
            [link.subscription_id, transition.opening, transition.paid, job.payment_id]);
        }
        await client.query(`UPDATE fmcc_billing_subscription SET status=$4 WHERE tenant_id=$1 AND product_id=$2 AND id=$3
          AND status<>'cancelled'`, [this.config.tenantId, this.config.productId, link.subscription_id,
          transition.subscriptionStatus]);
        const applied = await client.query(`UPDATE fmcc_nfcore_cakto_inbox SET status='applied',last_error_code=NULL,
          lease_until=NULL,claim_token=NULL,updated_at=now() WHERE id=$1 AND claim_token=$2`, [job.id, job.claim_token]);
        if (applied.rowCount !== 1) throw new ClaimLost();
        return "applied" as const;
      });
      if (outcome === "ignored") return "ignored";
      if (outcome === "wait") {
        await this.settleInbox(job.id, job.claim_token, "retry", "nfcore.opening_pending", job.attempts);
        return "retry";
      }
      return outcome;
    } catch (error) {
      if (error instanceof ClaimLost) return "ignored"; // another worker owns this job now
      const code = error instanceof NfcoreCommerceError ? error.code : "nfcore.inbox_unavailable";
      const blocked = error instanceof NfcoreCommerceError;
      await this.settleInbox(job.id, job.claim_token, blocked ? "blocked" : "retry", code, job.attempts);
      return blocked ? "blocked" : "retry";
    }
  }

  /** Delivers the oldest undelivered event of one subscription; a blocked event holds the rest. */
  async deliverOutboxOne(transport: typeof fetch = fetch): Promise<WorkerResult> {
    const exhausted = await this.db.query(`UPDATE fmcc_nfcore_event_outbox SET status='blocked',lease_until=NULL,
      claim_token=NULL,last_error_code='nfcore.delivery_attempts_exhausted',updated_at=now()
      WHERE tenant_id=$1 AND product_id=$2 AND attempts>=$3 AND
      (status IN ('pending','retry') OR (status='processing' AND lease_until<=now()))`,
      [this.config.tenantId, this.config.productId, MAX_ATTEMPTS]);
    if (exhausted.rowCount) return "blocked";
    const claim = await this.db.query<OutboxJob>(`UPDATE fmcc_nfcore_event_outbox SET status='processing',
      attempts=attempts+1,claim_token=$3,lease_until=now()+interval '60 seconds',updated_at=now()
      WHERE id=(SELECT o.id FROM fmcc_nfcore_event_outbox o WHERE o.tenant_id=$1 AND o.product_id=$2 AND o.attempts<$4
        AND ((o.status IN ('pending','retry') AND o.available_at<=now()) OR (o.status='processing' AND o.lease_until<now()))
        AND NOT EXISTS (SELECT 1 FROM fmcc_nfcore_event_outbox p WHERE p.tenant_id=o.tenant_id AND p.product_id=o.product_id
          AND p.subscription_id=o.subscription_id AND p.status<>'delivered' AND p.seq<o.seq)
        ORDER BY o.created_at,o.id LIMIT 1 FOR UPDATE SKIP LOCKED)
      RETURNING id,envelope,attempts,claim_token`,
      [this.config.tenantId, this.config.productId, randomUUID(), MAX_ATTEMPTS]);
    const job = claim.rows[0];
    if (!job) return "idle";
    const body = JSON.stringify(job.envelope);
    let httpStatus: number | null = null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);
    try {
      const response = await transport(this.config.eventsUrl, { method: "POST", redirect: "error", cache: "no-store",
        signal: controller.signal, headers: { "content-type": "application/json",
          "x-nfcore-signature": nfcoreSignatureHeader(this.config, body, this.now()) }, body });
      httpStatus = response.status;
      await response.body?.cancel().catch(() => undefined);
    } catch { httpStatus = null; } finally { clearTimeout(timer); }
    const outcome = deliveryOutcome(httpStatus);
    await this.db.query(`UPDATE fmcc_nfcore_event_outbox SET status=$3::text,last_http_status=$4,
      last_error_code=CASE WHEN $3::text='delivered' THEN NULL ELSE $5 END,
      delivered_at=CASE WHEN $3::text='delivered' THEN now() ELSE delivered_at END,lease_until=NULL,claim_token=NULL,
      available_at=now()+($6::int*interval '1 second'),updated_at=now() WHERE id=$1 AND claim_token=$2`,
      [job.id, job.claim_token, outcome.status, httpStatus, outcome.code,
        outcome.status === "retry" ? retryDelaySeconds(job.attempts) : 0]);
    return outcome.status;
  }

  /** FM-approved plan change: returns the Cakto checkout of the target offer for this same
   * subscription. NFCore switches plan and quotas only when that payment is confirmed. */
  async requestPlanChange(context: TenantContext, input: { subscriptionId: string; targetPlanId: string; targetPriceId: string }) {
    if (context.tenantId !== this.config.tenantId || (context.role !== "owner" && context.role !== "admin"))
      throw new NfcoreCommerceError("nfcore.admin_required");
    requirePermission(context, "billing:write");
    if (!UUID.test(input.subscriptionId)) throw new NfcoreCommerceError("nfcore.input_invalid");
    const targets = this.config.offers.filter(o => o.nfcorePlanId === input.targetPlanId && o.nfcorePriceId === input.targetPriceId);
    if (targets.length !== 1) throw new NfcoreCommerceError("nfcore.offer_not_configured");
    const target = targets[0];
    const subscriptionId = await this.tx(async client => {
      await this.requireCanonicalPlan(client, target);
      const linkRow = await client.query<Link & { status: string }>(`SELECT l.*,s.status FROM fmcc_nfcore_acquisition_link l
        JOIN fmcc_billing_subscription s ON s.tenant_id=l.tenant_id AND s.id=l.subscription_id AND s.product_id=l.product_id
        WHERE l.tenant_id=$1 AND l.product_id=$2 AND l.subscription_id=$3 FOR UPDATE OF l,s`,
        [this.config.tenantId, this.config.productId, input.subscriptionId]);
      const link = linkRow.rows[0];
      if (!link || !link.opened || !["active", "past_due"].includes(link.status))
        throw new NfcoreCommerceError("nfcore.plan_change_not_allowed");
      if (link.cakto_offer_id === target.offerId) throw new NfcoreCommerceError("nfcore.plan_change_same_plan");
      await client.query(`UPDATE fmcc_nfcore_acquisition_link SET pending_plan_code=$2,pending_nfcore_plan_id=$3,
        pending_nfcore_price_id=$4,pending_cakto_offer_id=$5,updated_at=now() WHERE subscription_id=$1`,
        [link.subscription_id, target.planCode, target.nfcorePlanId, target.nfcorePriceId, target.offerId]);
      await client.query(`INSERT INTO fmcc_audit_event(tenant_id,actor_id,actor_type,action,resource_type,resource_id,result,
        correlation_id,metadata) VALUES($1,$2,'user','billing.nfcore.plan_change_requested','billing_subscription',$3,'success',$4,$5)`,
        [context.tenantId, context.userId, link.subscription_id, context.correlationId,
          JSON.stringify({ fromPlan: link.nfcore_plan_id, toPlan: target.nfcorePlanId, toPrice: target.nfcorePriceId })]);
      return link.subscription_id;
    });
    const url = new URL(target.checkoutUrl);
    url.searchParams.set("sck", subscriptionId);
    // The previous Cakto recurrence must be cancelled in Cakto once the new one is paid;
    // its later lifecycle notices are ignored, its refunds/chargebacks still revoke.
    return { subscriptionId, planId: target.nfcorePlanId, priceId: target.nfcorePriceId, checkoutUrl: url.toString() };
  }

  /** Publishes the configured NFCore offers as canonical FM plans; never rewrites a published price. */
  async publishPlans(context: TenantContext) {
    if (context.tenantId !== this.config.tenantId || (context.role !== "owner" && context.role !== "admin"))
      throw new NfcoreCommerceError("nfcore.admin_required");
    requirePermission(context, "billing:write");
    return this.tx(async client => {
      const result: { planCode: string; outcome: "created" | "unchanged" }[] = [];
      for (const offer of this.config.offers) {
        const interval = offer.interval === "month" ? "monthly" : "yearly";
        const inserted = await client.query(`INSERT INTO fmcc_billing_product_plan(tenant_id,product_id,plan_code,name,
          interval,amount_minor,status) VALUES($1,$2,$3,$4,$5,$6,'active')
          ON CONFLICT(tenant_id,product_id,plan_code) DO NOTHING RETURNING id`,
          [this.config.tenantId, this.config.productId, offer.planCode, "NFCore " + offer.nfcorePlanId, interval, offer.amountMinor]);
        if (inserted.rowCount === 1) { result.push({ planCode: offer.planCode, outcome: "created" }); continue; }
        const same = await client.query(`SELECT 1 FROM fmcc_billing_product_plan WHERE tenant_id=$1 AND product_id=$2
          AND plan_code=$3 AND interval=$4 AND amount_minor=$5 AND status='active'`,
          [this.config.tenantId, this.config.productId, offer.planCode, interval, offer.amountMinor]);
        if (same.rowCount !== 1) throw new NfcoreCommerceError("nfcore.published_plan_conflict");
        result.push({ planCode: offer.planCode, outcome: "unchanged" });
      }
      await client.query(`INSERT INTO fmcc_audit_event(tenant_id,actor_id,actor_type,action,resource_type,resource_id,result,
        correlation_id,metadata) VALUES($1,$2,'user','billing.nfcore.plans_publish','billing_product_plan',$3,'success',$4,$5)`,
        [context.tenantId, context.userId, this.config.productId, context.correlationId, JSON.stringify({ plans: result })]);
      return result;
    });
  }
}
