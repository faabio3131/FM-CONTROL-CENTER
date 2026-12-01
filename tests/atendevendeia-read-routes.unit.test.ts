import { beforeEach, describe, expect, it, vi } from "vitest";
import { AuthenticationRequiredError } from "@/domain/security/tenant-context";
import { ctx, nativeSource, commercialSnapshot, usageSnapshot } from "./helpers/atendevendeia-read-fixtures";

const mocks = vi.hoisted(() => ({ context: vi.fn(), source: vi.fn(), product: vi.fn(), audit: vi.fn(), commercial: vi.fn(), usage: vi.fn() }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("@/application/security/resolve-tenant-context", () => ({ resolveTenantContext: mocks.context }));
vi.mock("@/application/audit/record-audit-event", () => ({ recordAuditEvent: mocks.audit }));
vi.mock("@/infrastructure/integration/postgres-repositories", () => ({ PostgresSourceRepository: class { findById = mocks.source; } }));
vi.mock("@/infrastructure/products/postgres-product-repository", () => ({ PostgresProductRepository: class { findById = mocks.product; } }));
vi.mock("@/application/integration/connector-composition", () => ({
  buildAtendeVendeiaCommercialConnector: () => ({ snapshot: mocks.commercial }),
  buildAtendeVendeiaOperationalUsageConnector: () => ({ snapshot: mocks.usage }),
  buildIronCommercialConnector: vi.fn(), buildKordenaCommercialConnector: vi.fn(), buildNfcoreCommercialConnector: vi.fn(),
  buildIronUsageConnector: vi.fn(), buildNfcoreOperationalUsageConnector: vi.fn(),
}));
import { GET as commercialGet } from "@/app/api/sources/[sourceId]/coverage/route";
import { GET as usageGet } from "@/app/api/sources/[sourceId]/usage/route";

const routes = [
  { domain: "commercial" as const, get: commercialGet, query: mocks.commercial },
  { domain: "usage" as const, get: usageGet, query: mocks.usage },
];
beforeEach(() => {
  vi.clearAllMocks();
  mocks.context.mockResolvedValue({ ...ctx, userId: "owner_alpha", role: "owner" });
  mocks.product.mockResolvedValue({ id: "product_alpha", tenantId: ctx.tenantId, slug: "atendevendeia", name: "Atende", status: "active" });
  mocks.audit.mockResolvedValue(undefined);
  mocks.commercial.mockResolvedValue(commercialSnapshot()); mocks.usage.mockResolvedValue(usageSnapshot());
});
describe.each(routes)("AtendeVendeIA $domain coverage route", ({ domain, get, query }) => {
  const request = () => get(new Request("https://command.example.test/api/sources/source/coverage"), { params: Promise.resolve({ sourceId: nativeSource(domain).id }) });
  beforeEach(() => mocks.source.mockResolvedValue(nativeSource(domain)));
  it("returns only safe aggregates with no-store and an audited scoped read", async () => {
    const response = await request(), body = await response.json();
    expect(response.status).toBe(200); expect(response.headers.get("cache-control")).toContain("no-store");
    expect(body.coverage.completeIntegrationCertified).toBe(false);
    expect(JSON.stringify(body)).not.toContain("local_alpha"); expect(JSON.stringify(body)).not.toContain("sub_alpha");
    expect(query).toHaveBeenCalledWith(expect.objectContaining({ tenantId: ctx.tenantId }), nativeSource(domain));
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({ tenantId: ctx.tenantId }), expect.objectContaining({ result: "success" }));
  });
  it("denies unauthenticated and non-administrator requests before looking up a source", async () => {
    mocks.context.mockRejectedValueOnce(new AuthenticationRequiredError());
    expect((await request()).status).toBe(401);
    mocks.context.mockResolvedValue({ ...ctx, userId: "viewer_alpha", role: "viewer" });
    expect((await request()).status).toBe(403); expect(mocks.source).not.toHaveBeenCalled(); expect(query).not.toHaveBeenCalled();
  });
  it("does not read a source returned from a foreign tenant", async () => {
    mocks.source.mockResolvedValue({ ...nativeSource(domain), tenantId: "foreign" });
    expect((await request()).status).toBe(404); expect(query).not.toHaveBeenCalled();
  });
  it.each([{ status: "inactive" }, { status: "unknown" }, { slug: "vendeatendeia" }, { tenantId: "other" }])("rejects invalid product authority %j", async change => {
    mocks.product.mockResolvedValue({ id: "product_alpha", tenantId: ctx.tenantId, slug: "atendevendeia", name: "Atende", status: "active", ...change });
    expect((await request()).status).toBe(403); expect(query).not.toHaveBeenCalled();
  });
  it.each([{ mappingVersion: "legacy" }, { secretRef: "env:other" }, { productId: undefined }, { config: { baseUrl: "http://unsafe.example.test" } }])("denies mismatched native source %j", async change => {
    mocks.source.mockResolvedValue({ ...nativeSource(domain), ...change });
    expect((await request()).status).toBe(403); expect(query).not.toHaveBeenCalled();
  });
  it("fails without partial data when transport reports revoked authority", async () => {
    query.mockRejectedValueOnce(new Error("PRIVATE_SECRET_PATH"));
    const response = await request(), body = await response.json();
    expect(response.status).toBe(502); expect(body).not.toHaveProperty("coverage");
    expect(JSON.stringify(body)).not.toContain("PRIVATE_SECRET_PATH");
    expect(mocks.audit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ result: "failure" }));
  });
});
