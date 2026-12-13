import { createHmac, randomUUID } from "node:crypto";
import { caktoReadbackFixture, ciCaktoReadEnv } from "./fixtures/cakto-readback-fixture";
import { CaktoIronReadbackInbox } from "@/application/billing/cakto-iron-readback-inbox";
import { describe, expect, it } from "vitest";
import { pool } from "@/infrastructure/db/client";
import { IronBillingLedgerMaterializer } from "@/infrastructure/metrics/iron-billing-ledger-materializer";
import { IronAiCreditBilling } from "@/application/billing/iron-ai-credit-billing";
import { IronAiCreditOutboxWorker } from "@/application/billing/iron-ai-credit-outbox-worker";
import { recoverBlockedIronAiCredit } from "@/application/billing/recover-blocked-iron-ai-credit";
import type { TenantContext } from "@/domain/security/tenant-context";

const enabled = process.env.FMCC_IRON_CREDITS_DB_CERTIFICATION === "YES" &&
  process.env.DATABASE_URL?.includes("/fmcc_billing_ci");
const dbIt = enabled ? it : it.skip;

describe("IRON paid AI credits V1 real isolated PostgreSQL, no external Cakto", () => {
  dbIt("serializes concurrent checkout; signed PAID/refund event grants once then revokes once", async () => {
    const tenant = "ci-iron-credit-" + randomUUID().slice(0, 12);
    const gym = randomUUID();
    const secret = "ci-only-credits-iron-" + "x".repeat(40);
    const product = await pool.query<{id:string}>(
      "INSERT INTO fmcc_product_definition(tenant_id,slug,name,status) VALUES($1,$2,'IRON credit CI','active') RETURNING id",
      [tenant, "iron"],
    );
    const productId=product.rows[0].id;
    const source=await pool.query<{id:string}>(
      "INSERT INTO fmcc_source_definition(tenant_id,product_id,name,source_type,authoritative_domain,sync_mode,secret_ref,mapping_version,config) VALUES($1,$2,'IRON FIT CORE Commercial','iron-commercial-v1','commercial','pull','env:FMCC_IRON_CONTROL_PLANE_TOKEN','iron-commercial-v1','{}'::jsonb) RETURNING id",
      [tenant,productId]);
    const metricScope={tenantId:tenant,productId,sourceId:source.rows[0].id,mappingVersion:"iron-commercial-v1"};
    const metric=new IronBillingLedgerMaterializer({FMCC_IRON_BILLING_TENANT_ID:tenant,FMCC_IRON_PRODUCT_ID:productId});
    const metrics=async()=>Object.fromEntries((await pool.query("SELECT metric_id,value FROM fmcc_metric_value WHERE tenant_id=$1 AND product_id=$2 AND (period_start IS NULL OR period_start=date_trunc('month',now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')",[tenant,productId])).rows.map(x=>[x.metric_id,x.value]));
    const customer=await pool.query<{id:string}>(
      "INSERT INTO fmcc_billing_customer(tenant_id,external_customer_id) VALUES($1,$2) RETURNING id",
      [tenant,"credit-ci-"+randomUUID()],
    );
    const customerId=customer.rows[0].id;
    const gateway=await pool.query<{id:string}>(
      "INSERT INTO fmcc_billing_gateway_account(tenant_id,provider,environment,label,secret_ref,status) VALUES($1,'cakto','production','ci-credit','env://FMCC_CAKTO_WEBHOOK_SECRET','enabled') RETURNING id",
      [tenant],
    );
    const gatewayId=gateway.rows[0].id;
    await pool.query("INSERT INTO fmcc_billing_customer_binding(tenant_id,product_id,customer_id,external_tenant_id) VALUES($1,$2,$3,$4)",[tenant,productId,customerId,gym]);
    await pool.query("INSERT INTO fmcc_billing_product_plan(tenant_id,product_id,plan_code,name,interval,amount_minor,status) VALUES($1,$2,'IRON_START_M_2026','IRON START','monthly',14700,'active')",[tenant,productId]);
    await pool.query("INSERT INTO fmcc_billing_product_route(tenant_id,product_id,gateway_account_id,status) VALUES($1,$2,$3,'enabled')",[tenant,productId,gatewayId]);
    await pool.query(
      "INSERT INTO fmcc_billing_subscription(tenant_id,product_id,customer_id,plan_code,status,paid_through) VALUES($1,$2,$3,'IRON_START_M_2026','active',now()+interval '30 days')",
      [tenant,productId,customerId],
    );
    const readback=caktoReadbackFixture();
    const env={
      ...ciCaktoReadEnv,
      FMCC_IRON_COMMERCIAL_SALES_ENABLED:"true",
      FMCC_IRON_BILLING_TENANT_ID:tenant,
      FMCC_IRON_PRODUCT_ID:productId,
      FMCC_CAKTO_WEBHOOK_SECRET:secret,
      FMCC_CAKTO_CHECKOUTS_JSON:JSON.stringify([
        {offerId:"iron_ai100_official_ci",productId:"iron_ai_ci",
          planCode:"IRON_AI_WORKOUT_100",checkoutUrl:"https://pay.cakto.com.br/ai100",
          amountMinor:1990,interval:"one_time"},
      ]),
    };
    const billing=new IronAiCreditBilling(env,readback.transport);
    const inbox=new CaktoIronReadbackInbox(env,readback.transport);
    const idem="ci-credit-"+randomUUID();
    const [first, replay] = await Promise.all([
      billing.prepareCheckout(gym,"IRON_AI_WORKOUT_100",idem),
      billing.prepareCheckout(gym,"IRON_AI_WORKOUT_100",idem),
    ]);
    expect(first.invoiceId).toBe(replay.invoiceId);
    const orderId=first.invoiceId;
    const counted=await pool.query<{n:number}>(
      "SELECT count(*)::int n FROM fmcc_iron_ai_credit_order WHERE tenant_id=$1 AND gym_id=$2",[tenant,gym]);
    expect(counted.rows[0].n).toBe(1);
    expect(await metric.materialize(metricScope)).toEqual({materialized:2});
    expect(await metrics()).toEqual({"subscription.active.count":"0","billing.gross_billed":"19.90"});
    const signed=(event:string,amount=19.9,payment=randomUUID())=>{
      const raw=JSON.stringify({event,data:{
        id:payment,offer_type:"main",sck:orderId,status:event==="purchase_approved"?"paid":"refunded",
        amount,currency:"BRL",offer:{id:"iron_ai100_official_ci"},product:{id:"iron_ai_ci"},
        paidAt:new Date().toISOString(),
      }});
      readback.register(raw);
      const stamp=String(Math.floor(Date.now()/1000));
      return {raw,headers:new Headers({"x-cakto-timestamp":stamp,
        "x-cakto-signature":"v1="+createHmac("sha256",secret).update(stamp+"."+raw).digest("hex")})};
    };
    const payment=randomUUID();
    const wrong=signed("purchase_approved",1,payment);
    expect(await billing.handleWebhook(wrong.headers,wrong.raw)).toBe("ignored");
    const paid=signed("purchase_approved",19.9,payment);
    // Authenticated callback is insufficient: mismatch blocks the durable job,
    // and only a scoped, audited retry after correction may resume it.
    const readCount=readback.reads();
    expect(await inbox.accept("ai_credits",paid.headers,paid.raw)).toBe("queued");
    expect(await inbox.accept("ai_credits",paid.headers,paid.raw)).toBe("duplicate");
    expect(readback.reads()).toBe(readCount);
    expect((await pool.query("SELECT status FROM fmcc_iron_ai_credit_order WHERE id=$1",[orderId])).rows[0].status).toBe("pending");
    readback.setFailure(429);
    expect(await inbox.processOne()).toBe("retry");
    expect((await pool.query("SELECT status FROM fmcc_iron_ai_credit_order WHERE id=$1",[orderId])).rows[0].status).toBe("pending");
    readback.setFailure(null);
    await pool.query("UPDATE fmcc_iron_cakto_readback_inbox SET available_at=now() WHERE invoice_id=$1",[orderId]);
    const actual=readback.orders.get(payment)!;
    readback.orders.set(payment,{...actual,amount:"1.00"});
    expect(await inbox.processOne()).toBe("blocked");
    expect((await pool.query("SELECT status FROM fmcc_iron_ai_credit_order WHERE id=$1",[orderId])).rows[0].status).toBe("pending");
    const owner:TenantContext={tenantId:tenant,userId:"ci-owner",role:"owner",correlationId:"ci-cakto-readback"};
    const blockedJobs=await inbox.listBlocked(owner);
    expect(blockedJobs).toHaveLength(1);
    const jobId=String(blockedJobs[0].id);
    await expect(inbox.requeue({...owner,tenantId:tenant+"-foreign"},jobId)).rejects.toThrow("cakto.readback_scope_denied");
    expect(await inbox.requeue(owner,jobId)).toEqual({status:"retry",id:jobId});
    readback.orders.set(payment,actual);
    expect(await new CaktoIronReadbackInbox(env,readback.transport).processOne()).toBe("applied");
    expect(await inbox.processOne()).toBe("idle");
    // The order belongs to this gym, not a mutable plan row. The original
    // subscription remains immutable in the order even after a valid upgrade.
    const original=(await pool.query<{subscription_id:string}>("SELECT subscription_id FROM fmcc_iron_ai_credit_order WHERE id=$1",[orderId])).rows[0].subscription_id;
    await pool.query("UPDATE fmcc_billing_subscription SET status='cancelled' WHERE id=$1",[original]);
    const successor=(await pool.query<{id:string}>("INSERT INTO fmcc_billing_subscription(tenant_id,product_id,customer_id,plan_code,status,paid_through,supersedes_subscription_id) VALUES($1,$2,$3,'IRON_START_M_2026','active',now()+interval '30 days',$4) RETURNING id",[tenant,productId,customerId,original])).rows[0].id;
    // CC-002-F1: owner recovery must preserve the original immutable order
    // and use the unique active successor. Ambiguity must not requeue a grant.
    const recoveryContext:TenantContext={tenantId:tenant,userId:"ci-owner",role:"owner",correlationId:"ci-grant-recovery"};
    const blockedGrant=(await pool.query<{id:string}>(`UPDATE fmcc_iron_ai_credit_outbox
      SET status='blocked',attempts=12 WHERE order_id=$1 AND event_type='GRANT' RETURNING id`,[orderId])).rows[0].id;
    await pool.query("UPDATE fmcc_billing_subscription SET status='cancelled' WHERE id=$1",[successor]);
    await expect(recoverBlockedIronAiCredit(recoveryContext,productId,blockedGrant)).rejects.toThrow("iron.credits_recovery_not_ready");
    expect((await pool.query("SELECT status,attempts FROM fmcc_iron_ai_credit_outbox WHERE id=$1",[blockedGrant])).rows[0]).toEqual({status:"blocked",attempts:12});
    await pool.query("UPDATE fmcc_billing_subscription SET status='active' WHERE id=$1",[successor]);
    expect(await recoverBlockedIronAiCredit(recoveryContext,productId,blockedGrant)).toEqual({
      status:"retry",outboxId:blockedGrant,previousAttempts:12,deliveryExecuted:false,
    });
    const sent: Array<{url:string;body:unknown}>=[];
    const transport=(async(input:RequestInfo|URL,init?:RequestInit)=>{
      sent.push({url:String(input),body:JSON.parse(String(init?.body))});
      return new Response(null,{status:200});
    }) as typeof fetch;
    const workerEnv={...env,FMCC_IRON_CONTROL_PLANE_URL:"https://api.ironfitcore.com.br/api/v1/control-plane/fmcc",FMCC_IRON_CONTROL_PLANE_TOKEN:"ci-only-control-plane-token-credit-test"};
    const foreignWorker=new IronAiCreditOutboxWorker(pool,{...workerEnv,FMCC_IRON_BILLING_TENANT_ID:tenant+"-foreign"},transport);
    expect(await foreignWorker.processOne()).toBe("idle");
    expect(sent).toHaveLength(0);
    const worker=new IronAiCreditOutboxWorker(pool,workerEnv,transport);
    expect(await worker.processOne()).toBe("delivered");
    expect(sent).toHaveLength(1);
    expect(sent[0].body).toMatchObject({tenantId:gym,sourceInvoiceId:orderId,paymentStatus:"PAID"});
    expect(await worker.processOne()).toBe("idle");
    // Restore only synthetic test state for the following independent gross
    // billing assertions; there is no production or external provider call.
    await pool.query("DELETE FROM fmcc_billing_subscription WHERE id=$1",[successor]);
    await pool.query("UPDATE fmcc_billing_subscription SET status='active' WHERE id=$1",[original]);
    const refund=signed("refund",19.9,payment);
    expect(await inbox.accept("ai_credits",refund.headers,refund.raw)).toBe("queued");
    expect(await inbox.accept("ai_credits",refund.headers,refund.raw)).toBe("duplicate");
    expect(await inbox.processOne()).toBe("applied");
    const observed=await pool.query("SELECT status,observation FROM fmcc_iron_cakto_readback_inbox WHERE invoice_id=$1",[orderId]);
    expect(observed.rows).toHaveLength(2);
    expect(observed.rows.every(x=>x.status==="applied"&&!Object.hasOwn(x.observation,"secret")&&!Object.hasOwn(x.observation,"customer"))).toBe(true);
    const outcomes=await pool.query<{event_type:string,n:number}>(
      "SELECT event_type,count(*)::int n FROM fmcc_iron_ai_credit_outbox WHERE order_id=$1 GROUP BY event_type ORDER BY event_type",[orderId]);
    expect(outcomes.rows).toEqual([{event_type:"GRANT",n:1},{event_type:"REVOKE",n:1}]);
    const st=await pool.query<{status:string}>("SELECT status FROM fmcc_iron_ai_credit_order WHERE id=$1",[orderId]);
    expect(st.rows[0].status).toBe("refunded");
    // Add a prior-period order and a recurring face value. Refunds do not net
    // gross billed, and neither a credit nor its payment activates a subscription.
    const prior=await billing.prepareCheckout(gym,"IRON_AI_WORKOUT_100","ci-prior-"+randomUUID());
    await pool.query("UPDATE fmcc_iron_ai_credit_order SET created_at=date_trunc('month',now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' - interval '1 day' WHERE id=$1",[prior.invoiceId]);
    await pool.query("INSERT INTO fmcc_billing_invoice(tenant_id,product_id,customer_id,subscription_id,gateway_account_id,amount_minor,status) SELECT tenant_id,product_id,customer_id,id,$2,14700,'pending' FROM fmcc_billing_subscription WHERE tenant_id=$1",[tenant,gatewayId]);
    await Promise.all([metric.materialize(metricScope),metric.materialize(metricScope)]);
    expect(await metrics()).toEqual({"subscription.active.count":"0","billing.gross_billed":"166.90"});
    const closedMonth=await pool.query("SELECT value FROM fmcc_metric_value WHERE tenant_id=$1 AND product_id=$2 AND metric_id=\'billing.gross_billed\' AND period_start=(date_trunc(\'month\',now() AT TIME ZONE \'UTC\')-interval \'1 month\') AT TIME ZONE \'UTC\'",[tenant,productId]);
    expect(closedMonth.rows).toEqual([{value:"19.90"}]);
    expect(await metric.materialize({...metricScope,tenantId:tenant+"-foreign"})).toEqual({materialized:0});
    const blocked=await pool.query<{id:string}>(
      "UPDATE fmcc_iron_ai_credit_outbox SET status='blocked',attempts=12 WHERE order_id=$1 AND event_type='REVOKE' RETURNING id",[orderId]);
    const context={tenantId:tenant,userId:"ci-owner",role:"owner",correlationId:"ci-credit-recovery",
      permissions:["billing:write"]} as unknown as TenantContext;
    const outboxId=blocked.rows[0].id;
    await expect(recoverBlockedIronAiCredit({...context,tenantId:tenant+"-foreign"},productId,outboxId)).rejects.toThrow("iron.credits_recovery_scope_denied");
    expect(await recoverBlockedIronAiCredit(context,productId,outboxId)).toEqual({
      status:"retry",outboxId,previousAttempts:12,deliveryExecuted:false,
    });
    await expect(recoverBlockedIronAiCredit(context,productId,outboxId)).rejects.toThrow("iron.credits_recovery_not_ready");
    const recovered=await pool.query("SELECT status,attempts FROM fmcc_iron_ai_credit_outbox WHERE id=$1",[outboxId]);
    expect(recovered.rows[0]).toEqual({status:"retry",attempts:0});

    // Synthetic lost acknowledgement at the attempt ceiling: a live owner
    // must retain its claim; an unclaimed exhausted predecessor must not
    // permanently prevent the refund revocation from reaching IRON.
    const grant=(await pool.query<{id:string}>(`UPDATE fmcc_iron_ai_credit_outbox
      SET status='processing',attempts=12,delivered_at=NULL,claim_token=gen_random_uuid(),
        lease_until=now()+interval '5 minutes',created_at=now()-interval '10 minutes'
      WHERE order_id=$1 AND event_type='GRANT' RETURNING id`,[orderId])).rows[0].id;
    const callsBefore=sent.length;
    expect(await worker.processOne()).toBe("idle");
    expect(sent).toHaveLength(callsBefore);
    expect((await pool.query("SELECT status FROM fmcc_iron_ai_credit_outbox WHERE id=$1",[grant])).rows[0].status).toBe("processing");
    await pool.query(`UPDATE fmcc_iron_ai_credit_outbox
      SET status='retry',claim_token=NULL,lease_until=NULL,available_at=now()
      WHERE id=$1`,[grant]);
    expect(await foreignWorker.processOne()).toBe("idle");
    expect(await worker.processOne()).toBe("blocked");
    expect(sent).toHaveLength(callsBefore);
    expect((await pool.query("SELECT status,claim_token,lease_until,last_error_code FROM fmcc_iron_ai_credit_outbox WHERE id=$1",[grant])).rows[0])
      .toEqual({status:"blocked",claim_token:null,lease_until:null,last_error_code:"iron.credits_delivery_attempts_exhausted"});
    expect(await worker.processOne()).toBe("delivered");
    expect(sent).toHaveLength(callsBefore+1);
    expect(sent[callsBefore]).toMatchObject({url:workerEnv.FMCC_IRON_CONTROL_PLANE_URL+"/ai/credits/revoke",body:{tenantId:gym,sourceInvoiceId:orderId}});
    expect(await worker.processOne()).toBe("idle");
    const foreign=await pool.query<{n:number}>(
      "SELECT count(*)::int n FROM fmcc_iron_ai_credit_order WHERE gym_id=$1 AND tenant_id<>$2",
      [gym,tenant]);
    expect(foreign.rows[0].n).toBe(0);
  });
});
