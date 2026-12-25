import { createHmac, randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { pool } from "@/infrastructure/db/client";
import { NfcoreCommandCommerce } from "@/application/billing/nfcore-command-commerce";
import { checkoutSignature } from "@/domain/billing/nfcore-command-commerce";
import type { TenantContext } from "@/domain/security/tenant-context";
import { checkoutSecret, eventsSecret, newAcquisition, nfcoreCommerceEnv } from "./fixtures/nfcore-commerce-fixture";

const enabled = process.env.FMCC_CAKTO_DB_CERTIFICATION === "1" && process.env.DATABASE_URL?.includes("fmcc_billing_ci");
const dbIt = enabled ? it : it.skip;
const tenant = "ci-nfcore-" + randomUUID().slice(0, 12);
const productId = randomUUID();
const env = nfcoreCommerceEnv({ FMCC_NFCORE_BILLING_TENANT_ID: tenant, FMCC_NFCORE_PRODUCT_ID: productId,
  FMCC_CAKTO_READ_CLIENT_ID: "ci-read-client", FMCC_CAKTO_READ_CLIENT_SECRET: "ci-only-read-secret" });
const owner: TenantContext = { tenantId: tenant, userId: "ci-owner", role: "owner", correlationId: "ci-nfcore" };
const amounts: Record<string, number> = { offer_nfc_starter: 97, offer_nfc_pro: 197 };

/** Independent CI-only Cakto API double: one Cakto recurrence per (sck, offer). */
function caktoApi() {
  const orders = new Map<string, Record<string, unknown>>();
  const subscriptions = new Map<string, Record<string, unknown>>();
  const recurrence = new Map<string, string>();
  const observe = (event: string, data: Record<string, unknown>) => {
    const offer = (data.offer as { id: string }).id;
    const key = `${data.sck}|${offer}`;
    if (!recurrence.has(key)) recurrence.set(key, randomUUID());
    const subId = recurrence.get(key)!;
    const now = new Date().toISOString();
    orders.set(String(data.id), { id: data.id, sck: data.sck, offer_type: "main", currency: "BRL",
      product: data.product, type: "subscription", amount: String(data.amount),
      status: event === "chargeback" ? "chargedback" : event === "refund" ? "refunded" : data.status,
      subscription: subId, checkoutUrl: "https://pay.cakto.com.br/" + offer,
      paidAt: now, createdAt: now, refundedAt: now, chargedbackAt: now });
    const current = subscriptions.get(subId);
    subscriptions.set(subId, { id: subId, parent_order: current?.parent_order ?? data.id, product: "prod_nfcore",
      offer, orders: [...((current?.orders as string[]) ?? []), data.id],
      status: event === "subscription_canceled" ? "canceled" :
        ["subscription_late", "subscription_renewal_refused"].includes(event) ? "late" : "active" });
  };
  const transport: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.origin !== "https://api.cakto.com.br") throw Error("fixture origin");
    if (url.pathname.endsWith("/token/")) return new Response(JSON.stringify({
      access_token: "ci-nfcore-readback-token-000000000", token_type: "Bearer", expires_in: 36000 }));
    if (init?.method !== "GET") throw Error("fixture method");
    const parts = url.pathname.split("/").filter(Boolean);
    const row = parts[1] === "orders" ? orders.get(parts[2]) : parts[1] === "subscriptions" ? subscriptions.get(parts[2]) : null;
    return row ? new Response(JSON.stringify(row)) : new Response("", { status: 404 });
  };
  return { observe, transport };
}

function webhook(api: ReturnType<typeof caktoApi>, event: string, sck: string, offer: string, id = randomUUID()) {
  const data = { id, sck, offer_type: "main", offer: { id: offer }, product: { id: "prod_nfcore" }, currency: "BRL",
    amount: amounts[offer], status: "paid", paidAt: new Date().toISOString(), createdAt: new Date().toISOString(),
    refundedAt: new Date().toISOString() };
  const raw = JSON.stringify({ event, data });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const headers = new Headers({ "x-cakto-timestamp": timestamp, "x-cakto-signature": "v1=" +
    createHmac("sha256", env.FMCC_NFCORE_CAKTO_WEBHOOK_SECRET).update(timestamp + ".").update(raw).digest("hex") });
  api.observe(event, data);
  return { headers, raw, id };
}

function handoff(acq: string, plan: string, price: string) {
  const exp = Math.floor(Date.now() / 1000) + 1800;
  return new URLSearchParams({ acq, plan, price, exp: String(exp), kid: "nfcore-command-checkout-v1",
    sig: checkoutSignature(checkoutSecret, "nfcore-command-checkout-v1", acq, plan, price, exp) });
}

function nfcore(status = 202) {
  const received: { body: Record<string, string>; signature: string }[] = [];
  const transport: typeof fetch = async (input, init) => {
    expect(String(input)).toBe(env.FMCC_NFCORE_EVENTS_URL);
    const body = String(init?.body);
    const signature = new Headers(init?.headers).get("x-nfcore-signature") ?? "";
    const [t, kid, v1] = signature.split(",").map(part => part.split("=")[1]);
    expect(kid).toBe("command-nfcore-v1");
    expect(v1).toBe(createHmac("sha256", eventsSecret).update(`${t}.${body}`).digest("hex"));
    received.push({ body: JSON.parse(body), signature });
    return new Response("{}", { status });
  };
  return { received, transport };
}

async function prepare() {
  await pool.query("INSERT INTO fmcc_product_definition(id,tenant_id,slug,name) VALUES($1,$2,$3,'NFCore CI')",
    [productId, tenant, "nfcore-ci-" + randomUUID().slice(0, 8)]);
}

describe("NFCore sold through FM Command + Cakto (real PostgreSQL)", () => {
  afterAll(async () => { if (enabled) await pool.end(); });

  dbIt("checkout, Cakto readback, ordered signed delivery, plan change and revocation", async () => {
    await prepare();
    const commerce = new NfcoreCommandCommerce(env, pool);
    const api = caktoApi();
    // Canonical FM plans come from the configured offers; republishing never rewrites a price.
    expect((await commerce.publishPlans(owner)).map(p => p.outcome)).toEqual(["created", "created"]);
    expect((await commerce.publishPlans(owner)).map(p => p.outcome)).toEqual(["unchanged", "unchanged"]);

    const acq = newAcquisition();
    const checkout = new URL(await commerce.startCheckout(handoff(acq, "pro", "pro-monthly")));
    expect(checkout.origin + checkout.pathname).toBe("https://pay.cakto.com.br/offer_nfc_pro");
    const sck = checkout.searchParams.get("sck")!;
    expect(new URL(await commerce.startCheckout(handoff(acq, "pro", "pro-monthly"))).searchParams.get("sck")).toBe(sck);
    await expect(commerce.startCheckout(handoff(acq, "starter", "starter-monthly"))).rejects.toThrow();

    // A renewal observed before the opening sale waits for it.
    const first = webhook(api, "purchase_approved", sck, "offer_nfc_pro");
    const early = webhook(api, "subscription_renewed", sck, "offer_nfc_pro");
    expect(await commerce.acceptWebhook(first.headers, first.raw)).toBe("queued");
    expect(await commerce.acceptWebhook(first.headers, first.raw)).toBe("duplicate");
    expect(await commerce.acceptWebhook(early.headers, early.raw)).toBe("queued");
    await pool.query("UPDATE fmcc_nfcore_cakto_inbox SET created_at=now()-interval '1 minute' WHERE payment_id=$1", [early.id]);
    expect(await commerce.processInboxOne(api.transport)).toBe("retry");
    expect(await commerce.processInboxOne(api.transport)).toBe("applied");
    await pool.query("UPDATE fmcc_nfcore_cakto_inbox SET available_at=now() WHERE payment_id=$1", [early.id]);
    expect(await commerce.processInboxOne(api.transport)).toBe("applied");

    const target = nfcore();
    expect(await commerce.deliverOutboxOne(target.transport)).toBe("delivered");
    expect(await commerce.deliverOutboxOne(target.transport)).toBe("delivered");
    expect(target.received.map(r => r.body.event_type)).toEqual(["sale_confirmed", "subscription_renewed"]);
    expect(target.received[0].body).toMatchObject({ acquisition_id: acq, plan_id: "pro", price_id: "pro-monthly",
      command_subscription_id: sck, command_invoice_id: first.id, product_id: "nfcore", environment: "production" });
    const status = async () => (await pool.query("SELECT status,plan_code FROM fmcc_billing_subscription WHERE id=$1", [sck])).rows[0];
    expect(await status()).toEqual({ status: "active", plan_code: "NFCORE_PRO" });

    // FM approves a downgrade; NFCore switches only after the target offer is paid.
    const change = await commerce.requestPlanChange(owner, { subscriptionId: sck, targetPlanId: "starter",
      targetPriceId: "starter-monthly" });
    expect(new URL(change.checkoutUrl).searchParams.get("sck")).toBe(sck);
    expect(await commerce.deliverOutboxOne(target.transport)).toBe("idle");
    const paidChange = webhook(api, "purchase_approved", sck, "offer_nfc_starter");
    expect(await commerce.acceptWebhook(paidChange.headers, paidChange.raw)).toBe("queued");
    expect(await commerce.processInboxOne(api.transport)).toBe("applied");
    expect(await commerce.deliverOutboxOne(target.transport)).toBe("delivered");
    expect(target.received[2].body).toMatchObject({ event_type: "subscription_plan_changed", plan_id: "starter",
      price_id: "starter-monthly", command_invoice_id: paidChange.id });
    expect(await status()).toEqual({ status: "active", plan_code: "NFCORE_STARTER" });

    // Cancelling the superseded Cakto recurrence does not revoke NFCore...
    const oldCancel = webhook(api, "subscription_canceled", sck, "offer_nfc_pro");
    expect(await commerce.acceptWebhook(oldCancel.headers, oldCancel.raw)).toBe("queued");
    expect(await commerce.processInboxOne(api.transport)).toBe("ignored");
    // ...but a chargeback revokes access and emission on NFCore, in order, signed.
    const chargeback = webhook(api, "chargeback", sck, "offer_nfc_starter", paidChange.id);
    expect(await commerce.acceptWebhook(chargeback.headers, chargeback.raw)).toBe("queued");
    expect(await commerce.processInboxOne(api.transport)).toBe("applied");
    const refusing = nfcore(409);
    expect(await commerce.deliverOutboxOne(refusing.transport)).toBe("blocked");
    expect(refusing.received[0].body.event_type).toBe("chargeback_confirmed");
    expect(await status()).toEqual({ status: "cancelled", plan_code: "NFCORE_STARTER" });
    const audit = await pool.query("SELECT action FROM fmcc_audit_event WHERE tenant_id=$1 ORDER BY occurred_at", [tenant]);
    expect(audit.rows.map(r => r.action)).toEqual(["billing.nfcore.plans_publish", "billing.nfcore.plans_publish",
      "billing.nfcore.plan_change_requested"]);
  });

  dbIt("one payment is one fact, effects are fenced by the claim and delivery follows the sequence", async () => {
    const commerce = new NfcoreCommandCommerce(env, pool);
    const api = caktoApi();
    const outbox = async (sub: string) => (await pool.query(`SELECT seq::int AS seq,event_type FROM fmcc_nfcore_event_outbox
      WHERE subscription_id=$1 ORDER BY seq`, [sub])).rows;

    // Codex P1: renewed + late_recovered for the same Cakto order are one paid cycle.
    const sck = new URL(await commerce.startCheckout(handoff(newAcquisition(), "pro", "pro-monthly"))).searchParams.get("sck")!;
    // The same order seen first as a renewal, then as the opening sale: the sale takes the row over.
    const opening = webhook(api, "subscription_renewed", sck, "offer_nfc_pro");
    expect(await commerce.acceptWebhook(opening.headers, opening.raw)).toBe("queued");
    const sale = webhook(api, "purchase_approved", sck, "offer_nfc_pro", opening.id);
    expect(await commerce.acceptWebhook(sale.headers, sale.raw)).toBe("queued");
    expect(await commerce.processInboxOne(api.transport)).toBe("applied");
    const renewal = webhook(api, "subscription_renewed", sck, "offer_nfc_pro");
    const recovered = webhook(api, "subscription_late_recovered", sck, "offer_nfc_pro", renewal.id);
    expect(await commerce.acceptWebhook(renewal.headers, renewal.raw)).toBe("queued");
    expect(await commerce.acceptWebhook(recovered.headers, recovered.raw)).toBe("duplicate");
    expect(await commerce.processInboxOne(api.transport)).toBe("applied");
    expect(await commerce.processInboxOne(api.transport)).toBe("idle");
    expect(await outbox(sck)).toEqual([{ seq: 1, event_type: "sale_confirmed" }, { seq: 2, event_type: "subscription_renewed" }]);

    // Codex P1: a worker whose claim was taken over during the Cakto readback writes nothing
    // (here a chargeback that would otherwise revoke).
    const late = webhook(api, "chargeback", sck, "offer_nfc_pro", renewal.id);
    expect(await commerce.acceptWebhook(late.headers, late.raw)).toBe("queued");
    let stolen = false;
    const stealing: typeof fetch = async (input, init) => {
      if (!stolen && init?.method === "GET") {
        stolen = true;
        await pool.query(`UPDATE fmcc_nfcore_cakto_inbox SET claim_token=gen_random_uuid(),
          lease_until=now()+interval '90 seconds' WHERE event_key='refund:'||$1`, [late.id]);
      }
      return api.transport(input, init);
    };
    expect(await commerce.processInboxOne(stealing)).toBe("ignored");
    expect(stolen).toBe(true);
    expect(await outbox(sck)).toHaveLength(2);
    expect((await pool.query("SELECT status FROM fmcc_nfcore_cakto_inbox WHERE event_key='refund:'||$1", [late.id])).rows[0].status)
      .toBe("processing");

    // Codex P1: delivery follows the sequence assigned under the link lock, not created_at.
    await pool.query(`UPDATE fmcc_nfcore_event_outbox SET created_at=now()-interval '1 hour'
      WHERE subscription_id=$1 AND seq=2`, [sck]);
    const target = nfcore();
    expect(await commerce.deliverOutboxOne(target.transport)).toBe("delivered");
    expect(await commerce.deliverOutboxOne(target.transport)).toBe("delivered");
    expect(target.received.map(r => r.body.event_type)).toEqual(["sale_confirmed", "subscription_renewed"]);
    expect(target.received[1].body.event_id).toBe("cakto-pay:" + renewal.id);
  });

  dbIt("refuses unsigned webhooks and unknown subscriptions without storing anything", async () => {
    const commerce = new NfcoreCommandCommerce(env, pool);
    const api = caktoApi();
    const unknown = webhook(api, "purchase_approved", randomUUID(), "offer_nfc_pro");
    expect(await commerce.acceptWebhook(unknown.headers, unknown.raw)).toBe("ignored");
    const forged = new Headers(unknown.headers);
    forged.set("x-cakto-signature", "v1=" + "0".repeat(64));
    await expect(commerce.acceptWebhook(forged, unknown.raw)).rejects.toThrow();
  });
});
