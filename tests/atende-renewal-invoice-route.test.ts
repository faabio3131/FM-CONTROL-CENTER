import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { uiId } from "./support/atende-license-ui-fixture";
const mocks = vi.hoisted(() => ({ context: vi.fn(), headers: vi.fn(), proof: vi.fn(), prepare: vi.fn(), audit: vi.fn() }));
vi.mock("next/headers", () => ({ headers: mocks.headers }));
vi.mock("@/application/security/resolve-tenant-context", () => ({ resolveTenantContext: mocks.context }));
vi.mock("@/application/security/password-step-up", () => ({ verifyPasswordStepUp: mocks.proof, StepUpRequiredError: class extends Error {} }));
vi.mock("@/application/audit/record-audit-event", () => ({ recordAuditEvent: mocks.audit }));
vi.mock("@/infrastructure/billing/postgres-product-billing-authority-repository", () => ({
  PostgresProductBillingAuthorityRepository: class { prepareSubscriptionInvoice = mocks.prepare; },
}));
import { POST } from "../src/app/api/billing/products/[productId]/prepare/route";
const origin = "https://command.example.test";
const input = { password: "synthetic-only", externalTenantId: "tenant-ui", planCode: "BASIC_MONTHLY",
  renewal: { expectedRevision: 1, periodStart: "2027-01-01T12:00:00.000Z", periodEnd: "2027-02-01T12:00:00.000Z",
    approvalReference: "approval/test" } };
const owner = { tenantId: "fm-org", userId: "fm-admin", role: "owner", correlationId: "test-correlation" };
function call(body: unknown = input, requestOrigin = origin) {
  const headers = { "content-type": "application/json", origin: requestOrigin, "x-idempotency-key": uiId(99) };
  mocks.headers.mockResolvedValue(new Headers(headers));
  return POST(new Request(origin + "/api/billing/products/" + uiId(1) + "/prepare", {
    method: "POST", headers, body: JSON.stringify(body),
  }), { params: Promise.resolve({ productId: uiId(1) }) });
}
describe("C06 renewal invoice HTTP authority", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("FM_COMMAND_PLATFORM_ORGANIZATION_ID", "fm-org");
    vi.stubEnv("FMCC_ATENDEVENDEIA_RENEWAL_INVOICE_ENABLED", "true");
    vi.stubEnv("BETTER_AUTH_URL", origin);
    mocks.context.mockResolvedValue(owner);
    mocks.proof.mockImplementation(async () => ({ userId: owner.userId, verifiedAt: new Date() }));
    mocks.prepare.mockResolvedValue({ productId: uiId(1), subscriptionId: uiId(10), customerId: uiId(9), invoiceId: uiId(44),
      planCode: input.planCode, amountMinor: 19900, currency: "BRL", gatewayAccountId: uiId(20),
      invoiceStatus: "pending", idempotentReplay: false });
    mocks.audit.mockResolvedValue(undefined);
  });
  afterEach(() => vi.unstubAllEnvs());
  it("uses the canonical preparation service after corporate same-origin step-up", async () => {
    const response = await call();
    expect(response.status).toBe(201);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(mocks.prepare).toHaveBeenCalledWith(expect.objectContaining({ tenantId: owner.tenantId,
      externalTenantId: input.externalTenantId, planCode: input.planCode, renewal: input.renewal, idempotencyKey: uiId(99) }));
    expect(mocks.audit).toHaveBeenCalledTimes(1);
  });
  it("rejects foreign origin, tenant, spoofed amounts and disabled renewal before persistence", async () => {
    expect((await call(input, "https://foreign.example.test")).status).toBe(403);
    expect((await call({ ...input, amountMinor: 1 })).status).toBe(400);
    mocks.context.mockResolvedValue({ ...owner, tenantId: "foreign-org" });
    expect((await call()).status).toBe(403);
    mocks.context.mockResolvedValue(owner);
    vi.stubEnv("FMCC_ATENDEVENDEIA_RENEWAL_INVOICE_ENABLED", "false");
    expect((await call()).status).toBe(400);
    expect(mocks.prepare).not.toHaveBeenCalled();
  });
  it("rejects stale or different-actor step-up before persistence", async () => {
    mocks.proof.mockResolvedValue({ userId: owner.userId, verifiedAt: new Date(Date.now() - 301000) });
    expect((await call()).status).toBe(403);
    mocks.proof.mockResolvedValue({ userId: "different", verifiedAt: new Date() });
    expect((await call()).status).toBe(403);
    expect(mocks.prepare).not.toHaveBeenCalled();
  });
  it("does not expose infrastructure error details", async () => {
    mocks.prepare.mockRejectedValue(new Error("private infrastructure details"));
    const response = await call();
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "billing.prepare_failed" });
    expect(response.headers.get("cache-control")).toContain("no-store");
  });
});
