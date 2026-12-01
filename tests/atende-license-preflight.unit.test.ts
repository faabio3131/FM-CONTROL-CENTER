import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ATENDE_PREFLIGHT_CHECK_CODES, AtendeLicensePreflightDenied, AtendeLicensePreflightInputError,
  AtendeLicensePreflightService, type AtendeLicenseCandidate, type AtendeLicensePreflightRepository,
  type AtendeLicensePreflightSnapshot,
} from "@/application/billing/atende-license-preflight-service";
import type { TenantContext } from "@/domain/security/tenant-context";

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const context: TenantContext = { tenantId: "fm-preflight", userId: "operator", role: "owner", correlationId: "synthetic-c04" };
const input = { productId: uuid(1), subscriptionId: uuid(2), invoiceId: uuid(3) };
function snapshot(): AtendeLicensePreflightSnapshot {
  const tenantId = context.tenantId;
  return {
    product: { id: input.productId, tenantId, slug: "atendevendeia", status: "active" },
    subscription: { id: input.subscriptionId, tenantId, productId: input.productId, customerId: uuid(4), planCode: "BASIC", status: "active" },
    customer: { id: uuid(4), tenantId },
    bindings: [{ id: uuid(5), tenantId, productId: input.productId, customerId: uuid(4), externalTenantId: "local-alpha" }],
    plan: { id: uuid(6), tenantId, productId: input.productId, planCode: "BASIC", status: "active" },
    invoice: { id: input.invoiceId, tenantId, productId: input.productId, customerId: uuid(4), subscriptionId: input.subscriptionId,
      gatewayAccountId: uuid(7), status: "paid", amountMinor: 1000, currency: "BRL" },
    gateway: { id: uuid(7), tenantId, provider: "asaas", environment: "sandbox", status: "enabled" },
    payment: { id: uuid(8), tenantId, invoiceId: input.invoiceId, gatewayAccountId: uuid(7), status: "received" },
  };
}
function fixture(value = snapshot(), candidates: readonly AtendeLicenseCandidate[] = []) {
  vi.stubEnv("FM_COMMAND_PLATFORM_ORGANIZATION_ID", context.tenantId);
  const repository: AtendeLicensePreflightRepository = {
    read: vi.fn(async () => value), listCandidates: vi.fn(async () => ({ product: value.product, items: candidates })),
  };
  return { repository, service: new AtendeLicensePreflightService(repository) };
}
const status = (view: Awaited<ReturnType<AtendeLicensePreflightService["inspect"]>>, code: string) =>
  view.checks.find(check => check.code === code)?.status;
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe("AtendeVendeIA C04 commercial preflight never grants authority", () => {
  it("keeps all native proof gaps explicit even when canonical rows say active, paid and received", async () => {
    const { service, repository } = fixture();
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const view = await service.inspect(context, input);
    expect(repository.read).toHaveBeenCalledExactlyOnceWith(context.tenantId, input);
    expect(view).toMatchObject({ schema: "fmcc.atendevendeia-license-preflight.v1", verdict: "incomplete", diagnosticOnly: true,
      deliveryEligible: false, licenseGranted: false, financialSettlementVerified: false,
      scope: input, binding: { customerId: uuid(4), bindingId: uuid(5), externalTenantId: "local-alpha" } });
    expect(view.checks.map(check => check.code)).toEqual([...ATENDE_PREFLIGHT_CHECK_CODES]);
    expect(view.checks.filter(check => check.status === "not_proven").map(check => check.code)).toEqual([
      "immutable_plan_mapping", "contract_period_start", "canonical_settlement", "saas_tenant_ownership", "c04_write_binding",
    ]);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(JSON.stringify(view)).not.toContain("ready");
  });

  it.each(["received", "RECEIVED", "CONFIRMED", "pending", "refunded"])("does not turn payment status %s into settlement evidence", async paymentStatus => {
    const base = snapshot();
    const { service } = fixture({ ...base, payment: { ...base.payment!, status: paymentStatus } });
    const view = await service.inspect(context, input);
    expect(status(view, "payment_record")).toBe("observed");
    expect(status(view, "canonical_settlement")).toBe("not_proven");
    expect(view.financialSettlementVerified).toBe(false);
    expect(view.deliveryEligible).toBe(false);
  });

  it("denies non-FM actors, anonymous identity and non-billing roles before repository access", async () => {
    const { service, repository } = fixture();
    for (const bad of [{ ...context, tenantId: "foreign" }, { ...context, userId: "" },
      { ...context, role: "viewer" as const }, { ...context, role: "analyst" as const }]) {
      await expect(service.inspect(bad, input)).rejects.toThrow();
      await expect(service.listCandidates(bad, input.productId)).rejects.toThrow();
    }
    vi.stubEnv("FM_COMMAND_PLATFORM_ORGANIZATION_ID", "");
    await expect(service.inspect(context, input)).rejects.toBeInstanceOf(AtendeLicensePreflightDenied);
    expect(repository.read).not.toHaveBeenCalled();
    expect(repository.listCandidates).not.toHaveBeenCalled();
  });

  it("accepts the existing corporate admin role and rejects malformed or injected selectors", async () => {
    const { service, repository } = fixture();
    await expect(service.inspect({ ...context, role: "admin" }, input)).resolves.toMatchObject({ deliveryEligible: false });
    vi.mocked(repository.read).mockClear();
    for (const bad of [{ ...input, invoiceId: "../invoice" }, { ...input, productId: "" },
      { ...input, tenantId: "foreign" }, { ...input, ready: true }]) {
      await expect(service.inspect(context, bad)).rejects.toBeInstanceOf(AtendeLicensePreflightInputError);
    }
    expect(repository.read).not.toHaveBeenCalled();
  });

  it.each(["vendeatendeia", "ATENDEVENDEIA", "iron", "atendevendeia "])("rejects a non-native product identity %s", async slug => {
    const base = snapshot();
    const { service } = fixture({ ...base, product: { ...base.product!, slug } });
    await expect(service.inspect(context, input)).rejects.toBeInstanceOf(AtendeLicensePreflightDenied);
    await expect(service.listCandidates(context, input.productId)).rejects.toBeInstanceOf(AtendeLicensePreflightDenied);
  });

  it("diagnoses a revoked product or gateway without claiming a new grant", async () => {
    const base = snapshot();
    const { service } = fixture({ ...base, product: { ...base.product!, status: "inactive" }, gateway: { ...base.gateway!, status: "revoked" } });
    const view = await service.inspect(context, input);
    expect(view.verdict).toBe("inconsistent");
    expect(status(view, "native_product")).toBe("inconsistent");
    expect(status(view, "payment_gateway")).toBe("inconsistent");
    expect(view.deliveryEligible).toBe(false);
    await expect(service.listCandidates(context, input.productId)).rejects.toBeInstanceOf(AtendeLicensePreflightDenied);
  });

  it("identifies missing rows without making missing data look like a positive check", async () => {
    const base = snapshot();
    const { service } = fixture({ ...base, customer: null, bindings: [], plan: null, invoice: null, gateway: null, payment: null });
    const view = await service.inspect(context, input);
    for (const code of ["commercial_customer", "customer_tenant_binding", "commercial_plan", "commercial_invoice", "payment_gateway", "payment_record"]) {
      expect(status(view, code)).toBe("missing");
    }
    expect(view.binding).toBeNull();
    expect(view.verdict).toBe("incomplete");
  });

  it("does not choose an arbitrary binding when results are ambiguous or the local ID is invalid", async () => {
    const base = snapshot();
    for (const bindings of [[...base.bindings, { ...base.bindings[0], id: uuid(9), externalTenantId: "local-beta" }],
      [{ ...base.bindings[0], externalTenantId: "../other-tenant" }]]) {
      const view = await fixture({ ...base, bindings }).service.inspect(context, input);
      expect(status(view, "customer_tenant_binding")).toBe("inconsistent");
      expect(view.binding).toBeNull();
    }
  });

  it("fails closed if a repository returns any foreign identity or mismatched financial chain", async () => {
    const base = snapshot();
    const cases: AtendeLicensePreflightSnapshot[] = [
      { ...base, customer: { ...base.customer!, tenantId: "foreign" } },
      { ...base, invoice: { ...base.invoice!, customerId: uuid(99) } },
      { ...base, invoice: { ...base.invoice!, subscriptionId: uuid(99) } },
      { ...base, payment: { ...base.payment!, gatewayAccountId: uuid(99) } },
      { ...base, bindings: [{ ...base.bindings[0], productId: uuid(99) }] },
      { ...base, plan: { ...base.plan!, planCode: "PREMIUM" } },
    ];
    for (const value of cases) {
      await expect(fixture(value).service.inspect(context, input)).rejects.toBeInstanceOf(AtendeLicensePreflightDenied);
    }
  });

  it("bounds candidates, signals truncation and sanitizes records instead of spreading repository data", async () => {
    const rows = Array.from({ length: 51 }, (_, n) => ({ subscriptionId: input.subscriptionId, invoiceId: uuid(100 + n),
      planCode: "BASIC", invoiceStatus: "paid", externalTenantId: "local-alpha", secretRef: "never-expose" }));
    const { service, repository } = fixture(snapshot(), rows);
    const view = await service.listCandidates(context, input.productId);
    expect(repository.listCandidates).toHaveBeenCalledExactlyOnceWith(context.tenantId, input.productId, 51);
    expect(view).toMatchObject({ authority: "fmcc_billing_invoice_and_subscription", limit: 50, truncated: true });
    expect(view.items).toHaveLength(50);
    expect(JSON.stringify(view)).not.toContain("never-expose");
    expect(JSON.stringify(view)).not.toContain("secretRef");
    const empty = await fixture().service.listCandidates(context, input.productId);
    expect(empty).toMatchObject({ items: [], truncated: false });
  });
});
