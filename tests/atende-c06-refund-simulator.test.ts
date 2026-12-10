import {randomUUID} from "node:crypto";
import {describe,expect,it} from "vitest";
import {AsaasAtendePaymentReadOnlyClient} from "../src/infrastructure/billing/asaas-atende-payment-readonly-client";
import {AtendeC06RefundSimulator} from "./support/atende-c06-refund-simulator";
function fixture(){
 const invoiceId=randomUUID(),paymentId="pay_synthetic_01",customer="cus_synthetic_01",amountMinor=14990;
 const sim=new AtendeC06RefundSimulator([{id:paymentId,customer,invoiceId,amountMinor,status:"RECEIVED"}]);
 const client=new AsaasAtendePaymentReadOnlyClient(async()=>"synthetic-c06-refund-only-key",sim.fetch);
 const scope={tenantId:"synthetic-tenant",gatewayAccountId:randomUUID(),provider:"asaas" as const,environment:"sandbox" as const,secretRef:"vault://synthetic/only"};
 const expected={paymentId,invoiceId,providerCustomerRef:customer,amountMinor,currency:"BRL"};
 const input={operationId:randomUUID(),paymentId,customer,invoiceId,amountMinor};
 return {sim,client,scope,expected,input};
}
describe("C06 isolated refund provider simulation",()=>{
 it("reconciles a confirmed reversal through the actual canonical readback adapter, without a network call",async()=>{
  const {sim,client,scope,expected,input}=fixture();
  expect(await client.read(scope,expected)).toBe("settled_verified");
  expect(sim.refund(input)).toEqual({operationId:input.operationId,state:"REFUNDED",replayed:false});
  expect(await client.read(scope,expected)).toBe("reversed_verified");
  expect(sim.refund(input).replayed).toBe(true);expect(sim.refundCount()).toBe(1);
  expect(()=>sim.refund({...input,operationId:randomUUID()})).toThrow("synthetic_refund_not_admitted");
 });
 it("recovers a provider commit with lost response through GET, not a duplicate refund",async()=>{
  const {sim,client,scope,expected,input}=fixture();
  sim.faultAfterCommit();expect(()=>sim.refund(input)).toThrow("synthetic_refund_response_lost");
  expect(await client.read(scope,expected)).toBe("reversed_verified");
  expect(sim.refundCount()).toBe(1);
 });
 it("denies scope/amount changes, unknown payments and any production request",async()=>{
  const {sim,client,scope,expected,input}=fixture();
  for(const changed of [{...input,customer:"cus_foreign"},{...input,invoiceId:randomUUID()},{...input,amountMinor:1}])
    expect(()=>sim.refund(changed)).toThrow("synthetic_refund_scope_denied");
  expect(sim.refundCount()).toBe(0);
  await expect(client.read({...scope,environment:"production"},expected)).rejects.toThrow();
  await expect(client.read(scope,{...expected,amountMinor:1})).rejects.toThrow();
  await expect(client.read(scope,{...expected,paymentId:"pay_foreign"})).rejects.toThrow();
  expect(await client.read(scope,expected)).toBe("settled_verified");
 });
});
