import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * NFCore sold only through FM Command + Cakto (owner decision, 25/12/2026).
 * Pure contract: configuration, the signed NFCore checkout hand-off, the
 * Cakto → NFCore event mapping and the signed NFCore commercial envelope.
 * Nothing here talks to a database, Cakto or NFCore.
 */
export type NfcoreOffer = {
  readonly offerId: string; readonly productId: string; readonly planCode: string;
  readonly amountMinor: number; readonly interval: "month" | "year"; readonly checkoutUrl: string;
  readonly nfcorePlanId: string; readonly nfcorePriceId: string;
};
export type NfcoreCommerceConfig = {
  readonly tenantId: string; readonly productId: string; readonly offers: readonly NfcoreOffer[];
  readonly caktoWebhookSecret: string;
  readonly checkoutKeyId: string; readonly checkoutSecret: Buffer;
  readonly eventsUrl: string; readonly eventsKeyId: string; readonly eventsSecret: Buffer;
  readonly environment: "production" | "staging";
};
export type NfcoreEventType = "sale_confirmed" | "subscription_renewed" | "subscription_payment_late" |
  "subscription_recovered" | "subscription_canceled" | "refund_confirmed" | "chargeback_confirmed" |
  "subscription_plan_changed";
export type NfcoreEnvelope = {
  readonly version: 1; readonly event_id: string; readonly event_type: NfcoreEventType;
  readonly occurred_at: string; readonly product_id: "nfcore"; readonly environment: string;
  readonly command_customer_id: string; readonly command_subscription_id: string;
  readonly command_invoice_id: string; readonly acquisition_id: string;
  readonly plan_id: string; readonly price_id: string;
};

export class NfcoreCommerceError extends Error {
  constructor(readonly code: string) { super(code); this.name = "NfcoreCommerceError"; }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const NFCORE_TOKEN = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/;
export const NFCORE_ACQUISITION = /^acq-[0-9a-f]{32}$/;
const PLAN_CODE = /^[A-Z][A-Z0-9_]{1,63}$/;
export const CHECKOUT_CONTEXT = "nfcore.command.checkout.v1";
export const DEFAULT_CHECKOUT_KEY_ID = "nfcore-command-checkout-v1";
/** NFCore issues a 30 minute hand-off; one minute of clock skew is tolerated. */
const MAX_HANDOFF_SECONDS = 31 * 60;

function secret(raw: string | undefined, code: string): Buffer {
  if (!raw || !/^[A-Za-z0-9+/]+={0,2}$/.test(raw)) throw new NfcoreCommerceError(code);
  const value = Buffer.from(raw, "base64");
  if (value.length < 32 || value.toString("base64").replace(/=+$/, "") !== raw.replace(/=+$/, ""))
    throw new NfcoreCommerceError(code);
  return value;
}

/** Fail closed: every NFCore commerce surface needs the complete, segregated configuration. */
export function nfcoreCommerceConfig(env: Record<string, string | undefined> = process.env): NfcoreCommerceConfig {
  const tenantId = env.FMCC_NFCORE_BILLING_TENANT_ID ?? "";
  const productId = env.FMCC_NFCORE_PRODUCT_ID ?? "";
  if (!/^[A-Za-z0-9._:-]{3,128}$/.test(tenantId) || !UUID.test(productId))
    throw new NfcoreCommerceError("nfcore.scope_missing");
  const caktoWebhookSecret = env.FMCC_NFCORE_CAKTO_WEBHOOK_SECRET ?? "";
  if (caktoWebhookSecret.length < 24) throw new NfcoreCommerceError("nfcore.cakto_webhook_secret_required");
  let parsed: unknown;
  try { parsed = JSON.parse(env.FMCC_NFCORE_CAKTO_CHECKOUTS_JSON ?? ""); }
  catch { throw new NfcoreCommerceError("nfcore.offers_invalid"); }
  if (!Array.isArray(parsed) || !parsed.length) throw new NfcoreCommerceError("nfcore.offers_invalid");
  const offers = parsed.map((item: unknown): NfcoreOffer => {
    const a = (item ?? {}) as Partial<NfcoreOffer>;
    if (typeof a.offerId !== "string" || !/^[A-Za-z0-9_-]{3,90}$/.test(a.offerId) ||
        typeof a.productId !== "string" || !/^[A-Za-z0-9_-]{3,90}$/.test(a.productId) ||
        typeof a.planCode !== "string" || !PLAN_CODE.test(a.planCode) ||
        !Number.isSafeInteger(a.amountMinor) || (a.amountMinor ?? 0) < 500 ||
        (a.interval !== "month" && a.interval !== "year") || typeof a.checkoutUrl !== "string" ||
        typeof a.nfcorePlanId !== "string" || !NFCORE_TOKEN.test(a.nfcorePlanId) ||
        typeof a.nfcorePriceId !== "string" || !NFCORE_TOKEN.test(a.nfcorePriceId))
      throw new NfcoreCommerceError("nfcore.offers_invalid");
    let url: URL;
    try { url = new URL(a.checkoutUrl); } catch { throw new NfcoreCommerceError("nfcore.offers_invalid"); }
    if (url.protocol !== "https:" || url.hostname !== "pay.cakto.com.br" || url.username ||
        url.password || url.searchParams.has("sck") || url.hash) throw new NfcoreCommerceError("nfcore.offers_invalid");
    return { offerId: a.offerId, productId: a.productId, planCode: a.planCode, amountMinor: a.amountMinor!,
      interval: a.interval, checkoutUrl: url.toString(), nfcorePlanId: a.nfcorePlanId, nfcorePriceId: a.nfcorePriceId };
  });
  const unique = (key: (o: NfcoreOffer) => string) => new Set(offers.map(key)).size === offers.length;
  if (!unique(o => o.offerId) || !unique(o => o.planCode) || !unique(o => o.nfcorePlanId + "|" + o.nfcorePriceId))
    throw new NfcoreCommerceError("nfcore.offers_duplicate");
  const checkoutKeyId = env.FMCC_NFCORE_CHECKOUT_KEY_ID || DEFAULT_CHECKOUT_KEY_ID;
  const eventsKeyId = env.FMCC_NFCORE_EVENTS_KEY_ID ?? "";
  if (!NFCORE_TOKEN.test(checkoutKeyId) || !NFCORE_TOKEN.test(eventsKeyId))
    throw new NfcoreCommerceError("nfcore.key_id_invalid");
  const checkoutSecret = secret(env.FMCC_NFCORE_CHECKOUT_SECRET_BASE64, "nfcore.checkout_secret_invalid");
  const eventsSecret = secret(env.FMCC_NFCORE_EVENTS_SECRET_BASE64, "nfcore.events_secret_invalid");
  // One credential, one purpose: never reuse the Cakto, checkout or event key elsewhere.
  if (checkoutSecret.equals(eventsSecret) || [caktoWebhookSecret, env.FMCC_CAKTO_WEBHOOK_SECRET]
      .some(other => other && (Buffer.from(other).equals(checkoutSecret) || Buffer.from(other).equals(eventsSecret))))
    throw new NfcoreCommerceError("nfcore.secrets_not_segregated");
  let events: URL;
  try { events = new URL(env.FMCC_NFCORE_EVENTS_URL ?? ""); } catch { throw new NfcoreCommerceError("nfcore.events_url_invalid"); }
  if (events.protocol !== "https:" || events.username || events.password || events.search || events.hash ||
      events.pathname !== "/v1/commercial/command/events") throw new NfcoreCommerceError("nfcore.events_url_invalid");
  const environment = env.FMCC_NFCORE_ENVIRONMENT;
  if (environment !== "production" && environment !== "staging") throw new NfcoreCommerceError("nfcore.environment_invalid");
  return { tenantId, productId, offers, caktoWebhookSecret, checkoutKeyId, checkoutSecret,
    eventsUrl: events.toString(), eventsKeyId, eventsSecret, environment };
}

/** Same canonical tuple NFCore signs in runtime/command_checkout.py. */
export function checkoutSignature(secretKey: Buffer, keyId: string, acquisition: string,
  planId: string, priceId: string, expires: number): string {
  return createHmac("sha256", secretKey)
    .update([CHECKOUT_CONTEXT, keyId, acquisition, planId, priceId, String(expires)].join("|"), "ascii")
    .digest("hex");
}

export type VerifiedHandoff = { readonly acquisitionId: string; readonly offer: NfcoreOffer };

/** A hand-off only proves NFCore issued it; NFCore still re-validates everything on the event. */
export function verifyCheckoutHandoff(config: NfcoreCommerceConfig, query: URLSearchParams, now: Date): VerifiedHandoff {
  const read = (name: string) => {
    const all = query.getAll(name);
    if (all.length !== 1) throw new NfcoreCommerceError("nfcore.handoff_invalid");
    return all[0];
  };
  const acquisitionId = read("acq"), planId = read("plan"), priceId = read("price");
  const exp = read("exp"), kid = read("kid"), sig = read("sig");
  if (!NFCORE_ACQUISITION.test(acquisitionId) || !NFCORE_TOKEN.test(planId) || !NFCORE_TOKEN.test(priceId) ||
      !/^\d{10}$/.test(exp) || kid !== config.checkoutKeyId || !/^[0-9a-f]{64}$/.test(sig))
    throw new NfcoreCommerceError("nfcore.handoff_invalid");
  const expected = checkoutSignature(config.checkoutSecret, kid, acquisitionId, planId, priceId, Number(exp));
  if (!timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) throw new NfcoreCommerceError("nfcore.handoff_invalid");
  const remaining = Number(exp) - Math.floor(now.getTime() / 1000);
  if (remaining <= 0 || remaining > MAX_HANDOFF_SECONDS) throw new NfcoreCommerceError("nfcore.handoff_expired");
  const offers = config.offers.filter(o => o.nfcorePlanId === planId && o.nfcorePriceId === priceId);
  if (offers.length !== 1) throw new NfcoreCommerceError("nfcore.offer_not_configured");
  return { acquisitionId, offer: offers[0] };
}

/** Cakto payment authority stays in CaktoPaymentProvider; this is only its NFCore-scoped env. */
export function nfcoreCaktoProviderEnv(config: NfcoreCommerceConfig,
  env: Record<string, string | undefined> = process.env): Record<string, string | undefined> {
  return {
    FMCC_CAKTO_WEBHOOK_SECRET: config.caktoWebhookSecret,
    FMCC_CAKTO_CHECKOUTS_JSON: JSON.stringify(config.offers.map(o => ({ offerId: o.offerId,
      productId: o.productId, planCode: o.planCode, amountMinor: o.amountMinor, interval: o.interval,
      checkoutUrl: o.checkoutUrl }))),
    FMCC_CAKTO_READ_CLIENT_ID: env.FMCC_CAKTO_READ_CLIENT_ID,
    FMCC_CAKTO_READ_CLIENT_SECRET: env.FMCC_CAKTO_READ_CLIENT_SECRET,
    FMCC_CAKTO_RECEIPT_CLIENT_ID: env.FMCC_CAKTO_RECEIPT_CLIENT_ID,
    FMCC_CAKTO_RECEIPT_CLIENT_SECRET: env.FMCC_CAKTO_RECEIPT_CLIENT_SECRET,
  };
}

export type NfcoreTransition = { readonly eventType: NfcoreEventType; readonly opening: boolean;
  readonly paid: boolean; readonly planChange: boolean;
  readonly subscriptionStatus: "active" | "past_due" | "cancelled" };
/** Which offer the Cakto order belongs to, relative to the Command subscription. */
export type OfferRole = "current" | "pending" | "other";

/**
 * Cakto source event → NFCore commercial fact.
 * "wait": the opening sale was not applied yet. "ignore": a lifecycle notice of a
 * Cakto subscription superseded by an FM plan change (its money facts still apply).
 */
export function nfcoreTransition(sourceEvent: string, opened: boolean, role: OfferRole):
  NfcoreTransition | "wait" | "ignore" {
  const fact = (eventType: NfcoreEventType, paid: boolean, subscriptionStatus: NfcoreTransition["subscriptionStatus"],
    extra: Partial<NfcoreTransition> = {}): NfcoreTransition =>
    ({ eventType, opening: false, paid, planChange: false, subscriptionStatus, ...extra });
  if (sourceEvent === "purchase_approved") {
    if (!opened) {
      if (role !== "current") throw new NfcoreCommerceError("nfcore.offer_mismatch");
      return fact("sale_confirmed", true, "active", { opening: true });
    }
    // Buyer paid the target offer of an FM-approved plan change.
    if (role === "pending") return fact("subscription_plan_changed", true, "active", { planChange: true });
    throw new NfcoreCommerceError("nfcore.unexpected_reopening");
  }
  if (!opened) return "wait";
  switch (sourceEvent) {
    case "refund": return fact("refund_confirmed", false, "cancelled");
    case "chargeback": return fact("chargeback_confirmed", false, "cancelled");
    case "subscription_renewed": case "subscription_late_recovered":
      if (role !== "current") throw new NfcoreCommerceError("nfcore.offer_mismatch");
      return fact(sourceEvent === "subscription_renewed" ? "subscription_renewed" : "subscription_recovered", true, "active");
    case "subscription_late": case "subscription_renewal_refused":
      return role === "current" ? fact("subscription_payment_late", false, "past_due") : "ignore";
    case "subscription_canceled":
      return role === "current" ? fact("subscription_canceled", false, "cancelled") : "ignore";
    default:
      throw new NfcoreCommerceError("nfcore.source_event_unsupported");
  }
}

export function nfcoreEnvelope(config: NfcoreCommerceConfig, input: {
  eventId: string; eventType: NfcoreEventType; occurredAt: Date; customerId: string; subscriptionId: string;
  invoiceRef: string; acquisitionId: string; planId: string; priceId: string;
}): NfcoreEnvelope {
  const envelope: NfcoreEnvelope = {
    version: 1, event_id: input.eventId, event_type: input.eventType,
    occurred_at: input.occurredAt.toISOString(), product_id: "nfcore",
    environment: config.environment, command_customer_id: "fmcc-cus-" + input.customerId,
    command_subscription_id: input.subscriptionId, command_invoice_id: input.invoiceRef,
    acquisition_id: input.acquisitionId, plan_id: input.planId, price_id: input.priceId,
  };
  for (const [key, value] of Object.entries(envelope))
    if (key !== "version" && key !== "occurred_at" && (typeof value !== "string" || !NFCORE_TOKEN.test(value)))
      throw new NfcoreCommerceError("nfcore.envelope_invalid");
  return envelope;
}

/** `X-NFCore-Signature` exactly as kordena_fiscal.security.s2s.WebhookSecurity verifies it. */
export function nfcoreSignatureHeader(config: NfcoreCommerceConfig, body: string, now: Date): string {
  const timestamp = Math.floor(now.getTime() / 1000);
  const digest = createHmac("sha256", config.eventsSecret).update(String(timestamp) + ".").update(body, "utf8").digest("hex");
  return `t=${timestamp},kid=${config.eventsKeyId},v1=${digest}`;
}

export type DeliveryOutcome = { readonly status: "delivered" | "retry" | "blocked"; readonly code: string };

/** NFCore answers 202/200 only after durable effects; 409 is a business refusal for review. */
export function deliveryOutcome(httpStatus: number | null): DeliveryOutcome {
  if (httpStatus === 200 || httpStatus === 202) return { status: "delivered", code: "nfcore.delivered" };
  if (httpStatus === 409) return { status: "blocked", code: "nfcore.event_rejected" };
  if (httpStatus === 400 || httpStatus === 401 || httpStatus === 413)
    return { status: "blocked", code: "nfcore.delivery_refused_" + httpStatus };
  return { status: "retry", code: httpStatus === null ? "nfcore.delivery_unreachable" : "nfcore.delivery_http_" + httpStatus };
}

export function retryDelaySeconds(attempts: number): number {
  return Math.min(3600, 30 * 2 ** Math.max(0, attempts - 1));
}
