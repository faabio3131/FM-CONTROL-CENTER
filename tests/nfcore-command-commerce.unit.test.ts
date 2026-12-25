import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  checkoutSignature, deliveryOutcome, nfcoreCaktoProviderEnv, nfcoreCommerceConfig, NfcoreCommerceError,
  nfcoreEnvelope, nfcoreSignatureHeader, nfcoreTransition, retryDelaySeconds, verifyCheckoutHandoff,
} from "@/domain/billing/nfcore-command-commerce";
import { checkoutSecret, eventsSecret, nfcoreCommerceEnv } from "./fixtures/nfcore-commerce-fixture";

const nfcoreEnv = nfcoreCommerceEnv();
const NOW = new Date("2026-12-25T12:00:00Z");
const acq = "acq-" + "a".repeat(32);

function handoff(overrides: Record<string, string> = {}, secret = checkoutSecret) {
  const exp = String(Math.floor(NOW.getTime() / 1000) + 1800);
  const base = { acq, plan: "pro", price: "pro-monthly", exp, kid: "nfcore-command-checkout-v1", ...overrides };
  const sig = checkoutSignature(secret, base.kid, base.acq, base.plan, base.price, Number(base.exp));
  return new URLSearchParams({ ...base, sig: overrides.sig ?? sig });
}

describe("NFCore commerce configuration", () => {
  it("parses the complete NFCore scope and refuses partial or shared secrets", () => {
    const config = nfcoreCommerceConfig(nfcoreEnv);
    expect(config.offers.map(o => o.nfcorePlanId)).toEqual(["starter", "pro"]);
    for (const broken of [
      { FMCC_NFCORE_PRODUCT_ID: "not-a-uuid" },
      { FMCC_NFCORE_CAKTO_WEBHOOK_SECRET: "short" },
      { FMCC_NFCORE_CHECKOUT_SECRET_BASE64: Buffer.alloc(8).toString("base64") },
      { FMCC_NFCORE_EVENTS_SECRET_BASE64: checkoutSecret.toString("base64") },
      { FMCC_NFCORE_EVENTS_URL: "https://api.nfcore.example.test/other" },
      { FMCC_NFCORE_EVENTS_URL: "http://api.nfcore.example.test/v1/commercial/command/events" },
      { FMCC_NFCORE_ENVIRONMENT: "dev" },
      { FMCC_NFCORE_CAKTO_CHECKOUTS_JSON: JSON.stringify([{ offerId: "offer_x" }]) },
    ]) expect(() => nfcoreCommerceConfig({ ...nfcoreEnv, ...broken })).toThrow(NfcoreCommerceError);
  });

  it("exposes only the Cakto offer fields to the shared Cakto provider", () => {
    const env = nfcoreCaktoProviderEnv(nfcoreCommerceConfig(nfcoreEnv), { FMCC_CAKTO_READ_CLIENT_ID: "r" });
    expect(env.FMCC_CAKTO_WEBHOOK_SECRET).toBe(nfcoreEnv.FMCC_NFCORE_CAKTO_WEBHOOK_SECRET);
    expect(JSON.parse(env.FMCC_CAKTO_CHECKOUTS_JSON!)[0]).not.toHaveProperty("nfcorePlanId");
    expect(env.FMCC_CAKTO_READ_CLIENT_ID).toBe("r");
  });
});

describe("signed NFCore checkout hand-off", () => {
  const config = nfcoreCommerceConfig(nfcoreEnv);
  it("accepts the exact NFCore-signed tuple and resolves its Cakto offer", () => {
    const verified = verifyCheckoutHandoff(config, handoff(), NOW);
    expect(verified.acquisitionId).toBe(acq);
    expect(verified.offer.offerId).toBe("offer_nfc_pro");
  });
  it("refuses forged, tampered, expired, long-lived and unknown hand-offs", () => {
    const tampered = handoff(); tampered.set("plan", "starter"); tampered.set("price", "starter-monthly");
    const doubled = handoff(); doubled.append("acq", acq);
    for (const query of [handoff({}, Buffer.alloc(32, 9)), tampered, doubled,
      handoff({ exp: String(Math.floor(NOW.getTime() / 1000) - 1) }),
      handoff({ exp: String(Math.floor(NOW.getTime() / 1000) + 7200) }),
      handoff({ kid: "other-key" }), handoff({ acq: "acq-1" }),
      handoff({ plan: "ghost", price: "ghost-monthly" })])
      expect(() => verifyCheckoutHandoff(config, query, NOW)).toThrow(NfcoreCommerceError);
  });
});

describe("Cakto → NFCore commercial facts", () => {
  it("opens once and revokes on cancellation, refund and chargeback", () => {
    const fact = (source: string, opened: boolean, role: "current" | "pending" | "other" = "current") => {
      const result = nfcoreTransition(source, opened, role);
      if (result === "wait" || result === "ignore") throw new Error(result);
      return result;
    };
    expect(fact("purchase_approved", false).eventType).toBe("sale_confirmed");
    expect(fact("purchase_approved", false).opening).toBe(true);
    expect(() => nfcoreTransition("purchase_approved", false, "other")).toThrow(NfcoreCommerceError);
    expect(() => nfcoreTransition("purchase_approved", true, "current")).toThrow(NfcoreCommerceError);
    expect(nfcoreTransition("subscription_renewed", false, "current")).toBe("wait");
    expect(fact("subscription_renewed", true).eventType).toBe("subscription_renewed");
    expect(fact("subscription_late_recovered", true).eventType).toBe("subscription_recovered");
    expect(fact("subscription_renewal_refused", true).subscriptionStatus).toBe("past_due");
    for (const [source, type] of [["refund", "refund_confirmed"], ["chargeback", "chargeback_confirmed"],
      ["subscription_canceled", "subscription_canceled"]] as const) {
      expect(fact(source, true).eventType).toBe(type);
      expect(fact(source, true).subscriptionStatus).toBe("cancelled");
    }
  });

  it("switches plan only on payment of the FM-approved target offer", () => {
    const changed = nfcoreTransition("purchase_approved", true, "pending");
    expect(changed).toMatchObject({ eventType: "subscription_plan_changed", planChange: true, paid: true });
    // Notices of the superseded Cakto recurrence are ignored; returned money still revokes.
    expect(nfcoreTransition("subscription_canceled", true, "other")).toBe("ignore");
    expect(nfcoreTransition("subscription_late", true, "other")).toBe("ignore");
    expect(nfcoreTransition("refund", true, "other")).toMatchObject({ eventType: "refund_confirmed" });
    expect(nfcoreTransition("chargeback", true, "other")).toMatchObject({ eventType: "chargeback_confirmed" });
    expect(() => nfcoreTransition("subscription_renewed", true, "other")).toThrow(NfcoreCommerceError);
  });

  it("builds the strict NFCore v1 envelope and the s2s signature NFCore verifies", () => {
    const config = nfcoreCommerceConfig(nfcoreEnv);
    const envelope = nfcoreEnvelope(config, { eventId: "cakto-1-purchase_approved", eventType: "sale_confirmed",
      occurredAt: NOW, customerId: "c1", subscriptionId: "s1", invoiceRef: "i1", acquisitionId: acq,
      planId: "pro", priceId: "pro-monthly" });
    expect(Object.keys(envelope).sort()).toEqual(["acquisition_id", "command_customer_id",
      "command_invoice_id", "command_subscription_id", "environment", "event_id", "event_type",
      "occurred_at", "plan_id", "price_id", "product_id", "version"]);
    expect(envelope.product_id).toBe("nfcore");
    const body = JSON.stringify(envelope);
    const header = nfcoreSignatureHeader(config, body, NOW);
    const t = Math.floor(NOW.getTime() / 1000);
    expect(header).toBe(`t=${t},kid=command-nfcore-v1,v1=` +
      createHmac("sha256", eventsSecret).update(`${t}.${body}`).digest("hex"));
    expect(() => nfcoreEnvelope(config, { ...{ eventId: "bad id", eventType: "sale_confirmed", occurredAt: NOW,
      customerId: "c1", subscriptionId: "s1", invoiceRef: "i1", acquisitionId: acq, planId: "pro",
      priceId: "pro-monthly" } })).toThrow(NfcoreCommerceError);
  });

  it("only treats NFCore's durable 200/202 as delivered", () => {
    expect(deliveryOutcome(202).status).toBe("delivered");
    expect(deliveryOutcome(200).status).toBe("delivered");
    expect(deliveryOutcome(409).status).toBe("blocked");
    expect(deliveryOutcome(401).status).toBe("blocked");
    expect(deliveryOutcome(503).status).toBe("retry");
    expect(deliveryOutcome(null).status).toBe("retry");
    expect(retryDelaySeconds(1)).toBe(30);
    expect(retryDelaySeconds(12)).toBe(3600);
  });
});
