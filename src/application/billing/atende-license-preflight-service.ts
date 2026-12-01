import { requirePermission, type TenantContext } from "@/domain/security/tenant-context";

export interface AtendeLicensePreflightInput {
  readonly productId: string;
  readonly subscriptionId: string;
  readonly invoiceId: string;
}

type ScopedRecord = Readonly<{ id: string; tenantId: string }>;
export type AtendePreflightProduct = ScopedRecord & Readonly<{ slug: string; status: string }>;
export interface AtendeLicensePreflightSnapshot {
  readonly product: AtendePreflightProduct | null;
  readonly subscription: (ScopedRecord & Readonly<{
    productId: string; customerId: string; planCode: string; status: string;
  }>) | null;
  readonly customer: ScopedRecord | null;
  readonly bindings: readonly (ScopedRecord & Readonly<{
    productId: string; customerId: string; externalTenantId: string;
  }>)[];
  readonly plan: (ScopedRecord & Readonly<{
    productId: string; planCode: string; status: string;
  }>) | null;
  readonly invoice: (ScopedRecord & Readonly<{
    productId: string; customerId: string; subscriptionId: string;
    gatewayAccountId: string; status: string; amountMinor: number; currency: string;
  }>) | null;
  readonly gateway: (ScopedRecord & Readonly<{
    provider: string; environment: string; status: string;
  }>) | null;
  readonly payment: (ScopedRecord & Readonly<{
    invoiceId: string; gatewayAccountId: string; status: string;
  }>) | null;
}

export interface AtendeLicenseCandidate {
  readonly subscriptionId: string;
  readonly invoiceId: string;
  readonly planCode: string;
  readonly invoiceStatus: string;
  readonly externalTenantId: string | null;
}

/** All reads are limited to the exact authenticated organization and product. */
export interface AtendeLicensePreflightRepository {
  read(tenantId: string, input: AtendeLicensePreflightInput): Promise<AtendeLicensePreflightSnapshot>;
  listCandidates(tenantId: string, productId: string, limit: number): Promise<{
    readonly product: AtendePreflightProduct | null;
    readonly items: readonly AtendeLicenseCandidate[];
  }>;
}

export const ATENDE_PREFLIGHT_CHECK_CODES = [
  "native_product", "commercial_customer", "commercial_subscription", "customer_tenant_binding",
  "commercial_plan", "commercial_invoice", "payment_gateway", "payment_record",
  "immutable_plan_mapping", "contract_period_start", "canonical_settlement",
  "saas_tenant_ownership", "c04_write_binding",
] as const;
export type AtendePreflightCheckCode = typeof ATENDE_PREFLIGHT_CHECK_CODES[number];
export type AtendePreflightCheckStatus = "observed" | "missing" | "inconsistent" | "not_proven";
export interface AtendeLicensePreflight {
  readonly schema: "fmcc.atendevendeia-license-preflight.v1";
  readonly verdict: "incomplete" | "inconsistent";
  readonly diagnosticOnly: true;
  readonly deliveryEligible: false;
  readonly licenseGranted: false;
  readonly financialSettlementVerified: false;
  readonly scope: AtendeLicensePreflightInput;
  readonly binding: Readonly<{ customerId: string; bindingId: string; externalTenantId: string }> | null;
  readonly checks: readonly Readonly<{ code: AtendePreflightCheckCode; status: AtendePreflightCheckStatus }>[];
}

export class AtendeLicensePreflightInputError extends Error {
  constructor() { super("billing.atende_preflight_input_invalid"); }
}
export class AtendeLicensePreflightDenied extends Error {
  constructor() { super("billing.atende_preflight_denied"); }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const EXTERNAL_TENANT = /^[A-Za-z0-9][A-Za-z0-9._:-]{1,127}$/;
const PLAN_CODE = /^[A-Z0-9][A-Z0-9._-]{1,63}$/;
const INVOICE_STATUSES = new Set(["pending", "creating", "paid", "overdue", "cancelled", "refunded", "blocked"]);

function authority(context: TenantContext): void {
  requirePermission(context, "billing:read");
  const corporate = process.env.FM_COMMAND_PLATFORM_ORGANIZATION_ID;
  if (!corporate || context.tenantId !== corporate || !context.userId.trim() ||
    !["owner", "admin"].includes(context.role)) throw new AtendeLicensePreflightDenied();
}

function productScope(product: AtendePreflightProduct | null, tenantId: string, productId: string): asserts product is AtendePreflightProduct {
  if (!product || product.tenantId !== tenantId || product.id !== productId ||
    product.slug !== "atendevendeia") throw new AtendeLicensePreflightDenied();
}

/** C01-C03 diagnosis only. Recorded billing status is never a license or a
 * provider settlement attestation. Native C04 proofs are outside this query,
 * even if every local row says paid/received/active. */
export class AtendeLicensePreflightService {
  constructor(private readonly repository: AtendeLicensePreflightRepository) {}

  async listCandidates(context: TenantContext, productId: string) {
    authority(context);
    if (!UUID.test(productId)) throw new AtendeLicensePreflightInputError();
    const result = await this.repository.listCandidates(context.tenantId, productId, 51);
    productScope(result.product, context.tenantId, productId);
    if (result.product.status !== "active") throw new AtendeLicensePreflightDenied();
    const items = result.items.slice(0, 50).map(row => {
      if (!UUID.test(row.subscriptionId) || !UUID.test(row.invoiceId) || !PLAN_CODE.test(row.planCode) ||
        (row.externalTenantId !== null && !EXTERNAL_TENANT.test(row.externalTenantId))) {
        throw new AtendeLicensePreflightDenied();
      }
      return {
        subscriptionId: row.subscriptionId, invoiceId: row.invoiceId, planCode: row.planCode,
        invoiceStatus: INVOICE_STATUSES.has(row.invoiceStatus) ? row.invoiceStatus : "unknown",
        externalTenantId: row.externalTenantId,
      };
    });
    return { authority: "fmcc_billing_invoice_and_subscription" as const, items, limit: 50 as const, truncated: result.items.length > 50 };
  }

  async inspect(context: TenantContext, input: AtendeLicensePreflightInput): Promise<AtendeLicensePreflight> {
    authority(context);
    if (!input || Object.keys(input).some(key => !["productId", "subscriptionId", "invoiceId"].includes(key)) ||
      ![input.productId, input.subscriptionId, input.invoiceId].every(value => typeof value === "string" && UUID.test(value))) {
      throw new AtendeLicensePreflightInputError();
    }
    const snapshot = await this.repository.read(context.tenantId, input);
    productScope(snapshot.product, context.tenantId, input.productId);
    const { subscription, customer, bindings, plan, invoice, gateway, payment } = snapshot;
    const rows = [subscription, customer, plan, invoice, gateway, payment, ...bindings];
    if (rows.some(row => row !== null && (row.tenantId !== context.tenantId || !UUID.test(row.id)))) {
      throw new AtendeLicensePreflightDenied();
    }
    // Fail without exposing any related IDs if a repository ever returns a
    // row from a different chain. The SQL adapter enforces these joins too.
    if ((subscription && (subscription.id !== input.subscriptionId || subscription.productId !== input.productId)) ||
      (customer && (!subscription || customer.id !== subscription.customerId)) ||
      bindings.some(row => !subscription || row.productId !== input.productId || row.customerId !== subscription.customerId) ||
      (plan && (!subscription || plan.productId !== input.productId || plan.planCode !== subscription.planCode)) ||
      (invoice && (!subscription || invoice.id !== input.invoiceId || invoice.productId !== input.productId ||
        invoice.subscriptionId !== subscription.id || invoice.customerId !== subscription.customerId)) ||
      (gateway && (!invoice || gateway.id !== invoice.gatewayAccountId)) ||
      (payment && (!invoice || payment.invoiceId !== invoice.id || payment.gatewayAccountId !== invoice.gatewayAccountId))) {
      throw new AtendeLicensePreflightDenied();
    }
    const checks: { code: AtendePreflightCheckCode; status: AtendePreflightCheckStatus }[] = [];
    const add = (code: AtendePreflightCheckCode, status: AtendePreflightCheckStatus) => checks.push({ code, status });
    add("native_product", snapshot.product.status === "active" ? "observed" : "inconsistent");
    add("commercial_customer", customer ? "observed" : "missing");
    add("commercial_subscription", !subscription ? "missing" :
      ["pending", "active"].includes(subscription.status) && PLAN_CODE.test(subscription.planCode) ? "observed" : "not_proven");
    const bound = bindings.length === 1 && EXTERNAL_TENANT.test(bindings[0].externalTenantId) && customer !== null;
    add("customer_tenant_binding", bindings.length === 0 ? "missing" : bound ? "observed" : "inconsistent");
    add("commercial_plan", !plan ? "missing" : plan.status === "active" ? "observed" : "inconsistent");
    add("commercial_invoice", !invoice ? "missing" : invoice.currency === "BRL" &&
      Number.isSafeInteger(invoice.amountMinor) && invoice.amountMinor > 0 &&
      INVOICE_STATUSES.has(invoice.status) ? "observed" : "inconsistent");
    add("payment_gateway", !gateway ? "missing" : gateway.status === "enabled" &&
      ["sandbox", "production"].includes(gateway.environment) && /^[a-z][a-z0-9_-]{1,31}$/.test(gateway.provider)
      ? "observed" : "inconsistent");
    add("payment_record", payment ? "observed" : "missing");
    // This initial diagnostic does not read the native C04 proof tables. The
    // native license service independently validates those authorities. C08 rows,
    // planCode, paidThrough, invoice.createdAt and normalized payment status
    // must never substitute for their native evidence.
    for (const code of ["immutable_plan_mapping", "contract_period_start", "canonical_settlement",
      "saas_tenant_ownership", "c04_write_binding"] as const) add(code, "not_proven");
    return {
      schema: "fmcc.atendevendeia-license-preflight.v1",
      verdict: checks.some(check => check.status === "inconsistent") ? "inconsistent" : "incomplete",
      diagnosticOnly: true, deliveryEligible: false, licenseGranted: false, financialSettlementVerified: false,
      scope: { productId: input.productId, subscriptionId: input.subscriptionId, invoiceId: input.invoiceId },
      binding: bound ? { customerId: customer!.id, bindingId: bindings[0].id, externalTenantId: bindings[0].externalTenantId } : null,
      checks,
    };
  }
}
