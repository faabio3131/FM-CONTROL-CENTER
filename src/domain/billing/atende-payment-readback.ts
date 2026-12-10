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
  /** Explicit contractual civil due date, mandatory for a suspension readback.
   * Never derive it from invoice creation or the current time. */
  readonly dueDate?: string;
}
export function isAtendePaymentDueDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^20\d{2}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(value + "T00:00:00.000Z");
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}
export interface AtendePaymentReadbackPort {
  read(scope: AtendePaymentReadbackScope, expected: AtendePaymentExpectation): Promise<AtendePaymentOutcome>;
}
export class AtendePaymentReadbackDenied extends Error {
  constructor() { super("atende.payment_readback_unavailable"); }
}
