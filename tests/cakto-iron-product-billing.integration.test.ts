import { createHmac, randomUUID } from "node:crypto";
import { caktoReadbackFixture, ciCaktoReadEnv } from "./fixtures/cakto-readback-fixture";
const readback=caktoReadbackFixture();
import { afterAll, describe, expect, it } from "vitest";
import { pool } from "@/infrastructure/db/client";
import { CaktoIronProductBilling } from "@/application/billing/cakto-iron-product-billing";
import { CaktoIronReadbackInbox } from "@/application/billing/cakto-iron-readback-inbox";
import { IronEntitlementOutboxWorker } from "@/application/billing/iron-entitlement-outbox-worker";
import { PostgresProductBillingAuthorityRepository } from "@/infrastructure/billing/postgres-product-billing-authority-repository";

const enabled = process.env.FMCC_CAKTO_DB_CERTIFICATION === "1" && process.env.DATABASE_URL?.includes("fmcc_billing_ci");
const dbIt = enabled ? it : it.skip;
const tenant = "ci-cakto-" + randomUUID().slice(0, 12);
const gym = randomUUID();
const ironSubscription = randomUUID();
const secret = "ci-cakto-only-" + "x".repeat(40);
const order1 = randomUUID();
const order2 = randomUUID();
let productId = "";
let invoiceId = "";

async function prepare() {
  const product = await pool.query("INSERT INTO fmcc_product_definition(tenant_id,slug,name) VALUES ($1,$2,'IRON CI') RETURNING id", [tenant, "iron-ci-"+randomUUID().slice(0, 8)]);
  productId = product.rows[0].id;
  const customer = await pool.query("INSERT INTO fmcc_billing_customer(tenant_id,external_customer_id) VALUES($1,'ci-cakto-customer') RETURNING id", [tenant]);
  const customerId = customer.rows[0].id;
  const gateway = await pool.query("INSERT INTO fmcc_billing_gateway_account(tenant_id,provider,environment,label,secret_ref,status) VALUES($1,'cakto','production','ci','env://FMCC_CAKTO_WEBHOOK_SECRET','enabled') RETURNING id", [tenant]);
  const accountId = gateway.rows[0].id;
  await pool.query("INSERT INTO fmcc_billing_customer_binding(tenant_id,product_id,customer_id,external_tenant_id) VALUES($1,$2,$3,$4)", [tenant, productId, customerId, gym]);
  await pool.query("INSERT INTO fmcc_billing_product_plan(tenant_id,product_id,plan_code,name,interval,amount_minor,status) VALUES($1,$2,'IRON_PRO','Iron PRO','monthly',26900,'active')", [tenant, productId]);
  // Published offer → immutable IRON plan/version mapping (here the codes coincide).
  await pool.query("INSERT INTO fmcc_source_definition(tenant_id,product_id,name,source_type,authoritative_domain,sync_mode,config) VALUES($1,$2,'IRON FIT CORE Commercial','iron-commercial-v1','commercial','pull',$3::jsonb)",
    [tenant, productId, JSON.stringify({ ironCommercialPlanMappings: { schemaVersion: "iron.commercial-plan-mappings.v1", mappings: [
      { revision: 1, commercialPlanCode: "IRON_PRO", ironPlanCode: "IRON_PRO", ironPlanVersion: 1, effectiveFrom: "2026-11-27T00:00:00.000Z" }] } })]);
  const sub = await pool.query("INSERT INTO fmcc_billing_subscription(tenant_id,product_id,customer_id,plan_code,status) VALUES($1,$2,$3,'IRON_PRO','pending') RETURNING id", [tenant, productId, customerId]);
  const inv = await pool.query("INSERT INTO fmcc_billing_invoice(tenant_id,product_id,customer_id,subscription_id,gateway_account_id,amount_minor,status) VALUES($1,$2,$3,$4,$5,26900,'pending') RETURNING id", [tenant, productId, customerId, sub.rows[0].id, accountId]);
  invoiceId = inv.rows[0].id;
  return { accountId, subscriptionId: sub.rows[0].id };
}

function notification(event: string, orderId: string, status: string, amount = 269, offerId = "offer_month") {
  const body = JSON.stringify({
    event, data: { id: orderId, offer_type: "main", sck: invoiceId, status, amount,
      currency: "BRL", paidAt: new Date().toISOString(),
      offer: { id: offerId }, product: { id: "iron_product" } },
  });
  if (/^[0-9a-f-]{36}$/.test(orderId)) readback.register(body);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = "v1=" + createHmac("sha256", secret).update(timestamp + "." + body).digest("hex");
  return { raw: body, headers: new Headers({ "x-cakto-timestamp": timestamp, "x-cakto-signature": signature }) };
}

afterAll(async () => {
  if (!enabled) return;
  await pool.query("DELETE FROM fmcc_iron_cakto_readback_inbox WHERE tenant_id=$1", [tenant]);
  await pool.query("DELETE FROM fmcc_billing_audit_event WHERE tenant_id=$1", [tenant]);
  await pool.query("DELETE FROM fmcc_billing_iron_entitlement_outbox WHERE tenant_id=$1", [tenant]);
  await pool.query("DELETE FROM fmcc_billing_gateway_event WHERE tenant_id=$1", [tenant]);
  await pool.query("DELETE FROM fmcc_billing_provider_payment WHERE tenant_id=$1", [tenant]);
  await pool.query("DELETE FROM fmcc_billing_invoice WHERE tenant_id=$1", [tenant]);
  await pool.query("DELETE FROM fmcc_billing_subscription WHERE tenant_id=$1", [tenant]);
  await pool.query("DELETE FROM fmcc_billing_product_plan WHERE tenant_id=$1", [tenant]);
  await pool.query("DELETE FROM fmcc_billing_customer_binding WHERE tenant_id=$1", [tenant]);
  await pool.query("DELETE FROM fmcc_billing_gateway_account WHERE tenant_id=$1", [tenant]);
  await pool.query("DELETE FROM fmcc_billing_customer WHERE tenant_id=$1", [tenant]);
  await pool.query("DELETE FROM fmcc_source_definition WHERE tenant_id=$1", [tenant]);
  await pool.query("DELETE FROM fmcc_product_definition WHERE tenant_id=$1", [tenant]);
});

describe("Cakto -> canonical IRON billing -> durable S2S (disposable PostgreSQL 18)", () => {
  dbIt("confirms first payment, records recurring cycle, isolates old refund, and suspends refunded current cycle", async () => {
    const { subscriptionId } = await prepare();
    const cfg = {
      ...ciCaktoReadEnv,
      FMCC_IRON_BILLING_TENANT_ID: tenant, FMCC_IRON_PRODUCT_ID: productId,
      FMCC_CAKTO_WEBHOOK_SECRET: secret,
      FMCC_CAKTO_CHECKOUTS_JSON: JSON.stringify([
        { offerId: "offer_month", productId: "iron_product", planCode: "IRON_PRO", checkoutUrl: "https://pay.cakto.com.br/offer_month", amountMinor: 26900, interval: "month" },
        { offerId: "offer_year", productId: "iron_product", planCode: "IRON_PRO", checkoutUrl: "https://pay.cakto.com.br/offer_year", amountMinor: 26900, interval: "year" },
        { offerId: "offer_other", productId: "iron_product", planCode: "IRON_OTHER", checkoutUrl: "https://pay.cakto.com.br/offer_other", amountMinor: 26900, interval: "month" },
      ]),
    };
    const billing = new CaktoIronProductBilling(cfg,readback.transport);
    const inbox=new CaktoIronReadbackInbox(cfg,readback.transport);
    const checkout = await billing.checkoutUrl(invoiceId);
    expect(checkout).toContain("sck="+invoiceId);
    const wrongInterval = notification("purchase_approved", "order_wrong_interval", "paid", 269, "offer_year");
    expect(await billing.handleWebhook(wrongInterval.headers, wrongInterval.raw)).toBe("ignored");
    const wrongPlan = notification("purchase_approved", "order_wrong_plan", "paid", 269, "offer_other");
    expect(await billing.handleWebhook(wrongPlan.headers, wrongPlan.raw)).toBe("ignored");

    const first = notification("purchase_approved", order1, "paid");
    const n=readback.reads();
    expect(await inbox.accept("recurring",first.headers,first.raw)).toBe("queued");
    expect(await inbox.accept("recurring",first.headers,first.raw)).toBe("duplicate");
    expect(readback.reads()).toBe(n);
    readback.setFailure(503);
    expect(await inbox.processOne()).toBe("retry");
    expect((await pool.query("SELECT status FROM fmcc_billing_invoice WHERE id=$1",[invoiceId])).rows[0].status).toBe("pending");
    readback.setFailure(null);
    await pool.query("UPDATE fmcc_iron_cakto_readback_inbox SET available_at=now() WHERE invoice_id=$1",[invoiceId]);
    expect(await new CaktoIronReadbackInbox(cfg,readback.transport).processOne()).toBe("applied");
    expect(await inbox.processOne()).toBe("idle");
    expect(await billing.handleWebhook(first.headers, first.raw)).toBe("duplicate");
    const state1 = await pool.query("SELECT status,paid_through FROM fmcc_billing_subscription WHERE id=$1", [subscriptionId]);
    expect(state1.rows[0].status).toBe("active");
    expect(state1.rows[0].paid_through).toBeInstanceOf(Date);
    const bill1 = await pool.query("SELECT status,period_end FROM fmcc_billing_invoice WHERE id=$1", [invoiceId]);
    expect(bill1.rows[0].status).toBe("paid");
    expect(bill1.rows[0].period_end.getTime()).toBe(state1.rows[0].paid_through.getTime());

    const called: Array<{ url: string; init: RequestInit }> = [];
    const mockFetch = (async (url: string | URL | Request, init: RequestInit = {}) => {
      called.push({ url: String(url), init });
      if (String(url).endsWith("/snapshot")) return new Response(JSON.stringify({
        subscriptions: [{ tenant_id: gym, plan_code: "IRON_PRO", external_id: ironSubscription, status: "ACTIVE" }],
      }), { status: 200 });
      return new Response(JSON.stringify({ result: { entitlementStatus: "ACTIVE" } }), { status: 201 });
    }) as typeof fetch;
    const worker = new IronEntitlementOutboxWorker(pool, {
      FMCC_IRON_BILLING_TENANT_ID: tenant, FMCC_IRON_PRODUCT_ID: productId,
      FMCC_IRON_CONTROL_PLANE_URL: "https://api.ironfitcore.com.br/api/v1/control-plane/fmcc",
      FMCC_IRON_CONTROL_PLANE_TOKEN: "ci-only-" + "t".repeat(40),
    }, mockFetch);
    expect(await worker.processOne()).toBe("delivered");
    const activation = called.find(x => x.init.method === "POST");
    expect(activation).toBeDefined();
    expect(JSON.parse(activation!.init.body as string)).toMatchObject({
      gymId: gym, expectedSubscriptionId: ironSubscription, entitlementStatus: "ACTIVE",
      paidThrough: state1.rows[0].paid_through.toISOString(),
    });

    const renewal = notification("subscription_renewed", order2, "paid");
    expect(await billing.handleWebhook(renewal.headers, renewal.raw)).toBe("applied");
    expect(await billing.handleWebhook(renewal.headers, renewal.raw)).toBe("duplicate");
    const state2 = await pool.query("SELECT status,paid_through FROM fmcc_billing_subscription WHERE id=$1", [subscriptionId]);
    expect(state2.rows[0].paid_through.getTime()).toBeGreaterThan(state1.rows[0].paid_through.getTime());
    const paidCycles = await pool.query("SELECT id,period_end FROM fmcc_billing_invoice WHERE tenant_id=$1 AND subscription_id=$2 AND status='paid'", [tenant, subscriptionId]);
    expect(paidCycles.rowCount).toBe(2);
    expect(await worker.processOne()).toBe("delivered");

    const receiptRepo = new PostgresProductBillingAuthorityRepository();
    const receiptInput={tenantId:tenant,productId,gymId:gym,invoiceId,actorId:randomUUID(),requestId:randomUUID()};
    await expect(receiptRepo.reserveIronReceipt({...receiptInput,gymId:randomUUID()})).rejects.toThrow("iron.receipt_unavailable");
    const attempts=await Promise.allSettled([receiptRepo.reserveIronReceipt(receiptInput),
      receiptRepo.reserveIronReceipt({...receiptInput,requestId:randomUUID()})]);
    expect(attempts.filter(x=>x.status==="fulfilled")).toHaveLength(1);
    expect(attempts.find(x=>x.status==="fulfilled")).toEqual({status:"fulfilled",value:order1});
    expect(attempts.filter(x=>x.status==="rejected")).toHaveLength(1);
    const oldRefund = notification("refund", order1, "refunded");
    expect(await billing.handleWebhook(oldRefund.headers, oldRefund.raw)).toBe("applied");
    const stillActive = await pool.query("SELECT status FROM fmcc_billing_subscription WHERE id=$1", [subscriptionId]);
    expect(stillActive.rows[0].status).toBe("active");
    const queueBefore = await pool.query("SELECT count(*)::int AS n FROM fmcc_billing_iron_entitlement_outbox WHERE tenant_id=$1 AND event_type='LICENSE_SUSPEND'", [tenant]);
    expect(queueBefore.rows[0].n).toBe(0);

    await expect(receiptRepo.reserveIronReceipt({...receiptInput,requestId:randomUUID()})).rejects.toThrow("iron.receipt_unavailable");
    const currentRefund = notification("chargeback", order2, "refunded");
    expect(await billing.handleWebhook(currentRefund.headers, currentRefund.raw)).toBe("applied");
    const suspended = await pool.query("SELECT status,paid_through FROM fmcc_billing_subscription WHERE id=$1", [subscriptionId]);
    expect(suspended.rows[0]).toMatchObject({status:"past_due",paid_through:null});
    expect(await worker.processOne()).toBe("delivered");
    expect(called.some(x => x.init.method === "POST" && JSON.parse(x.init.body as string).entitlementStatus === "SUSPENDED")).toBe(true);

    const history = await new PostgresProductBillingAuthorityRepository().readIronCommerceCustomer(tenant, productId, gym);
    expect(history.historyTruncated).toBe(false);
    expect(history.invoices).toHaveLength(2);
    expect(history.invoices.every(row => row.recordedPaymentStatus === "refunded" && row.paymentRecordedAt instanceof Date)).toBe(true);
    expect(history.invoices.every(row => !Object.hasOwn(row, "externalPaymentId"))).toBe(true);
    const foreign = await new PostgresProductBillingAuthorityRepository().readIronCommerceCustomer(tenant, productId, randomUUID());
    expect(foreign).toEqual({ subscription: null, invoices: [], historyTruncated: false, scheduleAnchor: null, caktoManagementAvailable: false });
    expect(history.caktoManagementAvailable).toBe(true);
    expect(history.scheduleAnchor).toMatchObject({ invoiceId, paymentId: order1, amountMinor: 26900, planCode: "IRON_PRO", interval: "month" });

    // A paid recovered cycle is not anchored to a reversed future term. The
    // first invoice is still a verified historical anchor, not new coverage.
    const order3 = randomUUID();
    const recovered = notification("subscription_late_recovered", order3, "paid");
    expect(await billing.handleWebhook(recovered.headers, recovered.raw)).toBe("applied");
    const recoveredAt = new Date(JSON.parse(recovered.raw).data.paidAt);
    const { advanceIronPaidCycle } = await import("@/application/billing/cakto-iron-product-billing");
    const recoveredState = await pool.query("SELECT status,paid_through FROM fmcc_billing_subscription WHERE id=$1", [subscriptionId]);
    expect(recoveredState.rows[0]).toMatchObject({status:"active",paid_through:advanceIronPaidCycle(recoveredAt,"monthly")});
    expect(await worker.processOne()).toBe("delivered");

    // Cancellation was scheduled to the paid end; refund now shortens coverage
    // and makes the existing cancellation immediately deliverable, never ACTIVE.
    const cancellation = notification("subscription_canceled", order3, "canceled");
    expect(await billing.handleWebhook(cancellation.headers, cancellation.raw)).toBe("applied");
    const finalRefund = notification("refund", order3, "refunded");
    expect(await billing.handleWebhook(finalRefund.headers, finalRefund.raw)).toBe("applied");
    const finalState = await pool.query("SELECT status,paid_through FROM fmcc_billing_subscription WHERE id=$1", [subscriptionId]);
    expect(finalState.rows[0]).toMatchObject({status:"cancelled",paid_through:null});
    expect(await worker.processOne()).toBe("delivered");
    expect(called.some(x=>x.init.method==="POST" && JSON.parse(x.init.body as string).entitlementStatus==="CANCELED")).toBe(true);
    const finalSuspensions = await pool.query("SELECT count(*)::int AS n FROM fmcc_billing_iron_entitlement_outbox WHERE tenant_id=$1 AND event_type='LICENSE_SUSPEND'", [tenant]);
    expect(finalSuspensions.rows[0].n).toBe(1);

    // A valid paid order with a cancelled recurrence is retained for review;
    // it cannot disappear as ignored or reactivate a terminal subscription.
    const latePaidId=randomUUID();
    const latePaid=notification("subscription_renewed",latePaidId,"paid");
    const sid=String(readback.orders.get(latePaidId)!.subscription);
    readback.subscriptions.set(sid,{...readback.subscriptions.get(sid)!,status:"canceled"});
    const beforeReview=(await pool.query("SELECT count(*)::int n FROM fmcc_billing_iron_entitlement_outbox WHERE tenant_id=$1",[tenant])).rows[0].n;
    expect(await inbox.accept("recurring",latePaid.headers,latePaid.raw)).toBe("queued");
    expect(await inbox.processOne()).toBe("blocked");
    expect((await pool.query("SELECT status,last_error_code FROM fmcc_iron_cakto_readback_inbox WHERE payment_id=$1",[latePaidId])).rows[0])
      .toMatchObject({status:"blocked",last_error_code:"cakto.readback_paid_cancelled_review"});
    expect((await pool.query("SELECT count(*)::int n FROM fmcc_billing_provider_payment WHERE tenant_id=$1 AND external_payment_id=$2",[tenant,latePaidId])).rows[0].n).toBe(0);
    expect((await pool.query("SELECT count(*)::int n FROM fmcc_billing_iron_entitlement_outbox WHERE tenant_id=$1",[tenant])).rows[0].n).toBe(beforeReview);
    expect((await pool.query("SELECT status,paid_through FROM fmcc_billing_subscription WHERE id=$1",[subscriptionId])).rows[0])
      .toMatchObject({status:"cancelled",paid_through:null});

    const tampered = notification("purchase_approved", "order_forged", "paid");
    await expect(billing.handleWebhook(tampered.headers, tampered.raw.replace('"amount":269', '"amount":1'))).rejects.toThrow("webhook.signature_invalid");
  }, 90_000);
});
