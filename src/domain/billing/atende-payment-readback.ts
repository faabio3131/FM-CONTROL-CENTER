/** Authenticated, read-only evidence from the canonical payment account.
 * A successful observation is not itself a license or a billing mutation. */
export type AtendePaymentOutcome = "unpaid_verified" | "settled_verified" | "reversed_verified" | "needs_attention";
export interface AtendePaymentReadbackScope {
  readonly tenantId: string;
  readonly gatewayAccountId: string;
  readonly provider: "asaas";
  readonly environment: "sandbox" | "production";
  readonly secretRef: string;
}
export interface AtendePaymentExpectation {
  readonly paymentId: string;
  readonly providerCustomerRef: string;
  readonly invoiceId: string;
  readonly amountMinor: number;
  readonly currency: string;
}
export interface AtendePaymentReadbackPort {
  read(scope: AtendePaymentReadbackScope, expected: AtendePaymentExpectation): Promise<AtendePaymentOutcome>;
}
export class AtendePaymentReadbackDenied extends Error {
  constructor() { super("atende.payment_readback_unavailable"); }
}
