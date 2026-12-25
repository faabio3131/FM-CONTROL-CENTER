import { randomUUID } from "node:crypto";

/** CI-only NFCore commerce configuration; never production values. */
export const checkoutSecret = Buffer.alloc(32, 1);
export const eventsSecret = Buffer.alloc(32, 2);
export function nfcoreCommerceEnv(overrides: Record<string, string> = {}): Record<string, string> {
  return {
    FMCC_NFCORE_BILLING_TENANT_ID: "fm-tenant-zero",
    FMCC_NFCORE_PRODUCT_ID: "4f0a3a52-7f7b-4c3c-9c51-2f8a0c6d1e10",
    FMCC_NFCORE_CAKTO_WEBHOOK_SECRET: "ci-nfcore-cakto-webhook-" + "w".repeat(24),
    FMCC_NFCORE_CAKTO_CHECKOUTS_JSON: JSON.stringify([
      { offerId: "offer_nfc_starter", productId: "prod_nfcore", planCode: "NFCORE_STARTER", amountMinor: 9700,
        interval: "month", checkoutUrl: "https://pay.cakto.com.br/offer_nfc_starter", nfcorePlanId: "starter",
        nfcorePriceId: "starter-monthly" },
      { offerId: "offer_nfc_pro", productId: "prod_nfcore", planCode: "NFCORE_PRO", amountMinor: 19700,
        interval: "month", checkoutUrl: "https://pay.cakto.com.br/offer_nfc_pro", nfcorePlanId: "pro",
        nfcorePriceId: "pro-monthly" },
    ]),
    FMCC_NFCORE_CHECKOUT_SECRET_BASE64: checkoutSecret.toString("base64"),
    FMCC_NFCORE_EVENTS_URL: "https://api.nfcore.example.test/v1/commercial/command/events",
    FMCC_NFCORE_EVENTS_KEY_ID: "command-nfcore-v1",
    FMCC_NFCORE_EVENTS_SECRET_BASE64: eventsSecret.toString("base64"),
    FMCC_NFCORE_ENVIRONMENT: "production",
    ...overrides,
  };
}
export const newAcquisition = () => "acq-" + randomUUID().replaceAll("-", "");
