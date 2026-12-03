import type { AtendePaymentExpectation, AtendePaymentOutcome, AtendePaymentReadbackPort, AtendePaymentReadbackScope } from "@/domain/billing/atende-payment-readback";
import { AtendePaymentReadbackDenied, isAtendePaymentDueDate } from "@/domain/billing/atende-payment-readback";
import { resolveGatewaySecret } from "./secret-resolver";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const origins = { sandbox: "https://api-sandbox.asaas.com", production: "https://api.asaas.com" };

/** Provider full reversal requires both its terminal payment status and the
 * exact sum of completed refund entries. A partial, disputed, pending or
 * ambiguous refund is not proof to revoke contracted rights.
 * https://docs.asaas.com/docs/estornos */
function completedFullRefund(refunds:unknown,amountMinor:number):boolean{
  if(!Array.isArray(refunds)||refunds.length<1||refunds.length>1000)return false;
  let total=0;const seen=new Set<string>();
  for(const entry of refunds){
    if(!entry||typeof entry!=="object"||Array.isArray(entry))return false;
    const item=entry as Record<string,unknown>;
    if(item.status==="CANCELLED")continue;
    if(item.status!=="DONE"||typeof item.value!=="number"||!Number.isFinite(item.value))return false;
    const cents=Math.round(item.value*100);
    if(!Number.isSafeInteger(cents)||cents<=0||Math.abs(item.value*100-cents)>0.001)return false;
    // These references are optional in the provider contract. If the same
    // identity or an indistinguishable entry repeats, fail closed rather than
    // counting it twice. No receipt URLs or payer data are persisted.
    const identity=typeof item.endToEndIdentifier==="string"&&item.endToEndIdentifier.trim()?
      "e2e:"+item.endToEndIdentifier:typeof item.id==="string"&&item.id.trim()?"id:"+item.id:
      JSON.stringify([item.dateCreated??null,cents,item.transactionReceiptUrl??null]);
    if(seen.has(identity))return false;seen.add(identity);
    total+=cents;if(!Number.isSafeInteger(total)||total>amountMinor)return false;
  }
  return total===amountMinor;
}

/** Native read-only PSP adapter. Only authenticated GET of the exact canonical
 * payment can yield settled_verified. It never normalizes CONFIRMED to RECEIVED
 * and does not mutate the generic invoice/payment reconciliation path. */
export class AsaasAtendePaymentReadOnlyClient implements AtendePaymentReadbackPort {
  constructor(
    private readonly secrets: (scope: AtendePaymentReadbackScope) => Promise<string> = async scope => resolveGatewaySecret(scope),
    private readonly http: typeof fetch = fetch,
  ) {}
  async read(scope: AtendePaymentReadbackScope, expected: AtendePaymentExpectation): Promise<AtendePaymentOutcome> {
    if (scope.provider !== "asaas" || !Object.hasOwn(origins, scope.environment) || !scope.tenantId ||
      !UUID.test(scope.gatewayAccountId) || !scope.secretRef || !UUID.test(expected.invoiceId) ||
      !/^pay_[A-Za-z0-9_-]{1,128}$/.test(expected.paymentId) || !/^cus_[A-Za-z0-9_-]{1,128}$/.test(expected.providerCustomerRef) ||
      !Number.isSafeInteger(expected.amountMinor) || expected.amountMinor <= 0 || expected.currency !== "BRL" ||
      (expected.dueDate !== undefined && !isAtendePaymentDueDate(expected.dueDate))) throw new AtendePaymentReadbackDenied();
    try {
      const secret = await this.secrets(scope);
      if (!/^[\x21-\x7e]{12,2048}$/.test(secret)) throw new AtendePaymentReadbackDenied();
      const endpoint = origins[scope.environment] + "/v3/payments/" + encodeURIComponent(expected.paymentId);
      const response = await this.http(endpoint, { method: "GET", headers: { access_token: secret,
        accept: "application/json", "User-Agent": "FMCommand-Atende-Readback/1.0" },
      redirect: "error", cache: "no-store", signal: AbortSignal.timeout(5000) });
      if (response.status !== 200 || response.redirected || (response.url && response.url !== endpoint) || !response.body) throw new AtendePaymentReadbackDenied();
      const reader = response.body.getReader(); const chunks: Uint8Array[] = []; let size = 0;
      try {
        for (;;) {
          const chunk = await reader.read(); if (chunk.done) break;
          size += chunk.value.byteLength;
          if (size > 65_536) { await reader.cancel(); throw new AtendePaymentReadbackDenied(); }
          chunks.push(chunk.value);
        }
      } finally { reader.releaseLock(); }
      const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new AtendePaymentReadbackDenied();
      const payment = value as Record<string, unknown>;
      // Asaas's supported account/payment API is BRL. If it supplies a currency
      // explicitly, a conflicting value must not inherit that account default.
      if (payment.id !== expected.paymentId || payment.customer !== expected.providerCustomerRef ||
        payment.externalReference !== expected.invoiceId || payment.deleted !== false ||
        (expected.dueDate !== undefined && payment.dueDate !== expected.dueDate) ||
        (payment.currency !== undefined && payment.currency !== "BRL") ||
        typeof payment.value !== "number" || !Number.isFinite(payment.value) ||
        Math.abs(payment.value * 100 - expected.amountMinor) > 0.001 ||
        typeof payment.billingType !== "string" ||
        !["PIX", "BOLETO", "CREDIT_CARD", "UNDEFINED"].includes(payment.billingType)) throw new AtendePaymentReadbackDenied();
      if (payment.chargeback != null || (payment.refunds !== undefined &&
        (!Array.isArray(payment.refunds) || (payment.refunds.length > 0 && payment.status !== "REFUNDED")))) return "needs_attention";
      if (payment.status === "RECEIVED") return "settled_verified";
      if (payment.status === "PENDING" || payment.status === "OVERDUE") return "unpaid_verified";
      if (payment.status === "REFUNDED") return completedFullRefund(payment.refunds,expected.amountMinor)?"reversed_verified":"needs_attention";
      return "needs_attention";
    } catch { throw new AtendePaymentReadbackDenied(); }
  }
}
