import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AtendeNativeLicenseService } from "../src/application/billing/atende-native-license-service";
import { ProductBillingAuthorityService } from "../src/application/billing/product-billing-authority-service";
import { PostgresProductBillingAuthorityRepository } from "../src/infrastructure/billing/postgres-product-billing-authority-repository";
import { ATENDE_LICENSE_SECRET_REF, ATENDE_LICENSE_SOURCE_TYPE, type AtendePrepareInput } from "../src/domain/billing/atende-native-license";
import { COMMAND_LICENSE_APPLY_SCHEMA, COMMAND_LICENSE_RECEIPT_RECORD_SCHEMA, commandLicenseSha256,
  parseCommandLicenseApplyBody, parseCommandLicenseMutationBody, type CommandLicenseResult } from "../src/domain/integration/atendevendeia-license-contract";
import { AsaasAtendePaymentReadOnlyClient } from "../src/infrastructure/billing/asaas-atende-payment-readonly-client";
import type { AtendePaymentReadbackPort } from "../src/domain/billing/atende-payment-readback";
import { PostgresAtendeLicenseRepository } from "../src/infrastructure/billing/postgres-atende-license-repository";
import type { AtendeLicenseTransportPort } from "../src/infrastructure/integration/atendevendeia-license-transport";

const url = process.env.DATABASE_URL ?? "";
const pool = new pg.Pool({ connectionString: url, max: 10, allowExitOnIdle: true });
const tenant = "atende-c04-" + randomUUID();
const foreignTenant = "foreign-c04-" + randomUUID();
const context = { tenantId: tenant, userId: "fm-native-owner", role: "owner" as const, correlationId: "native-c04-ci" };
const now = new Date("2026-12-01T10:00:00.000Z"), proof = { userId: context.userId, verifiedAt: now };
const repository = new PostgresAtendeLicenseRepository(pool);
let productId: string, sourceId: string, gatewayId: string, mappingId: string, foreignProduct: string;
const env = { NODE_ENV: "test" as const, FM_COMMAND_PLATFORM_ORGANIZATION_ID: tenant, FMCC_ATENDEVENDEIA_LICENSE_ENABLED: "true",
  FMCC_ATENDEVENDEIA_LICENSE_PAYMENT_READBACK_ENABLED: "true", FMCC_ATENDEVENDEIA_LICENSE_WORKER_ENABLED: "true" };
const paid: AtendePaymentReadbackPort = { read: async () => "settled_verified" };
function result(body: string): CommandLicenseResult {
  const request = parseCommandLicenseMutationBody(Buffer.from(body));
  const projection = commandLicenseSha256(`projection:${request.license_id}:${request.revision}`);
  return { outcome: "APPLIED", receipt: { schema_version: COMMAND_LICENSE_RECEIPT_RECORD_SCHEMA,
    command_id: request.command_id, scope: request.scope, body_sha256: commandLicenseSha256(body), license_id: request.license_id,
    revision: request.revision, applied_at: now.toISOString(), projection_sha256: projection, binding_version: 1 },
  current: { revision: request.revision, projection_sha256: projection, integrity: "CONSISTENT" } };
}
const delivering: AtendeLicenseTransportPort = { exchange: async (_kind, _source, body, check) => { await check(); const answer = result(body); await check(true); return answer; } };
function service(transport = delivering, payment = paid, clock = () => now) {
  return new AtendeNativeLicenseService(repository, payment, transport, clock, env);
}
interface Fixture { invoiceId: string; subscriptionId: string; customerId: string; localTenantId: string; paymentId: string; payer: string }
async function fixture(status = "paid", paymentStatus = "received"): Promise<Fixture> {
  const payer = "cus_" + randomUUID();
  const customerId = (await pool.query("INSERT INTO fmcc_billing_customer(tenant_id,external_customer_id) VALUES($1,$2) RETURNING id", [tenant, payer])).rows[0].id as string;
  const localTenantId = "local-" + randomUUID();
  await pool.query("INSERT INTO fmcc_billing_customer_binding(tenant_id,product_id,customer_id,external_tenant_id) VALUES($1,$2,$3,$4)", [tenant, productId, customerId, localTenantId]);
  const subscriptionId = (await pool.query("INSERT INTO fmcc_billing_subscription(tenant_id,product_id,customer_id,plan_code,status) VALUES($1,$2,$3,'PRO_R1','active') RETURNING id", [tenant, productId, customerId])).rows[0].id as string;
  const invoiceId = (await pool.query("INSERT INTO fmcc_billing_invoice(tenant_id,product_id,customer_id,subscription_id,gateway_account_id,amount_minor,status) VALUES($1,$2,$3,$4,$5,14990,$6) RETURNING id", [tenant, productId, customerId, subscriptionId, gatewayId, status])).rows[0].id as string;
  const paymentId = "pay_" + randomUUID();
  await pool.query("INSERT INTO fmcc_billing_provider_payment(tenant_id,invoice_id,gateway_account_id,external_payment_id,status) VALUES($1,$2,$3,$4,$5)", [tenant, invoiceId, gatewayId, paymentId, paymentStatus]);
  return { invoiceId, subscriptionId, customerId, localTenantId, paymentId, payer };
}
function terms(f: Fixture): AtendePrepareInput { return { operationId: randomUUID(), invoiceId: f.invoiceId, sourceId, mappingId,
  periodStart: "2026-12-01T00:00:00.000Z", periodEnd: "2027-01-01T00:00:00.000Z", providerCustomerRef: f.payer,
  sourceRef: "contract:fm-approved-2026", expectedProjectionSha256: null, adoptionReference: null }; }
async function queued(f: Fixture, svc = service()) {
  const d = await svc.prepare(context, proof, productId, terms(f));
  const outcome = await svc.verifyAndQueue(context, proof, productId, d.id);
  expect(outcome.state).toBe("pending"); expect(outcome.commandId).not.toBeNull(); return { decisionId: d.id, commandId: outcome.commandId! };
}
async function outbox(id: string) { return (await pool.query("SELECT * FROM fmcc_atende_native_license_outbox WHERE tenant_id=$1 AND id=$2", [tenant, id])).rows[0]; }
async function nextInvoice(f: Fixture): Promise<Fixture> {
  const invoiceId = (await pool.query("INSERT INTO fmcc_billing_invoice(tenant_id,product_id,customer_id,subscription_id,gateway_account_id,amount_minor,status) VALUES($1,$2,$3,$4,$5,14990,'paid') RETURNING id", [tenant, productId, f.customerId, f.subscriptionId, gatewayId])).rows[0].id as string;
  const paymentId = "pay_" + randomUUID();
  await pool.query("INSERT INTO fmcc_billing_provider_payment(tenant_id,invoice_id,gateway_account_id,external_payment_id,status) VALUES($1,$2,$3,$4,'received')", [tenant, invoiceId, gatewayId, paymentId]);
  return { ...f, invoiceId, paymentId };
}

describe("Atende C04 native authority — real isolated PostgreSQL", () => {
  beforeAll(async () => {
    const parsed = new URL(url);
    if (!["localhost", "127.0.0.1"].includes(parsed.hostname) || !["/fmcc", "/fmcc_billing_ci"].includes(parsed.pathname) || process.env.NODE_ENV !== "test") throw Error("isolated_postgres_required");
    process.env.FM_COMMAND_PLATFORM_ORGANIZATION_ID = tenant;
    productId = (await pool.query("INSERT INTO fmcc_product_definition(tenant_id,slug,name) VALUES($1,'atendevendeia','Native Atende CI') RETURNING id", [tenant])).rows[0].id;
    foreignProduct = (await pool.query("INSERT INTO fmcc_product_definition(tenant_id,slug,name) VALUES($1,'atendevendeia','Foreign native CI') RETURNING id", [foreignTenant])).rows[0].id;
    // Production admission is exercised with synthetic rows and fake readback; no real PSP credentials or I/O.
    gatewayId = (await pool.query("INSERT INTO fmcc_billing_gateway_account(tenant_id,provider,environment,label,secret_ref,status) VALUES($1,'asaas','production','synthetic','vault://synthetic/asaas','enabled') RETURNING id", [tenant])).rows[0].id;
    await pool.query("INSERT INTO fmcc_billing_product_route(tenant_id,product_id,gateway_account_id,status) VALUES($1,$2,$3,'enabled')", [tenant, productId, gatewayId]);
    sourceId = (await pool.query(`INSERT INTO fmcc_source_definition(tenant_id,product_id,name,source_type,authoritative_domain,sync_mode,secret_ref,config,mapping_version)
      VALUES($1,$2,'Native license C04',$3,'commercial-license','push',$4,$5,$6) RETURNING id`, [tenant, productId, ATENDE_LICENSE_SOURCE_TYPE, ATENDE_LICENSE_SECRET_REF,
      { baseUrl: "https://atende.example.invalid" }, COMMAND_LICENSE_APPLY_SCHEMA])).rows[0].id;
    await pool.query("INSERT INTO fmcc_billing_product_plan(tenant_id,product_id,plan_code,name,interval,amount_minor,currency,status) VALUES($1,$2,'PRO_R1','PRO frozen R1','monthly',14990,'BRL','active')", [tenant, productId]);
    mappingId = (await service().publishMapping(context, proof, productId, { planCode: "PRO_R1", localPlanCode: "PRO", sourceRef: "offer:approved-1" })).id;
  });
  afterAll(async () => {
    try {
      for (const table of ["fmcc_audit_event", "fmcc_atende_native_license_outbox", "fmcc_atende_native_license_decision", "fmcc_atende_native_lifecycle_policy", "fmcc_atende_native_suspend_policy", "fmcc_atende_native_suspend_due", "fmcc_atende_native_migration_policy", "fmcc_atende_native_restoration_policy", "fmcc_atende_native_lifecycle_job", "fmcc_atende_native_license_binding", "fmcc_atende_native_license_mapping",
        "fmcc_billing_audit_event", "fmcc_billing_command_request", "fmcc_billing_provider_payment", "fmcc_billing_invoice", "fmcc_billing_subscription", "fmcc_billing_customer_binding",
        "fmcc_billing_customer", "fmcc_billing_product_plan", "fmcc_billing_product_route", "fmcc_billing_gateway_account", "fmcc_source_definition", "fmcc_product_definition"])
        await pool.query(`DELETE FROM ${table} WHERE tenant_id IN ($1,$2)`, [tenant, foreignTenant]);
    } finally { delete process.env.FM_COMMAND_PLATFORM_ORGANIZATION_ID; await pool.end(); }
  });
  it("C06 automatic recovery replaces only opted-in expired commands on the same invoice",async()=>{
    const f=await fixture();await pool.query("UPDATE fmcc_billing_invoice SET period_end='2027-01-01T00:00:00Z' WHERE id=$1",[f.invoiceId]);
    const initial=await queued(f);await service().dispatch(context,proof,productId,initial.commandId);
    const b=(await pool.query("SELECT id FROM fmcc_atende_native_license_binding WHERE tenant_id=$1 AND subscription_id=$2",[tenant,f.subscriptionId])).rows[0];
    let current=new Date(now),reads=0,deliveries=0;
    const flags={...env,FMCC_ATENDEVENDEIA_RESTORATION_ENABLED:"true",FMCC_ATENDEVENDEIA_LIFECYCLE_JOBS_ENABLED:"true",FMCC_ATENDEVENDEIA_LIFECYCLE_RECOVERY_ENABLED:"true",FMCC_ATENDEVENDEIA_LICENSE_RECONCILIATION_ENABLED:"true"};
    const svc=new AtendeNativeLicenseService(repository,{read:async()=>{reads++;return "reversed_verified";}},
      {exchange:async(_kind,_source,body,check)=>{deliveries++;await check();const answer=result(body);if(answer.receipt)answer.receipt.applied_at=current.toISOString();await check(true);return answer;}},()=>current,flags);
    const auth=()=>({userId:context.userId,verifiedAt:current});
    const policy=await svc.publishRestorationPolicy(context,auth(),productId,{action:"REFUND_REVOKE",licenseId:b.id,policyId:"recover_refund",expectedVersion:0,enabled:true,approvalReference:"approval:policy"});
    await pool.query("UPDATE fmcc_billing_invoice SET status='refunded' WHERE id=$1",[f.invoiceId]);
    await pool.query("UPDATE fmcc_billing_provider_payment SET status='refunded' WHERE invoice_id=$1",[f.invoiceId]);
    const input={operationId:randomUUID(),licenseId:b.id,runAt:current.toISOString(),expiresAt:new Date(current.getTime()+86400000).toISOString(),approvalReference:"approval:recovery",recoverExpired:true,
      operation:{kind:"RESTORATION",input:{action:"REFUND_REVOKE",operationId:randomUUID(),licenseId:b.id,invoiceId:f.invoiceId,expectedRevision:1,policyId:policy.policy_id,policyVersion:policy.version,approvalReference:"approval:refund",consentReference:null}}};
    await svc.scheduleLifecycleJob(context,auth(),productId,input);
    const job=await repository.claimLifecycleJob(context,current);expect(job?.id).toBe(input.operationId);
    const q=await svc.requestRestoration(context,auth(),productId,input.operation.input);
    expect((await repository.finishLifecycleJob(context,job!,current,null)).state).toBe("admitted");
    expect(await repository.recoveryPending(tenant,current)).toEqual([]);
    current=new Date(current.getTime()+300001);
    expect(await repository.recoveryPending(foreignTenant,current)).toEqual([]);
    const candidate=(await repository.recoveryPending(tenant,current)).find(x=>x.jobId===input.operationId);expect(candidate?.attempted).toBe(false);
    const [a,replay]=await Promise.all([repository.recoverExpiredJob(context,productId,input.operationId,q.commandId!,current),repository.recoverExpiredJob(context,productId,input.operationId,q.commandId!,current)]);
    expect(a).toEqual(replay);expect(a.state).toBe("pending");
    expect((await outbox(q.commandId!)).state).toBe("superseded");expect(deliveries).toBe(0);
    expect((await svc.runWorker()).jobs).toEqual([expect.objectContaining({jobId:a.jobId,state:"admitted"})]);
    expect(reads).toBe(2);expect(deliveries).toBe(1);
    expect((await pool.query("SELECT lifecycle_status,last_revision FROM fmcc_atende_native_license_binding WHERE id=$1",[b.id])).rows[0]).toEqual({lifecycle_status:"CANCELLED",last_revision:2});
    expect((await pool.query("SELECT count(*)::int n FROM fmcc_billing_invoice WHERE tenant_id=$1 AND subscription_id=$2",[tenant,f.subscriptionId])).rows[0].n).toBe(1);
    expect(await repository.recoveryPending(tenant,current)).toEqual([]);
  });
  it("C06 blocks worker delivery outside the admitted schedule window",async()=>{
    const f=await fixture();await pool.query("UPDATE fmcc_billing_invoice SET period_end='2027-01-01T00:00:00Z' WHERE id=$1",[f.invoiceId]);
    const initial=await queued(f);await service().dispatch(context,proof,productId,initial.commandId);
    const b=(await pool.query("SELECT id FROM fmcc_atende_native_license_binding WHERE tenant_id=$1 AND subscription_id=$2",[tenant,f.subscriptionId])).rows[0];
    let current=new Date(now);
    const svc=new AtendeNativeLicenseService(repository,{read:async()=>"reversed_verified"},delivering,()=>current,
      {...env,FMCC_ATENDEVENDEIA_RESTORATION_ENABLED:"true",FMCC_ATENDEVENDEIA_LIFECYCLE_JOBS_ENABLED:"true",FMCC_ATENDEVENDEIA_LIFECYCLE_RECOVERY_ENABLED:"true"});
    const auth=()=>({userId:context.userId,verifiedAt:current});
    const policy=await svc.publishRestorationPolicy(context,auth(),productId,{action:"REFUND_REVOKE",licenseId:b.id,policyId:"refund_window",expectedVersion:0,enabled:true,approvalReference:"approval:policy"});
    await pool.query("UPDATE fmcc_billing_invoice SET status='refunded' WHERE id=$1",[f.invoiceId]);
    await pool.query("UPDATE fmcc_billing_provider_payment SET status='refunded' WHERE invoice_id=$1",[f.invoiceId]);
    const input={operationId:randomUUID(),licenseId:b.id,runAt:current.toISOString(),expiresAt:new Date(current.getTime()+1000).toISOString(),approvalReference:"approval:recovery",
      operation:{kind:"RESTORATION",input:{action:"REFUND_REVOKE",operationId:randomUUID(),licenseId:b.id,invoiceId:f.invoiceId,expectedRevision:1,policyId:policy.policy_id,policyVersion:policy.version,approvalReference:"approval:refund",consentReference:null}}};
    await svc.scheduleLifecycleJob(context,auth(),productId,input);const job=await repository.claimLifecycleJob(context,current);expect(job?.id).toBe(input.operationId);
    const q=await svc.requestRestoration(context,auth(),productId,input.operation.input);
    await repository.finishLifecycleJob(context,job!,current,null);
    current=new Date(input.expiresAt);
    const worker={...context,userId:"system-atende-license-worker"};
    await expect(repository.claimDelivery(worker,productId,q.commandId!,"apply",current,false,false,false,false,true)).rejects.toThrow("lifecycle_job_window_expired");
    expect((await outbox(q.commandId!)).attempts).toBe(0);
    await svc.retireRestoration(context,auth(),productId,{decisionId:q.decisionId,licenseId:b.id,action:"REFUND_REVOKE",approvalReference:"approval:retire-expired"});
  });
  it("C06 lets FM withdraw automatic recovery without changing an admitted command or reissuing it",async()=>{
    const f=await fixture();await pool.query("UPDATE fmcc_billing_invoice SET period_end='2027-01-01T00:00:00Z' WHERE id=$1",[f.invoiceId]);
    const initial=await queued(f);await service().dispatch(context,proof,productId,initial.commandId);
    const b=(await pool.query("SELECT id FROM fmcc_atende_native_license_binding WHERE tenant_id=$1 AND subscription_id=$2",[tenant,f.subscriptionId])).rows[0];
    let current=new Date(now);
    const svc=new AtendeNativeLicenseService(repository,{read:async()=>"reversed_verified"},delivering,()=>current,
      {...env,FMCC_ATENDEVENDEIA_RESTORATION_ENABLED:"true",FMCC_ATENDEVENDEIA_LIFECYCLE_JOBS_ENABLED:"true",FMCC_ATENDEVENDEIA_LIFECYCLE_RECOVERY_ENABLED:"true"});
    const auth=()=>({userId:context.userId,verifiedAt:current});
    const policy=await svc.publishRestorationPolicy(context,auth(),productId,{action:"REFUND_REVOKE",licenseId:b.id,policyId:"refund_stop",expectedVersion:0,enabled:true,approvalReference:"approval:policy"});
    await pool.query("UPDATE fmcc_billing_invoice SET status='refunded' WHERE id=$1",[f.invoiceId]);
    await pool.query("UPDATE fmcc_billing_provider_payment SET status='refunded' WHERE invoice_id=$1",[f.invoiceId]);
    const input={operationId:randomUUID(),licenseId:b.id,runAt:current.toISOString(),expiresAt:new Date(current.getTime()+86400000).toISOString(),approvalReference:"approval:recovery",recoverExpired:true,
      operation:{kind:"RESTORATION",input:{action:"REFUND_REVOKE",operationId:randomUUID(),licenseId:b.id,invoiceId:f.invoiceId,expectedRevision:1,policyId:policy.policy_id,policyVersion:policy.version,approvalReference:"approval:refund",consentReference:null}}};
    await svc.scheduleLifecycleJob(context,auth(),productId,input);const job=await repository.claimLifecycleJob(context,current);expect(job?.id).toBe(input.operationId);
    const q=await svc.requestRestoration(context,auth(),productId,input.operation.input);
    await repository.finishLifecycleJob(context,job!,current,null);
    const stop={jobId:input.operationId,approvalReference:"approval:stop"};
    expect(await svc.disableLifecycleRecovery(context,auth(),productId,stop)).toEqual({jobId:input.operationId,state:"admitted",recoveryDisabled:true});
    expect(await svc.disableLifecycleRecovery(context,auth(),productId,stop)).toEqual({jobId:input.operationId,state:"admitted",recoveryDisabled:true});
    current=new Date(current.getTime()+300001);
    expect((await repository.recoveryPending(tenant,current)).some(x=>x.jobId===input.operationId)).toBe(false);
    await expect(repository.recoverExpiredJob(context,productId,input.operationId,q.commandId!,current)).rejects.toThrow("lifecycle_recovery_denied");
    expect((await outbox(q.commandId!)).state).toBe("pending");
    expect((await svc.inspect(context,productId)).jobs.items).toEqual(expect.arrayContaining([expect.objectContaining({id:input.operationId,recovery_disabled:true})]));
    await svc.retireRestoration(context,auth(),productId,{decisionId:q.decisionId,licenseId:b.id,action:"REFUND_REVOKE",approvalReference:"approval:stop-command"});
  });
  it("C06 scheduler persists exact intent, isolates claims and admits verified refund through worker",async()=>{
    const f=await fixture();await pool.query("UPDATE fmcc_billing_invoice SET period_end='2027-01-01T00:00:00Z' WHERE id=$1",[f.invoiceId]);
    const initial=await queued(f);await service().dispatch(context,proof,productId,initial.commandId);
    const b=(await pool.query("SELECT id FROM fmcc_atende_native_license_binding WHERE tenant_id=$1 AND subscription_id=$2",[tenant,f.subscriptionId])).rows[0];
    let current=new Date(now),reads=0;
    const svc=new AtendeNativeLicenseService(repository,{read:async()=>{reads++;return "reversed_verified";}},
      {exchange:async(_kind,_source,body,check)=>{await check();const answer=result(body);if(answer.receipt)answer.receipt.applied_at=current.toISOString();await check(true);return answer;}},()=>current,
      {...env,FMCC_ATENDEVENDEIA_RESTORATION_ENABLED:"true",FMCC_ATENDEVENDEIA_LIFECYCLE_JOBS_ENABLED:"true"});
    const auth=()=>({userId:context.userId,verifiedAt:current});
    const policy=await svc.publishRestorationPolicy(context,auth(),productId,{action:"REFUND_REVOKE",licenseId:b.id,policyId:"refund_schedule",expectedVersion:0,enabled:true,approvalReference:"approval:policy"});
    const input={operationId:randomUUID(),licenseId:b.id,runAt:new Date(now.getTime()+60000).toISOString(),expiresAt:new Date(now.getTime()+86400000).toISOString(),approvalReference:"approval:schedule",
      operation:{kind:"RESTORATION",input:{action:"REFUND_REVOKE",operationId:randomUUID(),licenseId:b.id,invoiceId:f.invoiceId,expectedRevision:1,policyId:policy.policy_id,policyVersion:policy.version,approvalReference:"approval:refund",consentReference:null}}};
    await expect(svc.scheduleLifecycleJob(context,auth(),productId,input)).resolves.toEqual({jobId:input.operationId,state:"pending"});
    await expect(svc.scheduleLifecycleJob(context,auth(),productId,input)).resolves.toEqual({jobId:input.operationId,state:"pending"});
    await expect(svc.scheduleLifecycleJob(context,auth(),productId,{...input,operationId:randomUUID()})).rejects.toThrow("lifecycle_job_conflict");
    expect(await repository.claimLifecycleJob({...context,tenantId:foreignTenant},current)).toBeNull();
    expect(await repository.claimLifecycleJob(context,current)).toBeNull();
    current=new Date(input.runAt);
    const claims=await Promise.all([repository.claimLifecycleJob(context,current),repository.claimLifecycleJob(context,current)]);
    const claim=claims.find(x=>x!==null);expect(claims.filter(Boolean)).toHaveLength(1);expect(claim?.id).toBe(input.operationId);
    await expect(svc.cancelLifecycleJob(context,auth(),productId,{jobId:input.operationId,approvalReference:"approval:cancel"})).rejects.toThrow("lifecycle_job_cancel_denied");
    current=new Date(current.getTime()+61000);
    await pool.query("UPDATE fmcc_billing_invoice SET status='refunded' WHERE id=$1",[f.invoiceId]);
    await pool.query("UPDATE fmcc_billing_provider_payment SET status='refunded' WHERE invoice_id=$1",[f.invoiceId]);
    const run=await svc.runWorker();expect(run.jobs).toEqual([expect.objectContaining({jobId:input.operationId,state:"admitted",commandId:expect.any(String)})]);
    expect(reads).toBe(1);expect((await pool.query("SELECT lifecycle_status,last_revision FROM fmcc_atende_native_license_binding WHERE id=$1",[b.id])).rows[0]).toEqual({lifecycle_status:"CANCELLED",last_revision:2});
    await svc.runWorker();expect(reads).toBe(1);
    expect((await svc.inspect(context,productId)).jobs.items).toEqual(expect.arrayContaining([expect.objectContaining({id:input.operationId,state:"admitted",attempts:2})]));
  });
  it("enforces tenant, FM actor and immutable commercial offer before native preparation", async () => {
    await expect(service().inspect(context, foreignProduct)).rejects.toThrow();
    await expect(service().publishMapping({ ...context, role: "viewer" }, proof, productId, { planCode: "PRO_R1", localPlanCode: "PRO", sourceRef: "offer:approved-1" })).rejects.toThrow();
    expect((await service().publishMapping(context, proof, productId, { planCode: "PRO_R1", localPlanCode: "PRO", sourceRef: "offer:approved-1" })).id).toBe(mappingId);
    await expect(service().publishMapping(context, proof, productId, { planCode: "PRO_R1", localPlanCode: "BASIC", sourceRef: "offer:approved-1" })).rejects.toThrow("mapping_immutable");
    await expect(pool.query("UPDATE fmcc_atende_native_license_mapping SET local_plan_code='BASIC' WHERE id=$1", [mappingId])).rejects.toThrow("immutable");
    await expect(pool.query("UPDATE fmcc_billing_product_plan SET amount_minor=1 WHERE tenant_id=$1 AND product_id=$2", [tenant, productId])).rejects.toThrow("immutable");
    const f = await fixture();
    await expect(service().prepare(context, proof, foreignProduct, terms(f))).rejects.toThrow();
    await expect(service().prepare(context, proof, productId, { ...terms(f), sourceId: randomUUID() })).rejects.toThrow();
    expect((await pool.query("SELECT count(*)::int n FROM fmcc_atende_native_license_outbox WHERE invoice_id=$1", [f.invoiceId])).rows[0].n).toBe(0);
  });
  it("C06 freezes one next-cycle target offer and creates one pending invoice without mutating the current subscription",async()=>{
    const f=await fixture(),initial=await queued(f);await service().dispatch(context,proof,productId,initial.commandId);
    const b=(await pool.query("SELECT id,last_revision FROM fmcc_atende_native_license_binding WHERE tenant_id=$1 AND subscription_id=$2",[tenant,f.subscriptionId])).rows[0];
    await pool.query("INSERT INTO fmcc_billing_product_plan(tenant_id,product_id,plan_code,name,interval,amount_minor,currency,status) VALUES($1,$2,'PREMIUM_MIGRATION','Premium migration','monthly',29990,'BRL','active')",[tenant,productId]);
    const target=await service().publishMapping(context,proof,productId,{planCode:"PREMIUM_MIGRATION",localPlanCode:"PREMIUM",sourceRef:"offer:migration"});
    const svc=new AtendeNativeLicenseService(repository,paid,delivering,()=>now,{...env,FMCC_ATENDEVENDEIA_MIGRATION_ENABLED:"true"});
    const policy={licenseId:b.id,policyId:"migration_next_cycle",expectedVersion:0,enabled:true,targetMappingId:target.id,approvalReference:"approval:policy"};
    const input={operationId:randomUUID(),licenseId:b.id,expectedRevision:1,targetMappingId:target.id,periodEnd:"2027-02-01T00:00:00.000Z",
      policyId:policy.policyId,policyVersion:1,approvalReference:"approval:migrate",consentReference:"consent:customer"};
    await expect(service().publishMigrationPolicy(context,proof,productId,policy)).rejects.toThrow("migration_disabled");
    await expect(svc.prepareMigration(context,proof,productId,input)).rejects.toThrow("migration_policy_denied");
    const first=await svc.publishMigrationPolicy(context,proof,productId,policy);
    expect(await svc.publishMigrationPolicy(context,proof,productId,policy)).toEqual(first);
    await expect(svc.publishMigrationPolicy(context,proof,productId,{...policy,targetMappingId:randomUUID()})).rejects.toThrow("mapping_missing");
    const [a,replay]=await Promise.all([svc.prepareMigration(context,proof,productId,input),svc.prepareMigration(context,proof,productId,input)]);
    expect(replay).toEqual(a);expect(a.terms).toMatchObject({periodStart:"2027-01-01T00:00:00.000Z",periodEnd:input.periodEnd,amountMinor:29990});
    const invoice=(await pool.query("SELECT * FROM fmcc_billing_invoice WHERE tenant_id=$1 AND id=$2",[tenant,a.invoiceId])).rows[0];
    expect(invoice).toMatchObject({status:"pending",subscription_id:f.subscriptionId,amount_minor:"29990"});
    expect((await pool.query("SELECT plan_code FROM fmcc_billing_subscription WHERE id=$1",[f.subscriptionId])).rows[0].plan_code).toBe("PRO_R1");
    expect((await pool.query("SELECT mapping_id,last_revision FROM fmcc_atende_native_license_binding WHERE id=$1",[b.id])).rows[0]).toEqual({mapping_id:mappingId,last_revision:1});
    expect((await pool.query("SELECT count(*)::int n FROM fmcc_billing_provider_payment WHERE invoice_id=$1",[a.invoiceId])).rows[0].n).toBe(0);
    expect((await pool.query("SELECT count(*)::int n FROM fmcc_atende_native_license_outbox WHERE invoice_id=$1",[a.invoiceId])).rows[0].n).toBe(0);
    await expect(svc.prepareMigration(context,proof,productId,{...input,operationId:randomUUID()})).rejects.toThrow("prior_command_unresolved");
    await expect(svc.prepareMigration(context,proof,productId,{...input,periodEnd:"2027-03-01T00:00:00.000Z"})).rejects.toThrow("operation_conflict");
    await expect(pool.query("UPDATE fmcc_atende_native_migration_policy SET enabled=false WHERE tenant_id=$1 AND license_id=$2",[tenant,b.id])).rejects.toThrow("immutable");
    await expect(svc.verifyAndQueue(context,proof,productId,a.decisionId)).rejects.toThrow("financial_proof_not_applicable");
    await expect(svc.verifyMigration(context,proof,productId,a.decisionId)).rejects.toThrow("migration_not_due");
    // Synthetic PSP settlement. No provider write or real charge.
    await pool.query("UPDATE fmcc_billing_invoice SET status='paid' WHERE id=$1",[a.invoiceId]);
    const paymentId="pay_"+randomUUID();
    await pool.query("INSERT INTO fmcc_billing_provider_payment(tenant_id,invoice_id,gateway_account_id,external_payment_id,status) VALUES($1,$2,$3,$4,'received')",[tenant,a.invoiceId,gatewayId,paymentId]);
    let current=new Date("2027-01-01T00:00:00.000Z"),calls=0;
    const auth=()=>({userId:context.userId,verifiedAt:current});
    const migratedSvc=new AtendeNativeLicenseService(repository,{read:async(_account,expected)=>{
      calls++;expect(expected).toMatchObject({invoiceId:a.invoiceId,amountMinor:29990,paymentId,providerCustomerRef:f.payer});return "settled_verified";
    }},{exchange:async(kind,_source,body,check)=>{
      await check();const answer=result(body);
      if(answer.receipt){
        if(kind==="receipt"){
          const persisted=(await outbox(answer.receipt.command_id)).receipt;
          answer.receipt=persisted;
          const b=(await pool.query("SELECT last_revision,projection_sha256 FROM fmcc_atende_native_license_binding WHERE id=$1",[persisted.license_id])).rows[0];
          answer.current={revision:b.last_revision,projection_sha256:b.projection_sha256,integrity:"CONSISTENT"};
          answer.outcome="ALREADY_APPLIED";
        }else answer.receipt.applied_at=current.toISOString();
      }
      await check(true);return answer;
    }},()=>current,
      {...env,FMCC_ATENDEVENDEIA_MIGRATION_ENABLED:"true"});
    const q=await migratedSvc.verifyMigration(context,auth(),productId,a.decisionId);
    expect(q.state).toBe("pending");expect(q.commandId).not.toBeNull();
    expect(await migratedSvc.verifyMigration(context,auth(),productId,a.decisionId)).toEqual(q);expect(calls).toBe(1);
    const body=parseCommandLicenseMutationBody(Buffer.from((await outbox(q.commandId!)).body));
    expect(body).toMatchObject({action:"MIGRATE_PLAN",revision:2,plan_binding:{mapping_id:target.id},period_start:a.terms.periodStart,period_end:a.terms.periodEnd});
    expect((await pool.query("SELECT plan_code FROM fmcc_billing_subscription WHERE id=$1",[f.subscriptionId])).rows[0].plan_code).toBe("PRO_R1");
    await expect(pool.query("UPDATE fmcc_atende_native_license_binding SET mapping_id=$2 WHERE id=$1",[b.id,target.id])).rejects.toThrow("mapping_transition_denied");
    current=new Date(current.getTime()+300001);
    await expect(migratedSvc.dispatch(context,auth(),productId,q.commandId!)).rejects.toThrow("migration_financial_evidence_denied");
    await expect(migratedSvc.replaceMigration(context,auth(),productId,{priorDecisionId:q.decisionId,input:{...input,operationId:randomUUID()}})).rejects.toThrow("migration_replacement_denied");
    expect(await migratedSvc.retireMigration(context,auth(),productId,{decisionId:q.decisionId,licenseId:b.id,approvalReference:"approval:retire"})).toMatchObject({state:"superseded"});
    const replacement=await migratedSvc.replaceMigration(context,auth(),productId,{priorDecisionId:q.decisionId,input:{...input,operationId:randomUUID()}});
    expect(replacement.invoiceId).toBe(a.invoiceId);expect(replacement.decisionId).not.toBe(q.decisionId);
    expect((await pool.query("SELECT count(*)::int n FROM fmcc_billing_invoice WHERE subscription_id=$1",[f.subscriptionId])).rows[0].n).toBe(2);
    const fresh=await migratedSvc.verifyMigration(context,auth(),productId,replacement.decisionId);
    expect(fresh.commandId).not.toBe(q.commandId);
    expect(await migratedSvc.dispatch(context,auth(),productId,fresh.commandId!)).toMatchObject({state:"delivered",reviewRequired:null});
    expect((await pool.query("SELECT plan_code FROM fmcc_billing_subscription WHERE id=$1",[f.subscriptionId])).rows[0].plan_code).toBe("PREMIUM_MIGRATION");
    expect((await pool.query("SELECT mapping_id,last_revision FROM fmcc_atende_native_license_binding WHERE id=$1",[b.id])).rows[0]).toEqual({mapping_id:target.id,last_revision:2});
    expect(await migratedSvc.reconcile(context,auth(),productId,fresh.commandId!)).toMatchObject({state:"delivered",reviewRequired:null});
    // Historical invoice retains original approved price despite current plan.
    expect(await migratedSvc.reconcile(context,auth(),productId,initial.commandId)).toMatchObject({state:"delivered"});

  });
  it("stores explicit approved periods and has idempotent preparation without accepting client outcomes", async () => {
    const f = await fixture(), input = terms(f), svc = service();
    const [a, b] = await Promise.all([svc.prepare(context, proof, productId, input), svc.prepare(context, proof, productId, input)]);
    expect(a.id).toBe(b.id); expect(a.terms.periodStart).toBe(input.periodStart);
    await expect(svc.prepare(context, proof, productId, { ...input, periodEnd: "2027-03-01T00:00:00.000Z" })).rejects.toThrow("operation_conflict");
    await expect(pool.query("UPDATE fmcc_atende_native_license_decision SET terms=terms || '{\"periodEnd\":\"2099-01-01\"}'::jsonb WHERE id=$1", [a.id])).rejects.toThrow("immutable");
  });
  it("admits only paid + provider received + canonical settled readback", async () => {
    let calls = 0;
    const readback: AtendePaymentReadbackPort = { read: async () => { calls++; return "settled_verified"; } };
    const svc = service(delivering, readback);
    for (const f of [await fixture("pending", "received"), await fixture("paid", "confirmed")]) {
      const d = await svc.prepare(context, proof, productId, terms(f));
      await expect(svc.verifyAndQueue(context, proof, productId, d.id)).rejects.toThrow("canonical_payment_not_settled");
    }
    expect(calls).toBe(0);
    const f = await fixture(), d = await svc.prepare(context, proof, productId, terms(f));
    const confirmed = new AsaasAtendePaymentReadOnlyClient(async () => "synthetic-never-real-key", (async () => new Response(JSON.stringify({
      id: f.paymentId, customer: f.payer, externalReference: f.invoiceId, value: 149.90, billingType: "PIX", deleted: false, status: "CONFIRMED",
    }), { status: 200 })) as typeof fetch);
    expect((await service(delivering, confirmed).verifyAndQueue(context, proof, productId, d.id)).state).toBe("needs_attention");
    expect((await pool.query("SELECT count(*)::int n FROM fmcc_atende_native_license_outbox WHERE invoice_id=$1", [f.invoiceId])).rows[0].n).toBe(0);
    expect((await svc.verifyAndQueue(context, proof, productId, d.id)).state).toBe("pending");
  });
  it("rejects a caller-selected payer and invalidates a canonical payer change during readback", async () => {
    const f = await fixture(), other = await fixture();
    let calls = 0;
    const payment: AtendePaymentReadbackPort = { read: async (_account, expected) => {
      calls++; expect(expected.providerCustomerRef).toBe(f.payer);
      await pool.query("UPDATE fmcc_billing_customer SET external_customer_id=$3 WHERE tenant_id=$1 AND id=$2", [tenant, f.customerId, "cus_" + randomUUID()]);
      return "settled_verified";
    } };
    const svc = service(delivering, payment);
    await expect(svc.prepare(context, proof, productId, { ...terms(f), providerCustomerRef: other.payer })).rejects.toThrow("canonical_payer_mismatch");
    expect(calls).toBe(0);
    const d = await svc.prepare(context, proof, productId, terms(f));
    expect((await svc.verifyAndQueue(context, proof, productId, d.id)).state).toBe("needs_attention");
    expect(calls).toBe(1);
    expect((await pool.query("SELECT count(*)::int n FROM fmcc_atende_native_license_outbox WHERE invoice_id=$1", [f.invoiceId])).rows[0].n).toBe(0);
    await expect(svc.verifyAndQueue(context, proof, productId, d.id)).rejects.toThrow("decision_scope_changed");
  });
  it("invalidates evidence when a canonical payment changes during provider I/O", async () => {
    const f = await fixture();
    const payment: AtendePaymentReadbackPort = { read: async () => {
      await pool.query("UPDATE fmcc_billing_provider_payment SET status='refunded' WHERE tenant_id=$1 AND invoice_id=$2", [tenant, f.invoiceId]); return "settled_verified";
    } };
    const svc = service(delivering, payment), d = await svc.prepare(context, proof, productId, terms(f));
    expect((await svc.verifyAndQueue(context, proof, productId, d.id)).state).toBe("needs_attention");
    expect((await pool.query("SELECT count(*)::int n FROM fmcc_atende_native_license_outbox WHERE invoice_id=$1", [f.invoiceId])).rows[0].n).toBe(0);
  });
  it("rejects sandbox preparation and payment verification before any provider I/O", async () => {
    let calls = 0;
    const payment: AtendePaymentReadbackPort = { read: async () => { calls++; return "settled_verified"; } };
    const svc = service(delivering, payment), prepared = await fixture(), fresh = await fixture();
    const decision = await svc.prepare(context, proof, productId, terms(prepared));
    await pool.query("UPDATE fmcc_billing_gateway_account SET environment='sandbox' WHERE id=$1", [gatewayId]);
    try {
      await expect(svc.prepare(context, proof, productId, terms(fresh))).rejects.toThrow("canonical_scope_denied");
      await expect(svc.verifyAndQueue(context, proof, productId, decision.id)).rejects.toThrow("canonical_scope_denied");
      expect(calls).toBe(0);
      expect((await pool.query("SELECT count(*)::int n FROM fmcc_atende_native_license_decision WHERE invoice_id=$1", [fresh.invoiceId])).rows[0].n).toBe(0);
      expect((await pool.query("SELECT count(*)::int n FROM fmcc_atende_native_license_outbox WHERE invoice_id IN ($1,$2)", [fresh.invoiceId, prepared.invoiceId])).rows[0].n).toBe(0);
    } finally { await pool.query("UPDATE fmcc_billing_gateway_account SET environment='production' WHERE id=$1", [gatewayId]); }
  });
  it("invalidates settled evidence if the gateway becomes sandbox during provider I/O", async () => {
    const f = await fixture();
    const payment: AtendePaymentReadbackPort = { read: async () => {
      await pool.query("UPDATE fmcc_billing_gateway_account SET environment='sandbox' WHERE id=$1", [gatewayId]);
      return "settled_verified";
    } };
    const svc = service(delivering, payment), d = await svc.prepare(context, proof, productId, terms(f));
    try {
      expect((await svc.verifyAndQueue(context, proof, productId, d.id)).state).toBe("needs_attention");
      expect((await pool.query("SELECT count(*)::int n FROM fmcc_atende_native_license_outbox WHERE invoice_id=$1", [f.invoiceId])).rows[0].n).toBe(0);
    } finally { await pool.query("UPDATE fmcc_billing_gateway_account SET environment='production' WHERE id=$1", [gatewayId]); }
  });
  it("blocks dispatch if the gateway becomes sandbox after the command was queued", async () => {
    let calls = 0;
    const transport: AtendeLicenseTransportPort = { exchange: async (_kind, _source, body) => { calls++; return result(body); } };
    const f = await fixture(), svc = service(transport), q = await queued(f, svc);
    await pool.query("UPDATE fmcc_billing_gateway_account SET environment='sandbox' WHERE id=$1", [gatewayId]);
    try {
      await expect(svc.dispatch(context, proof, productId, q.commandId)).rejects.toThrow("canonical_scope_denied");
      expect(calls).toBe(0); expect((await outbox(q.commandId)).state).toBe("blocked");
    } finally { await pool.query("UPDATE fmcc_billing_gateway_account SET environment='production' WHERE id=$1", [gatewayId]); }
  });
  it("preserves a historical ACK but requires review when gateway environment changes during delivery", async () => {
    const transport: AtendeLicenseTransportPort = { exchange: async (_kind, _source, body, check) => {
      await check(); const answer = result(body);
      await pool.query("UPDATE fmcc_billing_gateway_account SET environment='sandbox' WHERE id=$1", [gatewayId]);
      await check(true); return answer;
    } };
    const f = await fixture(), svc = service(transport), q = await queued(f, svc);
    try {
      expect(await svc.dispatch(context, proof, productId, q.commandId)).toMatchObject({ state: "delivered", reviewRequired: "canonical_changed_after_delivery" });
      const o = await outbox(q.commandId); expect(o.receipt.command_id).toBe(q.commandId);
      expect((await pool.query("SELECT review_required FROM fmcc_atende_native_license_binding WHERE id=$1", [o.license_id])).rows[0].review_required).toBe("canonical_changed_after_delivery");
    } finally { await pool.query("UPDATE fmcc_billing_gateway_account SET environment='production' WHERE id=$1", [gatewayId]); }
  });
  it("revalidates invoice period and all decision bindings before admitting the command", async () => {
    const f = await fixture(), svc = service(), d = await svc.prepare(context, proof, productId, terms(f));
    await pool.query("UPDATE fmcc_billing_invoice SET period_end='2027-03-01T00:00:00.000Z' WHERE tenant_id=$1 AND id=$2", [tenant, f.invoiceId]);
    await expect(svc.verifyAndQueue(context, proof, productId, d.id)).rejects.toThrow("decision_scope_changed");
    expect((await pool.query("SELECT count(*)::int n FROM fmcc_atende_native_license_outbox WHERE invoice_id=$1", [f.invoiceId])).rows[0].n).toBe(0);
  });
  it("atomically stores an immutable command and isolates two local SaaS tenants", async () => {
    const a = await fixture(), b = await fixture();
    const [qa, qb] = await Promise.all([queued(a), queued(b)]);
    const oa = await outbox(qa.commandId), ob = await outbox(qb.commandId);
    expect(parseCommandLicenseApplyBody(Buffer.from(oa.body)).scope.local_tenant_id).toBe(a.localTenantId);
    expect(parseCommandLicenseApplyBody(Buffer.from(ob.body)).scope.local_tenant_id).toBe(b.localTenantId);
    expect(oa.license_id).not.toBe(ob.license_id);
    await expect(pool.query("UPDATE fmcc_atende_native_license_outbox SET body='{}' WHERE id=$1", [qa.commandId])).rejects.toThrow("immutable");
    const resultA = await service().dispatch(context, proof, productId, qa.commandId);
    expect(resultA).toMatchObject({ state: "delivered", reviewRequired: null });
    expect((await outbox(qb.commandId)).state).toBe("pending");
    expect((await pool.query("SELECT last_revision FROM fmcc_atende_native_license_binding WHERE id=$1", [oa.license_id])).rows[0].last_revision).toBe(1);
  });
  it("rolls back command admission if its mandatory audit cannot be persisted", async () => {
    const f = await fixture(), svc = service(), d = await svc.prepare(context, proof, productId, terms(f));
    await pool.query(`CREATE FUNCTION synthetic_native_enqueue_audit_failure() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.action='atende.license.command_enqueued' THEN RAISE EXCEPTION 'synthetic_enqueue_audit_failure'; END IF; RETURN NEW; END; $$`);
    await pool.query("CREATE TRIGGER synthetic_native_enqueue_audit_failure BEFORE INSERT ON fmcc_billing_audit_event FOR EACH ROW EXECUTE FUNCTION synthetic_native_enqueue_audit_failure()");
    try {
      await expect(svc.verifyAndQueue(context, proof, productId, d.id)).rejects.toThrow("synthetic_enqueue_audit_failure");
      expect((await pool.query("SELECT count(*)::int n FROM fmcc_atende_native_license_outbox WHERE invoice_id=$1", [f.invoiceId])).rows[0].n).toBe(0);
      expect((await pool.query("SELECT proof_state FROM fmcc_atende_native_license_decision WHERE id=$1", [d.id])).rows[0].proof_state).toBe("checking");
    } finally {
      await pool.query("DROP TRIGGER synthetic_native_enqueue_audit_failure ON fmcc_billing_audit_event");
      await pool.query("DROP FUNCTION synthetic_native_enqueue_audit_failure()");
    }
  });
  it("does not claim or contact the receiver if its durable dispatch audit fails", async () => {
    let sends = 0;
    const transport: AtendeLicenseTransportPort = { exchange: async (_kind, _source, body) => { sends++; return result(body); } };
    const f = await fixture(), svc = service(transport), q = await queued(f, svc);
    await pool.query(`CREATE FUNCTION synthetic_native_dispatch_audit_failure() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.action='atende.license.dispatch_started' THEN RAISE EXCEPTION 'synthetic_dispatch_audit_failure'; END IF; RETURN NEW; END; $$`);
    await pool.query("CREATE TRIGGER synthetic_native_dispatch_audit_failure BEFORE INSERT ON fmcc_billing_audit_event FOR EACH ROW EXECUTE FUNCTION synthetic_native_dispatch_audit_failure()");
    try {
      await expect(svc.dispatch(context, proof, productId, q.commandId)).rejects.toThrow("synthetic_dispatch_audit_failure");
      expect(sends).toBe(0);
      expect(await outbox(q.commandId)).toMatchObject({ state: "pending", attempts: 0, apply_attempts: 0, claim_token: null, lease_until: null });
    } finally {
      await pool.query("DROP TRIGGER synthetic_native_dispatch_audit_failure ON fmcc_billing_audit_event");
      await pool.query("DROP FUNCTION synthetic_native_dispatch_audit_failure()");
    }
  });
  it("retains uncertain delivery when local finalization fails after remote apply", async () => {
    const f = await fixture(), q = await queued(f);
    const isolated = new PostgresAtendeLicenseRepository(pool);
    isolated.pending = async () => [{ id: q.commandId, productId }];
    let sends = 0;
    const transport: AtendeLicenseTransportPort = { exchange: async (_kind, _source, body, check) => {
      await check(false); sends++; const answer = result(body); await check(true); return answer;
    } };
    const svc = new AtendeNativeLicenseService(isolated, paid, transport, () => now, env);
    await pool.query(`CREATE FUNCTION synthetic_native_finalize_failure() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.action='atende.license.application_receipt_recorded' THEN RAISE EXCEPTION 'synthetic_finalize_failure'; END IF; RETURN NEW; END; $$`);
    await pool.query("CREATE TRIGGER synthetic_native_finalize_failure BEFORE INSERT ON fmcc_billing_audit_event FOR EACH ROW EXECUTE FUNCTION synthetic_native_finalize_failure()");
    try {
      expect((await svc.runWorker()).results).toEqual([{ commandId: q.commandId, state: "unknown" }]);
      expect(await outbox(q.commandId)).toMatchObject({ state: "unknown", apply_attempts: 1, claim_token: null, receipt: null });
      expect(sends).toBe(1);
      await expect(svc.dispatch(context, proof, productId, q.commandId)).rejects.toThrow("receipt_reconciliation_required");
      expect(sends).toBe(1);
    } finally {
      await pool.query("DROP TRIGGER synthetic_native_finalize_failure ON fmcc_billing_audit_event");
      await pool.query("DROP FUNCTION synthetic_native_finalize_failure()");
    }
    expect((await svc.reconcile(context, proof, productId, q.commandId)).state).toBe("delivered");
    expect((await outbox(q.commandId)).apply_attempts).toBe(1);
  });
  it("CAS lease prevents duplicate workers and rejects a stale finalizer", async () => {
    const f = await fixture(), q = await queued(f);
    const claims = await Promise.allSettled([repository.claimDelivery(context, productId, q.commandId, "apply", now),
      repository.claimDelivery(context, productId, q.commandId, "apply", now)]);
    expect(claims.filter(c => c.status === "fulfilled")).toHaveLength(1);
    const winner = claims.find(c => c.status === "fulfilled");
    if (winner?.status !== "fulfilled") throw Error("claim_missing");
    await expect(repository.finishDelivery(context, { ...winner.value, claim: randomUUID() }, result(winner.value.outbox.body), now)).rejects.toThrow("delivery_claim_lost");
    const later = new Date(now.getTime() + 45_001);
    await expect(repository.finishDelivery(context, winner.value, result(winner.value.outbox.body), later)).rejects.toThrow("delivery_claim_lost");
    const readClaim = await repository.claimDelivery(context, productId, q.commandId, "receipt", later);
    expect(readClaim.kind).toBe("receipt");
    expect((await repository.finishDelivery(context, readClaim, result(readClaim.outbox.body), later)).state).toBe("delivered");
  });
  it("a lost ACK stays UNKNOWN; NOT_FOUND cannot replace or blindly replay the command", async () => {
    const f = await fixture(); let calls = 0;
    const lost: AtendeLicenseTransportPort = { exchange: async () => { calls++; throw Error("lost ACK after remote commit"); } };
    const svc = service(lost), q = await queued(f, svc);
    expect((await svc.dispatch(context, proof, productId, q.commandId)).state).toBe("unknown");
    await expect(svc.dispatch(context, proof, productId, q.commandId)).rejects.toThrow("receipt_reconciliation_required");
    expect(calls).toBe(1);
    const missing = service({ exchange: async () => ({ outcome: "NOT_FOUND", receipt: null,
      current: { revision: null, projection_sha256: null, integrity: "ABSENT" } }) });
    expect((await missing.reconcile(context, proof, productId, q.commandId)).state).toBe("unknown");
    const next = await nextInvoice(f);
    await expect(service().prepare(context, proof, productId, terms(next))).rejects.toThrow("prior_command_unresolved");
    const afterBackoff = new Date(now.getTime() + 30_001);
    expect((await service(delivering, paid, () => afterBackoff).reconcile(context, proof, productId, q.commandId)).state).toBe("delivered");
    expect((await outbox(q.commandId)).id).toBe(q.commandId);
  });
  it("recovers UNKNOWN with signed NOT_FOUND, a new settlement proof and the exact original command", async () => {
    const f = await fixture(); let at = now, applyCalls = 0;
    const sent: string[] = [];
    const transport: AtendeLicenseTransportPort = { exchange: async (kind, _source, body, check) => {
      await check();
      if (kind === "receipt") return { outcome: "NOT_FOUND", receipt: null, current: { revision: null, projection_sha256: null, integrity: "ABSENT" } };
      sent.push(body); applyCalls++; if (applyCalls === 1) throw Error("first ACK lost");
      const answer = result(body); await check(true); return answer;
    } };
    const svc = service(transport, paid, () => at), q = await queued(f, svc);
    expect((await svc.dispatch(context, proof, productId, q.commandId)).state).toBe("unknown");
    await expect(svc.retryExact(context, proof, productId, q.commandId)).rejects.toThrow("apply_backoff_required");
    expect((await svc.reconcile(context, proof, productId, q.commandId)).state).toBe("unknown");
    await expect(svc.reconcile(context, proof, productId, q.commandId)).rejects.toThrow("receipt_backoff_required");
    at = new Date(now.getTime() + 30_001);
    // Even an equal millisecond timestamp cannot substitute for a new proof generation.
    await expect(svc.retryExact(context, proof, productId, q.commandId)).rejects.toThrow("retry_exact_not_authorized");
    expect((await svc.verifyAndQueue(context, proof, productId, q.decisionId)).state).toBe("unknown");
    expect(await svc.retryExact(context, proof, productId, q.commandId)).toMatchObject({ state: "delivered", reviewRequired: null });
    const o = await outbox(q.commandId);
    expect(o.apply_attempts).toBe(2); expect(o.readback_attempts).toBe(1); expect(o.attempts).toBe(3);
    expect(sent).toHaveLength(2); expect(sent[0]).toBe(sent[1]); expect(o.body).toBe(sent[0]);
    expect(parseCommandLicenseApplyBody(Buffer.from(sent[1])).command_id).toBe(q.commandId);
    expect((await pool.query("SELECT count(*)::int n FROM fmcc_atende_native_license_outbox WHERE invoice_id=$1", [f.invoiceId])).rows[0].n).toBe(1);
  });
  it("persists bounded apply/readback budgets and cannot bypass them with another operation", async () => {
    const f = await fixture(); let at = now;
    const lost: AtendeLicenseTransportPort = { exchange: async kind => {
      if (kind === "apply") throw Error("lost ACK");
      return { outcome: "NOT_FOUND", receipt: null, current: { revision: null, projection_sha256: null, integrity: "ABSENT" } };
    } };
    const svc = service(lost, paid, () => at), q = await queued(f, svc);
    await svc.dispatch(context, proof, productId, q.commandId);
    for (const elapsed of [30_001, 90_002]) {
      await svc.reconcile(context, { ...proof, verifiedAt: at }, productId, q.commandId);
      at = new Date(now.getTime() + elapsed);
      await svc.verifyAndQueue(context, { ...proof, verifiedAt: at }, productId, q.decisionId);
      expect((await svc.retryExact(context, { ...proof, verifiedAt: at }, productId, q.commandId)).state).toBe("unknown");
    }
    expect((await outbox(q.commandId)).apply_attempts).toBe(3);
    at = new Date(now.getTime() + 210_003);
    await svc.reconcile(context, { ...proof, verifiedAt: at }, productId, q.commandId);
    await svc.verifyAndQueue(context, { ...proof, verifiedAt: at }, productId, q.decisionId);
    await expect(svc.retryExact(context, { ...proof, verifiedAt: at }, productId, q.commandId)).rejects.toThrow("apply_budget_exhausted");
    const next = await nextInvoice(f);
    await expect(svc.prepare(context, { ...proof, verifiedAt: at }, productId, terms(next))).rejects.toThrow("prior_command_unresolved");
    for (let i = 3; i < 12; i++) {
      at = new Date(at.getTime() + 300_001);
      await svc.reconcile(context, { ...proof, verifiedAt: at }, productId, q.commandId);
    }
    at = new Date(at.getTime() + 300_001);
    await expect(svc.reconcile(context, { ...proof, verifiedAt: at }, productId, q.commandId)).rejects.toThrow("receipt_budget_exhausted");
    const o = await outbox(q.commandId); expect(o.readback_attempts).toBe(12); expect(o.attempts).toBe(15);
    await expect(pool.query("UPDATE fmcc_atende_native_license_outbox SET apply_attempts=0,attempts=readback_attempts WHERE id=$1", [q.commandId])).rejects.toThrow("budget_immutable");
  });
  it("retains the authenticated historical receipt if money changes after remote application", async () => {
    const f = await fixture();
    const changing: AtendeLicenseTransportPort = { exchange: async (_kind, _source, body, check) => {
      await check(); const receipt = result(body);
      await pool.query("UPDATE fmcc_billing_invoice SET status='refunded' WHERE tenant_id=$1 AND id=$2", [tenant, f.invoiceId]);
      await check(true); return receipt;
    } };
    const svc = service(changing), q = await queued(f, svc);
    expect(await svc.dispatch(context, proof, productId, q.commandId)).toMatchObject({ state: "delivered", reviewRequired: "canonical_changed_after_delivery" });
    const o = await outbox(q.commandId); expect(o.receipt.command_id).toBe(q.commandId);
    expect((await pool.query("SELECT review_required FROM fmcc_atende_native_license_binding WHERE id=$1", [o.license_id])).rows[0].review_required).toBe("canonical_changed_after_delivery");
    expect((await pool.query("SELECT count(*)::int n FROM fmcc_billing_audit_event WHERE tenant_id=$1 AND subject_id=$2 AND action='atende.license.compensation_review_required'", [tenant, q.commandId])).rows[0].n).toBe(1);
  });
  it("allows only contiguous extension and keeps old receipt distinct from current revision after expiry", async () => {
    const f = await fixture(), first = await queued(f); await service().dispatch(context, proof, productId, first.commandId);
    const extension = await nextInvoice(f), extensionTerms = { ...terms(extension), periodStart: "2027-01-01T00:00:00.000Z", periodEnd: "2027-02-01T00:00:00.000Z" };
    const d = await service().prepare(context, proof, productId, extensionTerms);
    const q = await service().verifyAndQueue(context, proof, productId, d.id); await service().dispatch(context, proof, productId, q.commandId!);
    const current = await outbox(q.commandId!), original = await outbox(first.commandId);
    const historical: AtendeLicenseTransportPort = { exchange: async (_kind, _source, body, check) => {
      await check(); const response = result(body); response.current = current.current_projection; await check(true); return response;
    } };
    const expired = new Date("2027-03-01T00:00:00.000Z"), lateProof = { ...proof, verifiedAt: expired };
    expect(await service(historical, paid, () => expired).reconcile(context, lateProof, productId, first.commandId))
      .toMatchObject({ state: "delivered", reviewRequired: null });
    expect((await outbox(first.commandId)).receipt).toEqual(original.receipt);
    expect((await pool.query("SELECT last_revision FROM fmcc_atende_native_license_binding WHERE id=$1", [original.license_id])).rows[0].last_revision).toBe(2);
    const next = await nextInvoice(f);
    await expect(service(delivering, paid, () => expired).prepare(context, lateProof, productId,
      { ...terms(next), periodStart: "2027-02-01T00:00:00.000Z", periodEnd: "2027-04-01T00:00:00.000Z" })).rejects.toThrow("same_plan_active_extension_required");
  });
  it("C06 renews after natural expiration with one frozen command, rejects refund of prior settlement",async()=>{
    const f=await fixture(),first=await queued(f);await service().dispatch(context,proof,productId,first.commandId);
    const next=await nextInvoice(f),end="2027-02-01T00:00:00.000Z",at=new Date("2027-01-02T00:00:00.000Z"),lateProof={...proof,verifiedAt:at};
    await pool.query("UPDATE fmcc_billing_invoice SET period_end=$3 WHERE tenant_id=$1 AND id=$2",[tenant,next.invoiceId,end]);
    const input:AtendePrepareInput={...terms(next),periodStart:"2027-01-01T00:00:00.000Z",periodEnd:end,lifecycleOperation:"RENEW"};
    const svc=service(delivering,paid,()=>at);
    await pool.query("UPDATE fmcc_billing_provider_payment SET status='refunded' WHERE tenant_id=$1 AND invoice_id=$2",[tenant,f.invoiceId]);
    await expect(svc.prepare(context,lateProof,productId,input)).rejects.toThrow("renewal_predecessor_review_required");
    await pool.query("UPDATE fmcc_billing_provider_payment SET status='received' WHERE tenant_id=$1 AND invoice_id=$2",[tenant,f.invoiceId]);
    const [a,b]=await Promise.all([svc.prepare(context,lateProof,productId,input),svc.prepare(context,lateProof,productId,input)]);
    expect(a.id).toBe(b.id);
    const q=await svc.verifyAndQueue(context,lateProof,productId,a.id);
    const frozen=await outbox(q.commandId!);expect(JSON.parse(frozen.body)).toMatchObject({schema_version:"atendevendeia.command.license.renew.v1",revision:2,expected_revision:1,period_end:end});
    expect(await svc.dispatch(context,lateProof,productId,q.commandId!)).toMatchObject({state:"delivered",reviewRequired:null});
    expect((await pool.query("SELECT last_revision FROM fmcc_atende_native_license_binding WHERE id=$1",[frozen.license_id])).rows[0].last_revision).toBe(2);
  });
  it("C06 renews expired proof only on the original unattempted authorized command",async()=>{
    const f=await fixture(),first=await queued(f);await service().dispatch(context,proof,productId,first.commandId);
    const next=await nextInvoice(f),end="2027-02-01T00:00:00.000Z";
    let current=new Date("2027-01-02T00:00:00.000Z"),reads=0,deliveries=0;
    await pool.query("UPDATE fmcc_billing_invoice SET period_end=$3 WHERE tenant_id=$1 AND id=$2",[tenant,next.invoiceId,end]);
    const flags={...env,FMCC_ATENDEVENDEIA_LIFECYCLE_JOBS_ENABLED:"true",FMCC_ATENDEVENDEIA_LIFECYCLE_RECOVERY_ENABLED:"true",FMCC_ATENDEVENDEIA_LICENSE_RECONCILIATION_ENABLED:"true"};
    const svc=new AtendeNativeLicenseService(repository,{read:async()=>{reads++;return "settled_verified";}},
      {exchange:async(_kind,_source,body,check)=>{deliveries++;await check();const answer=result(body);if(answer.receipt)answer.receipt.applied_at=current.toISOString();await check(true);return answer;}},()=>current,flags);
    const auth=()=>({...proof,verifiedAt:current});
    const d=await svc.prepare(context,auth(),productId,{...terms(next),periodStart:"2027-01-01T00:00:00.000Z",periodEnd:end,lifecycleOperation:"RENEW"});
    const input={operationId:randomUUID(),licenseId:d.license_id,runAt:current.toISOString(),expiresAt:new Date(current.getTime()+86400000).toISOString(),
      approvalReference:"approval:renew-proof-recovery",recoverExpired:true,operation:{kind:"RENEW_PROOF",decisionId:d.id}};
    await svc.scheduleLifecycleJob(context,auth(),productId,input);
    const job=await repository.claimLifecycleJob(context,current);expect(job?.id).toBe(input.operationId);
    const q=await svc.verifyAndQueue(context,auth(),productId,d.id);
    await repository.finishLifecycleJob(context,job!,current,null);
    const frozen=await outbox(q.commandId!);
    expect(await repository.renewalRecoveryPending(tenant,current)).toEqual([]);
    current=new Date(current.getTime()+300001);
    expect(await repository.renewalRecoveryPending(foreignTenant,current)).toEqual([]);
    expect(await repository.renewalRecoveryPending(tenant,current)).toEqual([expect.objectContaining({jobId:input.operationId,commandId:q.commandId,decisionId:d.id})]);
    await expect(repository.claimProof(context,productId,d.id,current,input.operationId)).rejects.toThrow("lifecycle_recovery_denied");
    const run=await svc.runWorker();
    expect(run.recovery).toEqual([expect.objectContaining({jobId:input.operationId,state:"pending"})]);
    expect(reads).toBe(2);expect(deliveries).toBe(0);
    expect(await outbox(q.commandId!)).toMatchObject({id:frozen.id,decision_id:frozen.decision_id,invoice_id:frozen.invoice_id,body:frozen.body,body_sha256:frozen.body_sha256,state:"pending",attempts:0});
    expect(await repository.renewalRecoveryPending(tenant,current)).toEqual([]);
    await svc.runWorker();
    expect(deliveries).toBe(1);expect((await outbox(q.commandId!)).state).toBe("delivered");
    expect((await pool.query("SELECT count(*)::int n FROM fmcc_billing_invoice WHERE tenant_id=$1 AND subscription_id=$2",[tenant,f.subscriptionId])).rows[0].n).toBe(2);
    expect((await pool.query("SELECT last_revision FROM fmcc_atende_native_license_binding WHERE id=$1",[frozen.license_id])).rows[0].last_revision).toBe(2);
  });
  async function renewalRecoveryFixture(windowMs=86400000,recoverExpired=true){
    const f=await fixture(),first=await queued(f);await service().dispatch(context,proof,productId,first.commandId);
    const next=await nextInvoice(f),end="2027-02-01T00:00:00.000Z",at=new Date("2027-01-02T00:00:00.000Z");
    await pool.query("UPDATE fmcc_billing_invoice SET period_end=$3 WHERE tenant_id=$1 AND id=$2",[tenant,next.invoiceId,end]);
    const svc=service(delivering,paid,()=>at),auth={...proof,verifiedAt:at};
    const d=await svc.prepare(context,auth,productId,{...terms(next),periodStart:"2027-01-01T00:00:00.000Z",periodEnd:end,lifecycleOperation:"RENEW"});
    const input={operationId:randomUUID(),licenseId:d.license_id,runAt:at.toISOString(),expiresAt:new Date(at.getTime()+windowMs).toISOString(),
      approvalReference:"approval:renew-recovery-negative",recoverExpired,operation:{kind:"RENEW_PROOF" as const,decisionId:d.id}};
    await repository.scheduleLifecycleJob(context,productId,input,at);
    const job=await repository.claimLifecycleJob(context,at);expect(job?.id).toBe(input.operationId);
    const q=await svc.verifyAndQueue(context,auth,productId,d.id);await repository.finishLifecycleJob(context,job!,at,null);
    const worker={...context,userId:"system-atende-license-worker"};
    return {f,next,d,input,at,worker,commandId:q.commandId!,jobId:input.operationId,expired:new Date(at.getTime()+300001)};
  }
  it("C06 renewal recovery rejects expired approval and concurrent claims, and cannot finish after withdrawal",async()=>{
    const x=await renewalRecoveryFixture();
    await repository.blockBeforeDelivery(context,productId,x.commandId,"fresh_settlement_required");
    const claims=await Promise.allSettled([repository.claimProof(x.worker,productId,x.d.id,x.expired,x.jobId),repository.claimProof(x.worker,productId,x.d.id,x.expired,x.jobId)]);
    const winners=claims.flatMap(c=>c.status==="fulfilled"?[c.value]:[]);
    expect(winners).toHaveLength(1);
    await repository.disableLifecycleRecovery(context,productId,{jobId:x.jobId,approvalReference:"approval:withdraw"},x.expired);
    await expect(repository.completeProof(x.worker,winners[0],"settled_verified",x.expired)).rejects.toThrow("lifecycle_recovery_denied");
    expect((await repository.renewalRecoveryPending(tenant,x.expired)).some(j=>j.jobId===x.jobId)).toBe(false);
    expect(await outbox(x.commandId)).toMatchObject({state:"blocked",attempts:0,receipt:null});
    const y=await renewalRecoveryFixture(310000);
    await repository.blockBeforeDelivery(context,productId,y.commandId,"fresh_settlement_required");
    const claim=await repository.claimProof(y.worker,productId,y.d.id,y.expired,y.jobId);
    const cutoff=new Date(y.input.expiresAt);
    await expect(repository.completeProof(y.worker,claim,"settled_verified",cutoff)).rejects.toThrow("lifecycle_recovery_denied");
    expect((await repository.renewalRecoveryPending(tenant,cutoff)).some(j=>j.jobId===y.jobId)).toBe(false);
    expect(await outbox(y.commandId)).toMatchObject({state:"blocked",attempts:0,receipt:null});
  });
  it("C06 renewal recovery excludes absent consent, foreign scope and uncertain apply",async()=>{
    const a=await renewalRecoveryFixture(86400000,false);
    await repository.blockBeforeDelivery(context,productId,a.commandId,"fresh_settlement_required");
    await expect(repository.claimProof(a.worker,productId,a.d.id,a.expired,a.jobId)).rejects.toThrow("lifecycle_recovery_denied");
    const x=await renewalRecoveryFixture();
    await expect(repository.claimProof({...x.worker,tenantId:foreignTenant},foreignProduct,x.d.id,x.expired,x.jobId)).rejects.toThrow();
    const claim=await repository.claimDelivery(x.worker,productId,x.commandId,"apply",x.at);
    await repository.finishDelivery(x.worker,claim,null,x.at);
    expect(await outbox(x.commandId)).toMatchObject({state:"unknown",apply_attempts:1,receipt:null});
    expect((await repository.renewalRecoveryPending(tenant,x.expired)).some(j=>j.jobId===x.jobId)).toBe(false);
    await expect(repository.claimProof(x.worker,productId,x.d.id,x.expired,x.jobId)).rejects.toThrow("lifecycle_recovery_denied");
    expect(await outbox(x.commandId)).toMatchObject({state:"unknown",apply_attempts:1,receipt:null});
  });
  it("C06 renewal recovery shares one bounded budget across failed preflight and financial readback",async()=>{
    const x=await renewalRecoveryFixture();
    await repository.blockBeforeDelivery(context,productId,x.commandId,"fresh_settlement_required");
    let current=x.expired;
    await pool.query("UPDATE fmcc_billing_provider_payment SET status='refunded' WHERE tenant_id=$1 AND invoice_id=$2",[tenant,x.f.invoiceId]);
    await expect(repository.claimProof(x.worker,productId,x.d.id,current,x.jobId)).rejects.toThrow("renewal_predecessor_review_required");
    await repository.recordRecoveryFailure(x.worker,productId,x.jobId,current,"renewal_predecessor_review_required");
    await repository.recordRecoveryFailure(x.worker,productId,x.jobId,current,"renewal_predecessor_review_required");
    expect((await repository.renewalRecoveryPending(tenant,current)).some(j=>j.jobId===x.jobId)).toBe(false);
    await pool.query("UPDATE fmcc_billing_provider_payment SET status='received' WHERE tenant_id=$1 AND invoice_id=$2",[tenant,x.f.invoiceId]);
    current=new Date(current.getTime()+900000);
    for(let n=1;n<12;n++){
      expect((await repository.renewalRecoveryPending(tenant,current)).some(j=>j.jobId===x.jobId)).toBe(true);
      const claim=await repository.claimProof(x.worker,productId,x.d.id,current,x.jobId);
      expect(await repository.completeProof(x.worker,claim,"needs_attention",current)).toMatchObject({commandId:null,state:"needs_attention"});
      await repository.recordRecoveryFailure(x.worker,productId,x.jobId,current,"financial_evidence_pending");
      await expect(repository.claimProof(x.worker,productId,x.d.id,current,x.jobId)).rejects.toThrow("lifecycle_recovery_denied");
      current=new Date(current.getTime()+900000);
    }
    expect((await repository.renewalRecoveryPending(tenant,current)).some(j=>j.jobId===x.jobId)).toBe(false);
    await expect(repository.claimProof(x.worker,productId,x.d.id,current,x.jobId)).rejects.toThrow("lifecycle_recovery_denied");
    const view=await repository.inspect(context,productId);
    expect(view.jobs.items).toEqual(expect.arrayContaining([expect.objectContaining({id:x.jobId,renewal_recovery_attempts:12,recovery_completed:false})]));
    expect(await outbox(x.commandId)).toMatchObject({state:"blocked",attempts:0,receipt:null});
  });
  it("C06 canonical renewal preparation issues exactly one local invoice on the existing subscription", async () => {
    const f=await fixture(), first=await queued(f);
    await service().dispatch(context,proof,productId,first.commandId);
    const billing=new ProductBillingAuthorityService(new PostgresProductBillingAuthorityRepository());
    const input={externalTenantId:f.localTenantId,planCode:"PRO_R1",idempotencyKey:randomUUID(),renewal:{
      expectedRevision:1,periodStart:"2027-01-01T00:00:00.000Z",periodEnd:"2027-02-01T00:00:00.000Z",approvalReference:"contract:c06-renewal-fixture"}};
    const previous=process.env.FMCC_ATENDEVENDEIA_RENEWAL_INVOICE_ENABLED;
    try {
      delete process.env.FMCC_ATENDEVENDEIA_RENEWAL_INVOICE_ENABLED;
      await expect(billing.prepareSubscriptionInvoice(context,productId,input)).rejects.toThrow("renewal_invoice_not_authorized");
      process.env.FMCC_ATENDEVENDEIA_RENEWAL_INVOICE_ENABLED="true";
      const results=await Promise.all([billing.prepareSubscriptionInvoice(context,productId,input),billing.prepareSubscriptionInvoice(context,productId,input)]);
      expect(results[0].invoiceId).toBe(results[1].invoiceId);
      expect(results.map(x=>x.idempotentReplay).sort()).toEqual([false,true]);
      expect(results[0]).toMatchObject({subscriptionId:f.subscriptionId,amountMinor:14990,invoiceStatus:"pending"});
      await expect(billing.prepareSubscriptionInvoice(context,productId,{...input,idempotencyKey:randomUUID()})).rejects.toThrow("renewal_invoice_exists");
      await expect(billing.prepareSubscriptionInvoice(context,productId,{...input,renewal:{...input.renewal,periodEnd:"2027-03-01T00:00:00.000Z"}})).rejects.toThrow("idempotency_conflict");
      const invoice=results[0].invoiceId;
      expect((await pool.query("SELECT period_end,subscription_id,status FROM fmcc_billing_invoice WHERE tenant_id=$1 AND id=$2",[tenant,invoice])).rows[0]).toMatchObject({period_end:new Date(input.renewal.periodEnd),subscription_id:f.subscriptionId,status:"pending"});
      expect((await pool.query("SELECT count(*)::int n FROM fmcc_billing_subscription WHERE tenant_id=$1 AND customer_id=$2",[tenant,f.customerId])).rows[0].n).toBe(1);
      expect((await pool.query("SELECT count(*)::int n FROM fmcc_billing_provider_payment WHERE tenant_id=$1 AND invoice_id=$2",[tenant,invoice])).rows[0].n).toBe(0);
      expect((await pool.query("SELECT count(*)::int n FROM fmcc_atende_native_license_outbox WHERE tenant_id=$1 AND invoice_id=$2",[tenant,invoice])).rows[0].n).toBe(0);
      // Synthetic payment evidence only: never invoke a payment gateway.
      await pool.query("UPDATE fmcc_billing_invoice SET status='paid' WHERE tenant_id=$1 AND id=$2",[tenant,invoice]);
      await pool.query("INSERT INTO fmcc_billing_provider_payment(tenant_id,invoice_id,gateway_account_id,external_payment_id,status) VALUES($1,$2,$3,$4,'received')",[tenant,invoice,gatewayId,"pay_"+randomUUID()]);
      const late=new Date("2027-01-02T00:00:00.000Z"),lateProof={...proof,verifiedAt:late},svc=service(delivering,paid,()=>late);
      const d=await svc.prepare(context,lateProof,productId,{...terms({...f,invoiceId:invoice}),periodStart:input.renewal.periodStart,periodEnd:input.renewal.periodEnd,lifecycleOperation:"RENEW"});
      const q=await svc.verifyAndQueue(context,lateProof,productId,d.id);
      expect(await svc.dispatch(context,lateProof,productId,q.commandId!)).toMatchObject({state:"delivered",reviewRequired:null});
    } finally {if(previous===undefined)delete process.env.FMCC_ATENDEVENDEIA_RENEWAL_INVOICE_ENABLED;else process.env.FMCC_ATENDEVENDEIA_RENEWAL_INVOICE_ENABLED=previous;}
  });
  it("kills dispatch and preflight after source revocation, fresh-proof expiry or disabled flags", async () => {
    const f = await fixture(), q = await queued(f);
    await pool.query("UPDATE fmcc_source_definition SET status='revoked' WHERE id=$1", [sourceId]);
    try { await expect(service().dispatch(context, proof, productId, q.commandId)).rejects.toThrow("source_binding_denied"); }
    finally { await pool.query("UPDATE fmcc_source_definition SET status='configured' WHERE id=$1", [sourceId]); }
    expect((await outbox(q.commandId)).state).toBe("blocked");
    expect(await service().verifyAndQueue(context, proof, productId, q.decisionId)).toMatchObject({ commandId: q.commandId, state: "pending" });
    const stale = new Date(now.getTime() + 300_001);
    await expect(service(delivering, paid, () => stale).dispatch(context, { ...proof, verifiedAt: stale }, productId, q.commandId)).rejects.toThrow("fresh_settlement_required");
    const off = new AtendeNativeLicenseService(repository, paid, delivering, () => now, { NODE_ENV: "test" });
    await expect(off.dispatch(context, proof, productId, q.commandId)).rejects.toThrow("sender_disabled");
    expect((await outbox(q.commandId)).attempts).toBe(0);
  });
  it("reads one database-enforced read-only snapshot while billing changes concurrently", async () => {
    const auditBefore = (await pool.query("SELECT count(*)::int n FROM fmcc_billing_audit_event WHERE tenant_id=$1", [tenant])).rows[0].n;
    const client = await pool.connect(); let changed = false;
    const snapshotPool = { connect: async () => new Proxy(client, { get(target, property) {
      if (property === "release") return target.release.bind(target);
      if (property !== "query") return Reflect.get(target, property);
      return async (sql: string, parameters?: unknown[]) => {
        const response = await target.query(sql, parameters);
        if (!changed && sql.includes("FROM fmcc_atende_native_license_mapping")) {
          changed = true;
          expect((await target.query("SHOW transaction_read_only")).rows[0].transaction_read_only).toBe("on");
          await pool.query("UPDATE fmcc_billing_product_plan SET status='inactive' WHERE tenant_id=$1 AND product_id=$2", [tenant, productId]);
        }
        return response;
      };
    } }) } as unknown as pg.Pool;
    try {
      const snapshot = await new PostgresAtendeLicenseRepository(snapshotPool).inspect(context, productId);
      expect(changed).toBe(true); expect(new Date(snapshot.asOf).toISOString()).toBe(snapshot.asOf);
      expect(snapshot.options.plans.find(plan => plan.planCode === "PRO_R1")?.status).toBe("active");
      expect((await pool.query("SELECT status FROM fmcc_billing_product_plan WHERE tenant_id=$1 AND product_id=$2", [tenant, productId])).rows[0].status).toBe("inactive");
      expect((await pool.query("SELECT count(*)::int n FROM fmcc_billing_audit_event WHERE tenant_id=$1", [tenant])).rows[0].n).toBe(auditBefore);
    } finally { await pool.query("UPDATE fmcc_billing_product_plan SET status='active' WHERE tenant_id=$1 AND product_id=$2", [tenant, productId]); }
  });
  it("keeps exact scoped queue totals when recent command, decision and invoice lists are truncated", async () => {
    for (let index = 0; index < 101; index++) await queued(await fixture());
    const snapshot = await service().inspect(context, productId);
    expect(snapshot.commands).toHaveLength(100); expect(snapshot.decisions).toHaveLength(100);
    expect(snapshot.truncated).toMatchObject({ commands: true, decisions: true });
    expect(snapshot.options.invoices).toHaveLength(100); expect(snapshot.options.truncated.invoices).toBe(true);
    const totals = (await pool.query("SELECT state,count(*)::int n FROM fmcc_atende_native_license_outbox WHERE tenant_id=$1 AND product_id=$2 GROUP BY state", [tenant, productId])).rows;
    for (const row of totals) expect(snapshot.deliveryTotals[row.state as keyof typeof snapshot.deliveryTotals]).toBe(row.n);
    expect(Object.values(snapshot.deliveryTotals).reduce((sum, count) => sum + count, 0)).toBeGreaterThan(100);
    await expect(service().inspect(context, foreignProduct)).rejects.toThrow();
  }, 20_000);
  it("exposes only the exact immutable receiver handoff and fails closed on corrupt command bytes", async () => {
    const f = await fixture(), q = await queued(f), o = await outbox(q.commandId);
    const request = parseCommandLicenseApplyBody(Buffer.from(o.body));
    const view = await service().inspect(context, productId), command = view.commands.find(c => c.id === q.commandId);
    expect(command?.receiverHandoff).toEqual({ scope: request.scope, licenseId: request.license_id, planBinding: request.plan_binding,
      expectedProjectionSha256: request.expected_projection_sha256, adoptionReference: request.adoption_reference });
    expect(command).not.toHaveProperty("body"); expect(JSON.stringify(command?.receiverHandoff)).not.toMatch(/secretFile|keyIds|approvalReference|generation/);
    await expect(service().inspect(context, foreignProduct)).rejects.toThrow();
    const corrupt = await fixture(), d = await service().prepare(context, proof, productId, terms(corrupt));
    await pool.query(`INSERT INTO fmcc_atende_native_license_outbox(id,tenant_id,product_id,license_id,decision_id,invoice_id,revision,body,body_sha256)
      VALUES($1,$2,$3,$4,$5,$6,1,'{}',$7)`, [d.command_id, tenant, productId, d.license_id, d.id, d.invoice_id, commandLicenseSha256("{}")]);
    await expect(service().inspect(context, productId)).rejects.toThrow("outbox_integrity_invalid");
    // Remove only the intentionally corrupt synthetic row so subsequent scenarios are independent.
    await pool.query("DELETE FROM fmcc_atende_native_license_outbox WHERE tenant_id=$1 AND id=$2", [tenant,d.command_id]);
  });
  it("C06 receipt worker resolves a lost response without any second apply and honors opt-in/backoff", async () => {
    const q=await queued(await fixture());
    const calls: { kind: string; id: string }[]=[];
    const transport: AtendeLicenseTransportPort={ exchange: async (kind,_source,body,check)=>{
      const req=parseCommandLicenseApplyBody(Buffer.from(body));
      calls.push({kind,id:req.command_id}); await check();
      if(kind==="apply")throw Error("simulated_lost_response_after_remote_commit");
      await check(true);return result(body);
    }};
    const svc=service(transport);
    expect((await svc.dispatch(context,proof,productId,q.commandId)).state).toBe("unknown");
    const isolatedClock=()=>new Date(now.getTime()+300_001);
    const worker=new AtendeNativeLicenseService(repository,paid,transport,isolatedClock,
      {...env,FMCC_ATENDEVENDEIA_LICENSE_RECONCILIATION_ENABLED:"true"});
    const disabled=new AtendeNativeLicenseService(repository,paid,transport,isolatedClock,env);
    await disabled.runWorker();
    expect(calls.filter(c=>c.id===q.commandId).map(c=>c.kind)).toEqual(["apply"]);
    // The shared test tenant may contain older unresolved commands. The
    // bounded selector is tested directly; repeated ticks cannot resend apply.
    expect((await repository.reconciliationPending(tenant,isolatedClock(),10)).every(x=>x.productId===productId)).toBe(true);
    for(let i=0;i<5&&(await outbox(q.commandId)).state!=="delivered";i++)await worker.runWorker();
    expect((await outbox(q.commandId)).state).toBe("delivered");
    expect(calls.filter(c=>c.id===q.commandId).map(c=>c.kind)).toEqual(["apply","receipt"]);
    await worker.runWorker();
    expect(calls.filter(c=>c.id===q.commandId)).toHaveLength(2);
    expect((await repository.reconciliationPending(foreignTenant,isolatedClock())).some(x=>x.id===q.commandId)).toBe(false);
  });

  it("C06 stores native suspension policy and due date in independent immutable revisions",async()=>{
    const f=await fixture(),initial=await queued(f);await service().dispatch(context,proof,productId,initial.commandId);
    const b=(await pool.query("SELECT id FROM fmcc_atende_native_license_binding WHERE tenant_id=$1 AND subscription_id=$2",[tenant,f.subscriptionId])).rows[0];
    const next=await nextInvoice(f);
    await pool.query("UPDATE fmcc_billing_invoice SET status='pending',period_end='2027-02-01T00:00:00Z' WHERE id=$1",[next.invoiceId]);
    await pool.query("UPDATE fmcc_billing_provider_payment SET status='pending' WHERE invoice_id=$1",[next.invoiceId]);
    const svc=new AtendeNativeLicenseService(repository,paid,delivering,()=>now,{...env,FMCC_ATENDEVENDEIA_SUSPENSION_ENABLED:"true"});
    const policy={licenseId:b.id,policyId:"suspend_native",expectedVersion:0,enabled:true,approvalReference:"approval:calendar",
      calendar:{authority:"fm_governed_business_calendar",revision:"calendar-2027-01",timezone:"America/Sao_Paulo",validFrom:"2027-01-01",validThrough:"2027-02-01",holidays:[]}};
    const due={licenseId:b.id,invoiceId:next.invoiceId,expectedVersion:0,dueDate:"2027-01-01",approvalReference:"approval:due"};
    await expect(service().publishSuspendPolicy(context,proof,productId,policy)).rejects.toThrow("suspension_disabled");
    await expect(svc.publishSuspendDue(context,proof,productId,{...due,invoiceId:f.invoiceId})).rejects.toThrow("suspension_invoice_denied");
    const a=await svc.publishSuspendPolicy(context,proof,productId,policy);
    expect(a.version).toBe(1);expect(await svc.publishSuspendPolicy(context,proof,productId,policy)).toEqual(a);
    const first=await svc.publishSuspendDue(context,proof,productId,due);
    expect(first.due_date).toBe(due.dueDate);expect(await svc.publishSuspendDue(context,proof,productId,due)).toEqual(first);
    await expect(svc.publishSuspendDue(context,proof,productId,{...due,dueDate:"2027-01-02"})).rejects.toThrow("suspension_due_conflict");
    await expect(svc.publishSuspendPolicy(context,proof,productId,{...policy,expectedVersion:1,calendar:{...policy.calendar,holidays:["2027-01-02"]}})).rejects.toThrow("suspension_calendar_conflict");
    const otherCalendar={...policy.calendar,revision:"calendar-2027-01-r2"};
    expect((await svc.publishSuspendPolicy(context,proof,productId,{...policy,expectedVersion:1,calendar:otherCalendar})).version).toBe(2);
    await expect(svc.publishSuspendPolicy(context,proof,productId,{...policy,expectedVersion:2,calendar:{...policy.calendar,holidays:["2027-01-02"]}})).rejects.toThrow("suspension_calendar_conflict");
    expect((await svc.publishSuspendDue(context,proof,productId,{...due,expectedVersion:1,dueDate:"2027-01-02"})).version).toBe(2);
    await expect(pool.query("UPDATE fmcc_atende_native_suspend_due SET due_date='2027-01-03' WHERE tenant_id=$1 AND invoice_id=$2",[tenant,next.invoiceId])).rejects.toThrow("immutable");
    await expect(pool.query("UPDATE fmcc_atende_native_suspend_policy SET enabled=false WHERE tenant_id=$1 AND license_id=$2",[tenant,b.id])).rejects.toThrow("immutable");
  });
  it("C06 rejects unconfirmed refund, duplicate coverage and preserves current binding until receipt",async()=>{
    const settled=await fixture();
    await pool.query("UPDATE fmcc_billing_invoice SET period_end='2027-01-01T00:00:00Z' WHERE id=$1",[settled.invoiceId]);
    const q=await queued(settled);await service().dispatch(context,proof,productId,q.commandId);
    const b=(await pool.query("SELECT id FROM fmcc_atende_native_license_binding WHERE tenant_id=$1 AND subscription_id=$2",[tenant,settled.subscriptionId])).rows[0];
    let outcome:"reversed_verified"|"settled_verified"="settled_verified";
    const svc=new AtendeNativeLicenseService(repository,{read:async()=>outcome},delivering,()=>now,{...env,FMCC_ATENDEVENDEIA_RESTORATION_ENABLED:"true"});
    const policy={action:"REFUND_REVOKE",licenseId:b.id,policyId:"refund_native",expectedVersion:0,enabled:true,approvalReference:"approval:refund-policy"};
    await expect(service().publishRestorationPolicy(context,proof,productId,policy)).rejects.toThrow("restoration_disabled");
    const p=await svc.publishRestorationPolicy(context,proof,productId,policy);
    expect(await svc.publishRestorationPolicy(context,proof,productId,policy)).toEqual(p);
    const input={action:"REFUND_REVOKE",operationId:randomUUID(),licenseId:b.id,invoiceId:settled.invoiceId,expectedRevision:1,
      policyId:p.policy_id,policyVersion:p.version,approvalReference:"approval:reviewed-refund",consentReference:null};
    await expect(svc.requestRestoration(context,proof,productId,input)).rejects.toThrow("refund_revocation_terms_denied");
    await pool.query("UPDATE fmcc_billing_invoice SET status='refunded' WHERE id=$1",[settled.invoiceId]);
    await pool.query("UPDATE fmcc_billing_provider_payment SET status='refunded' WHERE invoice_id=$1",[settled.invoiceId]);
    expect((await svc.requestRestoration(context,proof,productId,input)).state).toBe("needs_attention");
    outcome="reversed_verified";
    const a=await svc.requestRestoration(context,proof,productId,input);
    expect(a.state).toBe("pending");expect(await svc.requestRestoration(context,proof,productId,input)).toEqual(a);
    expect((await pool.query("SELECT lifecycle_status FROM fmcc_atende_native_license_binding WHERE id=$1",[b.id])).rows[0].lifecycle_status).toBe("ACTIVE");
    await expect(pool.query("UPDATE fmcc_atende_native_license_binding SET lifecycle_status='CANCELLED' WHERE id=$1",[b.id])).rejects.toThrow("lifecycle_transition_denied");
    expect(await svc.dispatch(context,proof,productId,a.commandId!)).toMatchObject({state:"delivered",reviewRequired:null});
    expect((await pool.query("SELECT lifecycle_status,last_revision FROM fmcc_atende_native_license_binding WHERE id=$1",[b.id])).rows[0]).toEqual({lifecycle_status:"CANCELLED",last_revision:2});
    await expect(svc.requestRestoration(context,proof,productId,{...input,operationId:randomUUID(),expectedRevision:2})).rejects.toThrow();
  });
  it("C06 issues native SUSPEND only with fresh authenticated unpaid evidence and records the receipt",async()=>{
    const f=await fixture(),initial=await queued(f);await service().dispatch(context,proof,productId,initial.commandId);
    const b=(await pool.query("SELECT id FROM fmcc_atende_native_license_binding WHERE tenant_id=$1 AND subscription_id=$2",[tenant,f.subscriptionId])).rows[0];
    const next=await nextInvoice(f);await pool.query("UPDATE fmcc_billing_invoice SET status='pending',period_end='2027-02-01T00:00:00Z' WHERE id=$1",[next.invoiceId]);
    await pool.query("UPDATE fmcc_billing_provider_payment SET status='pending' WHERE invoice_id=$1",[next.invoiceId]);
    let current=new Date("2027-01-06T03:00:00.000Z"),reads=0,paidNow=false;
    const auth=()=>({userId:context.userId,verifiedAt:current});
    const svc=new AtendeNativeLicenseService(repository,{read:async(_account,expected)=>{
      reads++;expect(expected).toMatchObject({invoiceId:next.invoiceId,dueDate:"2027-01-01",paymentId:next.paymentId});return paidNow?"settled_verified":"unpaid_verified";
    }},{exchange:async(_kind,_source,body,check)=>{await check();const answer=result(body);if(answer.receipt)answer.receipt.applied_at=current.toISOString();await check(true);return answer;}},()=>current,
      {...env,FMCC_ATENDEVENDEIA_SUSPENSION_ENABLED:"true"});
    const policy=await svc.publishSuspendPolicy(context,auth(),productId,{licenseId:b.id,policyId:"suspend_native",expectedVersion:0,enabled:true,approvalReference:"approval:calendar",
      calendar:{authority:"fm_governed_business_calendar",revision:"calendar-2027-01",timezone:"America/Sao_Paulo",validFrom:"2027-01-01",validThrough:"2027-02-01",holidays:[]}});
    await svc.publishSuspendDue(context,auth(),productId,{licenseId:b.id,invoiceId:next.invoiceId,expectedVersion:0,dueDate:"2027-01-01",approvalReference:"approval:due"});
    const input={operationId:randomUUID(),licenseId:b.id,invoiceId:next.invoiceId,expectedRevision:1,policyId:policy.policy_id,policyVersion:policy.version,approvalReference:"approval:suspension"};
    current=new Date("2027-01-06T02:59:59.999Z");await expect(svc.requestSuspension(context,auth(),productId,input)).rejects.toThrow("suspension_not_due");expect(reads).toBe(0);
    current=new Date("2027-01-07T03:00:00.000Z");paidNow=true;
    expect((await svc.requestSuspension(context,auth(),productId,input)).state).toBe("needs_attention");
    paidNow=false;const q=await svc.requestSuspension(context,auth(),productId,input);expect(q.state).toBe("pending");expect(q.commandId).not.toBeNull();
    expect(await svc.requestSuspension(context,auth(),productId,input)).toEqual(q);expect(reads).toBe(2);
    const command=await outbox(q.commandId!);expect(command.invoice_id).toBe(next.invoiceId);
    expect(parseCommandLicenseMutationBody(Buffer.from(command.body))).toMatchObject({action:"SUSPEND",revision:2,financial_reference:{kind:"unpaid_verified",invoice_id:next.invoiceId}});
    expect((await pool.query("SELECT lifecycle_status FROM fmcc_atende_native_license_binding WHERE id=$1",[b.id])).rows[0].lifecycle_status).toBe("ACTIVE");
    current=new Date(current.getTime()+6*60_000);
    await expect(svc.dispatch(context,auth(),productId,q.commandId!)).rejects.toThrow("suspension_financial_evidence_denied");
    const retirement={decisionId:q.decisionId,licenseId:b.id,approvalReference:"approval:retire-stale"};
    expect(await svc.retireSuspension(context,auth(),productId,retirement)).toMatchObject({state:"superseded"});
    expect(await svc.retireSuspension(context,auth(),productId,retirement)).toMatchObject({state:"superseded"});
    expect((await outbox(q.commandId!)).state).toBe("superseded");
    await expect(pool.query("UPDATE fmcc_atende_native_license_outbox SET state='pending' WHERE id=$1",[q.commandId])).rejects.toThrow("retirement_immutable");
    const replacement=await svc.requestSuspension(context,auth(),productId,{...input,operationId:randomUUID()});
    expect(replacement.commandId).not.toBe(q.commandId);expect(replacement.state).toBe("pending");
    expect(await svc.dispatch(context,auth(),productId,replacement.commandId!)).toMatchObject({state:"delivered",reviewRequired:null});
    await expect(svc.retireSuspension(context,auth(),productId,{...retirement,decisionId:replacement.decisionId})).rejects.toThrow("suspension_reconciliation_required");
    expect((await pool.query("SELECT status FROM fmcc_billing_subscription WHERE id=$1",[f.subscriptionId])).rows[0].status).toBe("past_due");
    expect((await pool.query("SELECT lifecycle_status,last_revision FROM fmcc_atende_native_license_binding WHERE id=$1",[b.id])).rows[0]).toEqual({lifecycle_status:"PAST_DUE",last_revision:2});
    expect(await svc.reconcile(context,auth(),productId,replacement.commandId!)).toMatchObject({state:"delivered",reviewRequired:null});
  });
  it("C06 schedules a contractual cancellation without a fake invoice and confirms it only on receipt",async()=>{
    const f=await fixture(),initial=await queued(f);await service().dispatch(context,proof,productId,initial.commandId);
    const b=(await pool.query("SELECT * FROM fmcc_atende_native_license_binding WHERE tenant_id=$1 AND subscription_id=$2",[tenant,f.subscriptionId])).rows[0];
    const cancelEnv={...env,FMCC_ATENDEVENDEIA_CANCELLATION_ENABLED:"true"};
    let current=new Date(now),calls=0;
    const svc=new AtendeNativeLicenseService(repository,{read:async()=>{throw Error("cancellation must not consult PSP");}},
      {exchange:async(_kind,_source,body,check)=>{calls++;await check();const answer=result(body);await check(true);return answer;}},()=>current,cancelEnv);
    const auth=()=>({userId:context.userId,verifiedAt:current});
    const policy={licenseId:b.id,policyId:"c06_end_coverage",expectedVersion:0,enabled:true,approvalReference:"approval:synthetic-cancellation"};
    const cancelTerms={operationId:randomUUID(),licenseId:b.id,expectedRevision:1,effectiveAt:"2027-01-01T00:00:00.000Z",
      policyId:policy.policyId,policyVersion:1,approvalReference:"approval:synthetic-decision",consentReference:"consent:synthetic-only"};
    await expect(service().scheduleCancellation(context,proof,productId,cancelTerms)).rejects.toThrow("cancellation_disabled");
    await expect(svc.scheduleCancellation(context,auth(),productId,cancelTerms)).rejects.toThrow("lifecycle_policy_denied");
    const p=await svc.publishCancellationPolicy(context,auth(),productId,policy);
    expect(p.version).toBe(1);
    expect(await svc.publishCancellationPolicy(context,auth(),productId,policy)).toEqual(p);
    await expect(svc.publishCancellationPolicy(context,auth(),productId,{...policy,enabled:false})).rejects.toThrow("lifecycle_policy_conflict");
    await expect(svc.scheduleCancellation(context,auth(),productId,{...cancelTerms,effectiveAt:"2026-12-31T23:59:59.999Z"})).rejects.toThrow("cancellation_predecessor_invalid");
    const [a,repeat]=await Promise.all([svc.scheduleCancellation(context,auth(),productId,cancelTerms),svc.scheduleCancellation(context,auth(),productId,cancelTerms)]);
    expect(a).toEqual(repeat);await expect(svc.scheduleCancellation(context,auth(),productId,{...cancelTerms,consentReference:"consent:other"})).rejects.toThrow("operation_conflict");
    const command=await outbox(a.commandId),body=parseCommandLicenseMutationBody(Buffer.from(command.body));
    expect(command.invoice_id).toBeNull();expect(command.operation_kind).toBe("CANCEL");
    expect(body).toMatchObject({action:"CANCEL",revision:2,financial_reference:null,expected_revision:1,effective_at:cancelTerms.effectiveAt});
    expect((await pool.query("SELECT invoice_id,proof_outcome FROM fmcc_atende_native_license_decision WHERE id=$1",[a.decisionId])).rows[0]).toEqual({invoice_id:null,proof_outcome:"contractual_authorized"});
    await expect(svc.dispatch(context,auth(),productId,a.commandId)).rejects.toThrow("apply_backoff_required");
    expect((await outbox(a.commandId)).state).toBe("pending");expect(calls).toBe(0);
    expect((await repository.pending(tenant,10,current,true)).some(x=>x.id===a.commandId)).toBe(false);
    const next=await nextInvoice(f);await expect(svc.prepare(context,auth(),productId,{...terms(next),periodStart:cancelTerms.effectiveAt,periodEnd:"2027-02-01T00:00:00.000Z",lifecycleOperation:"RENEW"})).rejects.toThrow();
    await pool.query("DELETE FROM fmcc_billing_provider_payment WHERE invoice_id=$1",[next.invoiceId]);
    await pool.query("DELETE FROM fmcc_billing_invoice WHERE id=$1",[next.invoiceId]);
    current=new Date(cancelTerms.effectiveAt);
    expect((await pool.query("SELECT status FROM fmcc_billing_subscription WHERE id=$1",[f.subscriptionId])).rows[0].status).toBe("active");
    const resultOfDelivery=await svc.dispatch(context,auth(),productId,a.commandId);
    expect(resultOfDelivery).toMatchObject({state:"delivered",reviewRequired:null});expect(calls).toBe(1);
    expect((await pool.query("SELECT status FROM fmcc_billing_subscription WHERE id=$1",[f.subscriptionId])).rows[0].status).toBe("cancelled");
    expect((await pool.query("SELECT lifecycle_status,last_revision FROM fmcc_atende_native_license_binding WHERE id=$1",[b.id])).rows[0]).toEqual({lifecycle_status:"CANCELLED",last_revision:2});
    expect((await svc.inspect(context,productId)).lifecycle.cancellations).toEqual(expect.arrayContaining([expect.objectContaining({id:a.decisionId})]));
    expect((await svc.reconcile(context,auth(),productId,a.commandId)).reviewRequired).toBeNull();
    await expect(pool.query("UPDATE fmcc_atende_native_lifecycle_policy SET enabled=false WHERE tenant_id=$1 AND license_id=$2",[tenant,b.id])).rejects.toThrow("immutable");
  });

});
