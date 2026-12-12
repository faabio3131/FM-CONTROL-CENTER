import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { POST } from "@/app/api/internal/iron/commerce/plan-change/route";
import { IronCommerceProvisioning } from "@/application/billing/iron-commerce-provisioning";
import { quoteIronPlanChange } from "@/application/billing/iron-plan-change-quote";
import { assertIronDifferenceSandboxScope } from "@/config/iron-difference-sandbox";
import { processDueIronPlanChange } from "@/application/billing/iron-plan-change-worker";
import type { Pool } from "pg";
import type { IronPlanChangePorts } from "@/application/billing/iron-plan-change";

it("refuses a downgrade before quoting or persisting it", async () => {
  const token = randomUUID() + randomUUID();
  vi.stubEnv("FMCC_IRON_COMMERCE_S2S_TOKEN", token);
  vi.stubEnv("FMCC_IRON_DIFFERENCE_CHANGE_SANDBOX", "true");
  vi.stubEnv("DATABASE_URL", "postgresql://localhost/fmcc");
  const renewal = {nextPaymentAt:new Date(Date.now()+86400000).toISOString(),observedAt:new Date().toISOString()};
  const down = quoteIronPlanChange({planCode:"GROWTH",amountMinor:29700,interval:"monthly"},
    {planCode:"START",amountMinor:14700,interval:"monthly"}, renewal);
  const up = quoteIronPlanChange({planCode:"START",amountMinor:14700,interval:"monthly"},
    {planCode:"GROWTH",amountMinor:29700,interval:"monthly"}, renewal);
  const stub = vi.spyOn(IronCommerceProvisioning.prototype,"current");
  const send = (termsHash?: string) => POST(new Request("https://localhost/plan-change",{method:"POST",
    headers:{authorization:"Bearer "+token},body:JSON.stringify({gymId:randomUUID(),expectedSubscriptionId:randomUUID(),
      actorId:randomUUID(),targetPlanCode:"START",...(termsHash?{termsHash}:{})})}));
  try {
    vi.stubEnv("NODE_ENV", "production");
    expect((await send()).status).toBe(409);
    expect(stub).not.toHaveBeenCalled();
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("DATABASE_URL", "postgresql://localhost/fmcc_live");
    expect((await send()).status).toBe(409);
    expect(stub).not.toHaveBeenCalled();
    vi.stubEnv("DATABASE_URL", "postgresql://localhost/fmcc");
    expect((await send()).status).toBe(409);
    expect(stub).not.toHaveBeenCalled();
    vi.stubEnv("DATABASE_URL", "postgresql://localhost/fmcc_billing_ci");
    stub.mockResolvedValue({changeQuote:down} as Awaited<ReturnType<IronCommerceProvisioning["current"]>>);
    const preview = await send();
    expect(preview.status).toBe(409);
    expect(await preview.json()).toEqual({error:"iron.change_downgrade_not_offered"});
    expect((await send("a".repeat(64))).status).toBe(409);
    stub.mockResolvedValue({changeQuote:up} as Awaited<ReturnType<IronCommerceProvisioning["current"]>>);
    const upgrade = await send();
    expect(upgrade.status).toBe(200);
    expect((await upgrade.json()).amountDueNowMinor).toBe(15000);
  } finally { stub.mockRestore(); vi.unstubAllEnvs(); }
});

it("historical mutation requires explicit mode, disposable database and exact tenant/product scope",async()=>{
  const scope={tenantId:"fixture-tenant",productId:"fixture-product"};
  const env={NODE_ENV:"test",DATABASE_URL:"postgresql://localhost/fmcc_billing_ci",
    FMCC_IRON_DIFFERENCE_CHANGE_SANDBOX:"true",FMCC_IRON_PLAN_CHANGE_MODE:"sandbox",
    FMCC_IRON_BILLING_TENANT_ID:scope.tenantId,FMCC_IRON_PRODUCT_ID:scope.productId};
  expect(()=>assertIronDifferenceSandboxScope(scope,env)).not.toThrow();
  for(const change of [{NODE_ENV:"production"},{DATABASE_URL:"postgresql://localhost/fmcc"},
    {DATABASE_URL:"postgresql://remote.example/fmcc_billing_ci"},{FMCC_IRON_PLAN_CHANGE_MODE:"live"},
    {FMCC_IRON_DIFFERENCE_CHANGE_SANDBOX:"false"},{FMCC_IRON_BILLING_TENANT_ID:"foreign"},
    {FMCC_IRON_PRODUCT_ID:"foreign"}])expect(()=>assertIronDifferenceSandboxScope(scope,{...env,...change})).toThrow("iron.change_sandbox_configuration");
  const query=vi.fn();
  const db={query,options:{connectionString:env.DATABASE_URL}} as unknown as Pool;
  try{
    for(const [name,value] of Object.entries(env))vi.stubEnv(name,value);
    vi.stubEnv("FMCC_IRON_PLAN_CHANGE_MODE","live");
    await expect(processDueIronPlanChange(db,scope,{} as IronPlanChangePorts)).rejects.toThrow("iron.change_sandbox_configuration");
    expect(query).not.toHaveBeenCalled();
    vi.stubEnv("FMCC_IRON_PLAN_CHANGE_MODE","sandbox");
    await expect(processDueIronPlanChange({...db,options:{connectionString:"postgresql://localhost/fmcc"}} as Pool,scope,{} as IronPlanChangePorts)).rejects.toThrow("iron.change_sandbox_configuration");
    expect(query).not.toHaveBeenCalled();
  }finally{vi.unstubAllEnvs();}
});
