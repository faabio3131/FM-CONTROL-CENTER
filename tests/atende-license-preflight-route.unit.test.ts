import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  AuthenticationRequiredError, PermissionDeniedError, TenantScopeRequiredError,
} from "@/domain/security/tenant-context";
import {
  AtendeLicensePreflightDenied, AtendeLicensePreflightInputError,
} from "@/application/billing/atende-license-preflight-service";

const mocks = vi.hoisted(() => ({ context: vi.fn(), inspect: vi.fn() }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("@/application/security/resolve-tenant-context", () => ({ resolveTenantContext: mocks.context }));
vi.mock("@/application/billing/atende-license-preflight-service", async importOriginal => ({
  ...await importOriginal<typeof import("@/application/billing/atende-license-preflight-service")>(),
  AtendeLicensePreflightService: class { inspect = mocks.inspect; },
}));
vi.mock("@/infrastructure/billing/postgres-atende-license-preflight-repository", () => ({
  PostgresAtendeLicensePreflightRepository: class {},
}));
import { GET } from "@/app/api/billing/products/[productId]/atende-license-preflight/route";

const productId = "11111111-1111-4111-8111-111111111111";
const subscriptionId = "22222222-2222-4222-8222-222222222222";
const invoiceId = "33333333-3333-4333-8333-333333333333";
const context = { tenantId: "fm", userId: "fm-owner", role: "owner", correlationId: "preflight-test" };
const query = `subscriptionId=${subscriptionId}&invoiceId=${invoiceId}`;
const request = (suffix = query) => GET(new Request(`https://command.example.test/api/billing/products/${productId}/atende-license-preflight?${suffix}`), {
  params: Promise.resolve({ productId }),
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.context.mockResolvedValue(context);
  mocks.inspect.mockResolvedValue({
    schema: "fmcc.atendevendeia-license-preflight.v1", verdict: "incomplete", diagnosticOnly: true,
    deliveryEligible: false, licenseGranted: false, financialSettlementVerified: false,
    scope: { productId, subscriptionId, invoiceId }, binding: null,
    checks: [{ code: "canonical_settlement", status: "not_proven" }],
  });
});

describe("Atende license preflight HTTP boundary", () => {
  it("passes only authenticated identity and exact selectors to the diagnostic", async () => {
    const response = await request();
    expect(response.status).toBe(200);
    expect(mocks.inspect).toHaveBeenCalledExactlyOnceWith(context, { productId, subscriptionId, invoiceId });
    expect(await response.json()).toMatchObject({
      diagnosticOnly: true, deliveryEligible: false, licenseGranted: false, financialSettlementVerified: false,
    });
    expect(response.headers.get("cache-control")).toBe("private, no-store, max-age=0");
    expect(response.headers.get("vary")).toBe("Cookie");
  });

  it.each(["viewer", "analyst", "member"])("denies %s before querying financial data", async role => {
    mocks.context.mockResolvedValue({ ...context, role });
    const response = await request();
    expect(response.status).toBe(403);
    expect(mocks.inspect).not.toHaveBeenCalled();
    expect(response.headers.get("cache-control")).toContain("no-store");
  });

  it("does not query a domain without an authenticated session", async () => {
    mocks.context.mockRejectedValue(new AuthenticationRequiredError());
    const response = await request();
    expect(response.status).toBe(401);
    expect(mocks.inspect).not.toHaveBeenCalled();
  });

  it.each([
    "", `subscriptionId=${subscriptionId}`, `${query}&tenantId=other`, `${query}&customerId=other`,
    `${query}&invoiceId=${invoiceId}`, `${query}&subscriptionId=${subscriptionId}`, `${query}&deliveryEligible=true`,
  ])("rejects missing, duplicated or authority-bearing query parameters: %s", async invalid => {
    const response = await request(invalid);
    expect(response.status).toBe(400);
    expect(mocks.inspect).not.toHaveBeenCalled();
  });

  it.each([
    { error: new AtendeLicensePreflightDenied(), status: 403 },
    { error: new PermissionDeniedError("billing:read"), status: 403 },
    { error: new TenantScopeRequiredError(), status: 403 },
    { error: new AtendeLicensePreflightInputError(), status: 400 },
    { error: new Error("PRIVATE_DATABASE_URL_WITH_SECRET"), status: 503 },
  ])("sanitizes a service failure with status $status", async ({ error, status }) => {
    mocks.inspect.mockRejectedValue(error);
    const response = await request();
    expect(response.status).toBe(status);
    const body = await response.json();
    expect(Object.keys(body)).toEqual(["error"]);
    expect(JSON.stringify(body)).not.toContain("PRIVATE_DATABASE");
    expect(response.headers.get("cache-control")).toContain("no-store");
  });
});
