import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { AsaasAtendePaymentReadOnlyClient } from "../src/infrastructure/billing/asaas-atende-payment-readonly-client";

const invoiceId = randomUUID();
const paymentScope = { tenantId: "native-synthetic-fm", gatewayAccountId: randomUUID(), provider: "asaas" as const,
  environment: "production" as const, secretRef: "env:FMCC_ASAAS_SYNTHETIC_C04_SECRET" };
const expectation = { paymentId: "pay_synthetic", providerCustomerRef: "cus_synthetic", invoiceId, amountMinor: 1000, currency: "BRL" };

describe("native Asaas GET financial authority", () => {
  const payment = { id: expectation.paymentId, customer: expectation.providerCustomerRef, externalReference: invoiceId,
    value: 10, currency: "BRL", deleted: false, billingType: "PIX", status: "RECEIVED", refunds: [] };
  function adapter(body: unknown, status = 200) {
    const http = vi.fn<typeof fetch>(async () => new Response(JSON.stringify(body), { status }));
    const secrets = vi.fn(async () => "synthetic-provider-token-never-real");
    return { http, secrets, client: new AsaasAtendePaymentReadOnlyClient(secrets, http) };
  }
  it("attests only RECEIVED with the exact account, payer, payment, invoice and BRL amount", async () => {
    const { client, http, secrets } = adapter(payment);
    await expect(client.read(paymentScope, expectation)).resolves.toBe("settled_verified");
    expect(secrets).toHaveBeenCalledWith(paymentScope); expect(http).toHaveBeenCalledOnce();
    expect(http.mock.calls[0][0]).toBe("https://api.asaas.com/v3/payments/pay_synthetic");
    expect(http.mock.calls[0][1]).toMatchObject({ method: "GET", redirect: "error", cache: "no-store" });
    expect(http.mock.calls[0][1]).not.toHaveProperty("body");
  });
  it.each(["CONFIRMED", "RECEIVED_IN_CASH", "PARTIALLY_REFUNDED", "CHARGEBACK_REQUESTED", "UNKNOWN"])("does not turn %s into a settled grant source", async status => {
    await expect(adapter({ ...payment, status }).client.read(paymentScope, expectation)).resolves.toBe("needs_attention");
  });
  it.each([{ id: "pay_foreign" }, { customer: "cus_foreign" }, { externalReference: randomUUID() }, { value: 10.01 },
    { value: "10.00" }, { currency: "USD" }, { deleted: true }, { billingType: "UNKNOWN" }])("rejects mismatched payment evidence %j", async changed => {
    await expect(adapter({ ...payment, ...changed }).client.read(paymentScope, expectation)).rejects.toThrow("atende.payment_readback_unavailable");
  });
  it("requires the exact sum of completed refunds in addition to terminal REFUNDED status",async()=>{
    const done=(value:number,dateCreated:string,endToEndIdentifier?:string)=>({status:"DONE",value,dateCreated,...(endToEndIdentifier?{endToEndIdentifier}:{})});
    const date="2026-12-02 12:00:00";
    for(const refunds of [[done(10,date)],[done(4,date,"r1"),done(6,date,"r2")],
      [done(10,date),{status:"CANCELLED",value:10}]]){
      await expect(adapter({...payment,status:"REFUNDED",refunds}).client.read(paymentScope,expectation)).resolves.toBe("reversed_verified");
    }
    for(const refunds of [undefined,null,[],[done(4,date)],[{status:"PENDING",value:10}],
      [{status:"CANCELLED",value:10}],[done(4,date),{status:"PENDING",value:6}],[done(5,date),done(5,date)],
      [done(5,date,"dup"),done(5,"2026-12-02 12:01:00","dup")],[done(10.01,date)],[done(10,date),done(1,date,"extra")],
      [{status:"DONE",value:"10"}],[{status:"DONE",value:10.001}]]){
      await expect(adapter({...payment,status:"REFUNDED",refunds}).client.read(paymentScope,expectation)).resolves.toBe("needs_attention");
    }
    for(const status of ["PARTIALLY_REFUNDED","REFUND_IN_PROGRESS","REFUND_REQUESTED","CHARGEBACK_REQUESTED","CHARGEBACK_DISPUTE","AWAITING_CHARGEBACK_REVERSAL"]){
      await expect(adapter({...payment,status,refunds:[done(10,date)]}).client.read(paymentScope,expectation)).resolves.toBe("needs_attention");
    }
    await expect(adapter({...payment,status:"REFUNDED",chargeback:{},refunds:[done(10,date)]}).client.read(paymentScope,expectation)).resolves.toBe("needs_attention");
  });
  it("invalidates disputes, partial refunds, wrong provider and oversized responses", async () => {
    for (const changed of [{ chargeback: {} }, { refunds: [{ value: 1 }] }]) {
      await expect(adapter({ ...payment, ...changed }).client.read(paymentScope, expectation)).resolves.toBe("needs_attention");
    }
    const { client, secrets } = adapter(payment);
    await expect(client.read({ ...paymentScope, provider: "other" as "asaas" }, expectation)).rejects.toThrow();
    expect(secrets).not.toHaveBeenCalled();
    await expect(adapter({ ...payment, oversized: "x".repeat(65_536) }).client.read(paymentScope, expectation)).rejects.toThrow("atende.payment_readback_unavailable");
  });
  it.each([{ billingType: ["PIX"] }, { billingType: null }, { billingType: { value: "PIX" } },
    { billingType: 1 }, { billingType: true }])("rejects a non-string billingType instead of coercing it: %j", async ({ billingType }) => {
    await expect(adapter({ ...payment, billingType }).client.read(paymentScope, expectation)).rejects.toThrow("atende.payment_readback_unavailable");
  });
  it.each([{ redirected: true, url: "https://api.asaas.com/v3/payments/pay_synthetic" },
    { redirected: false, url: "https://other.invalid/v3/payments/pay_synthetic" }])("rejects a changed response origin or redirected transport %j", async metadata => {
    const http = vi.fn<typeof fetch>(async () => {
      const response = new Response(JSON.stringify(payment), { status: 200 });
      Object.defineProperties(response, { redirected: { value: metadata.redirected }, url: { value: metadata.url } });
      return response;
    });
    const client = new AsaasAtendePaymentReadOnlyClient(async () => "synthetic-provider-token-never-real", http);
    await expect(client.read(paymentScope, expectation)).rejects.toThrow("atende.payment_readback_unavailable");
    expect(http).toHaveBeenCalledOnce();
  });
  it("denies a non-BRL canonical expectation before resolving a credential or contacting Asaas", async () => {
    const { client, secrets, http } = adapter(payment);
    await expect(client.read(paymentScope, { ...expectation, currency: "USD" })).rejects.toThrow("atende.payment_readback_unavailable");
    expect(secrets).not.toHaveBeenCalled(); expect(http).not.toHaveBeenCalled();
  });
  it("accepts unpaid evidence only for the exact supplied contractual due date", async () => {
    const dueDate = "2026-12-07";
    const expected = {...expectation, dueDate};
    for (const status of ["PENDING", "OVERDUE"]) {
      await expect(adapter({...payment, status, dueDate}).client.read(paymentScope, expected)).resolves.toBe("unpaid_verified");
    }
    for (const date of [undefined, null, "2026-12-08", "2026-12-07T00:00:00Z"]) {
      await expect(adapter({...payment, status: "OVERDUE", dueDate: date}).client.read(paymentScope, expected))
        .rejects.toThrow("atende.payment_readback_unavailable");
    }
  });
  it.each(["2026-02-30", "2026-13-01", "2026-1-01", "2026-12-07T00:00:00Z"])(
    "rejects impossible or non-civil canonical dates before I/O: %s", async dueDate => {
      const {client, http, secrets} = adapter(payment);
      await expect(client.read(paymentScope, {...expectation, dueDate})).rejects.toThrow("atende.payment_readback_unavailable");
      expect(http).not.toHaveBeenCalled();
      expect(secrets).not.toHaveBeenCalled();
    });

});
