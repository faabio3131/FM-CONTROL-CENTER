import { describe, expect, it, vi } from "vitest";
import { parseAtendeVendeiaCommercial, parseAtendeVendeiaHealth, parseAtendeVendeiaUsage } from "@/infrastructure/integration/atendevendeia-read-parsers";
import { projectCommercialCoverage } from "@/application/integration/commercial-source-coverage";
import { projectOperationalUsageCoverage } from "@/application/integration/operational-usage-coverage";
import { ATENDEVENDEIA_COMMERCIAL_SOURCE_TYPE, ATENDEVENDEIA_USAGE_SOURCE_TYPE } from "@/domain/integration/atendevendeia-read-contract";
import { availableSaasProfiles, profileForSourceType, sourceMatchesAdapter, publicAdapterCatalog } from "@/application/integration/saas-adapter-profiles";
import { buildSaasAdapterPreflight } from "@/application/integration/saas-adapter-preflight";
import { SourceRegistryService } from "@/application/integration/source-registry-service";
import type { SourceRepository } from "@/domain/integration/contracts";
import type { ProductRepository } from "@/domain/products/contracts";
import type { TenantContext } from "@/domain/security/tenant-context";
import { asOf, ctx, nativeSource, commercialSnapshot, usageSnapshot } from "./helpers/atendevendeia-read-fixtures";

describe("AtendeVendeIA read model authority and C08 profile parity", () => {
  it("preserves the four plan feature sets and missing subscription without adding trial or price authority", () => {
    const snapshot = parseAtendeVendeiaCommercial(commercialSnapshot(), asOf);
    expect(snapshot.catalog.map(x => x.code)).toEqual(["BASIC", "STANDARD", "PRO", "PREMIUM"]);
    expect(snapshot.catalog[0].features).not.toContain("PAYMENTS");
    expect(snapshot.catalog[3].features).toContain("AUTONOMOUS_SALES");
    expect(snapshot.entitlements[1]).toMatchObject({ active: false, reason: "MISSING_SUBSCRIPTION", limits: {} });
    const report = projectCommercialCoverage(ATENDEVENDEIA_COMMERCIAL_SOURCE_TYPE, snapshot);
    expect(report.snapshotFactCount).toBe(1);
    expect(report.collections.find(c => c.code === "product_accounts")?.reportedRecords).toBeNull();
    expect(report.collections.find(c => c.code === "trials")?.reportedRecords).toBeNull();
    expect(report.collections.find(c => c.code === "billing_transactions")).toMatchObject({ authority: "fm-command", reportedRecords: null });
    expect(report.completeIntegrationCertified).toBe(false);
    expect(JSON.stringify(report)).not.toContain("local_alpha");
    expect(JSON.stringify(report)).not.toContain("sub_alpha");
    expect(report.notes?.join(" ")).toContain("quotas não são integrados");
  });
  it.each([
    { schema_version: "unknown" }, { product_code: "VENDEATENDEIA" }, { as_of: "2026-11-30T11:59:59.000Z" },
    { prices: [{ amount: 1 }] }, { customers: [] }, { customers: [commercialSnapshot().customers[0], commercialSnapshot().customers[0]] },
    { product_accounts: [{ external_id: "invented" }] }, { trials: [{ external_id: "invented" }] },
    { billing_transactions: [{ external_id: "invented" }] }, { catalog: commercialSnapshot().catalog.slice(0, 3) },
    { catalog: [...commercialSnapshot().catalog.slice(0, 3), commercialSnapshot().catalog[0]] },
    { subscriptions: [{ ...commercialSnapshot().subscriptions[0], plan_code: "ASSISTANT_ALL_FUNCTIONS" }] },
    { subscriptions: [{ ...commercialSnapshot().subscriptions[0], status: "TRIAL" }] },
    { subscriptions: [{ ...commercialSnapshot().subscriptions[0], customer_external_id: "other" }] },
    { subscriptions: [{ ...commercialSnapshot().subscriptions[0], period_start: "2026-02-30T00:00:00.000Z" }] },
    { subscriptions: [{ ...commercialSnapshot().subscriptions[0], updated_at: "2026-11-30T12:00:00.001Z" }] },
    { subscriptions: [{ ...commercialSnapshot().subscriptions[0], secret: "PRIVATE" }] },
    { subscriptions: [commercialSnapshot().subscriptions[0], commercialSnapshot().subscriptions[0]] },
    { entitlements: [{ ...commercialSnapshot().entitlements[0], active: false }, commercialSnapshot().entitlements[1]] },
    { entitlements: [{ ...commercialSnapshot().entitlements[0], features: ["PAYMENTS"] }, commercialSnapshot().entitlements[1]] },
    { entitlements: [{ ...commercialSnapshot().entitlements[0], limits: { aiActionsPerMonth: -1 } }, commercialSnapshot().entitlements[1]] },
    { entitlements: [commercialSnapshot().entitlements[0]] },
    { summary: { ...commercialSnapshot().summary, missing_subscription_count: 0 } },
    { coverage: { ...commercialSnapshot().coverage, quotas: "ENFORCED" } },
    { facts: [] }, { facts: [{ ...commercialSnapshot().facts[0], external_id: "forged" }] },
    { facts: [{ ...commercialSnapshot().facts[0], source_timestamp: asOf }] },
  ])("fails the full commercial snapshot for inconsistent or uncontracted data %j", change => {
    expect(() => parseAtendeVendeiaCommercial({ ...commercialSnapshot(), ...change }, asOf)).toThrow();
  });
  it("keeps known tokens and estimated cost separate from missing measurements", () => {
    const snapshot = parseAtendeVendeiaUsage(usageSnapshot(), asOf, 7);
    expect(snapshot.totals).toMatchObject({ input_tokens_known: 20, input_tokens_missing_events: 1, estimated_cost_micro_usd: 23, unknown_cost_events: 1 });
    const report = projectOperationalUsageCoverage(ATENDEVENDEIA_USAGE_SOURCE_TYPE, snapshot);
    expect(report.measurementKind).toBe("recorded_events");
    expect(report.groups[0]).toMatchObject({ measured: 2, limit: null });
    expect(report.summary.find(x => x.code === "unknown_cost_events")?.count).toBe(1);
    expect(report.notes?.join(" ")).toContain("não aplica quotas");
    expect(report.truncated).toBe(false); expect(report.completeIntegrationCertified).toBe(false);
  });
  it("accepts a verified empty usage window and reports no paid model independently", () => {
    const zero = Object.fromEntries(Object.keys(usageSnapshot().totals).map(key => [key, 0]));
    expect(parseAtendeVendeiaUsage({ ...usageSnapshot(), groups: [], totals: zero }, asOf, 7).totals.event_count).toBe(0);
    const totals = { ...usageSnapshot().totals, event_count: 1, input_tokens_known: 0, output_tokens_known: 0,
      estimated_cost_micro_usd: 0, estimated_cost_events: 0, unknown_cost_events: 0, no_paid_model_events: 1 };
    const groups = [{ ...usageSnapshot().groups[0], ...totals, provider: "fm-cognitive", model: "commercial-baseline-v1" }];
    expect(parseAtendeVendeiaUsage({ ...usageSnapshot(), totals, groups }, asOf, 7).totals.no_paid_model_events).toBe(1);
  });
  it.each([
    { schema_version: "unknown" }, { product_code: "VENDEATENDEIA" }, { cost_currency: "BRL" }, { cost_unit: "USD" },
    { quota_enforcement: "ENFORCED" }, { metering: "ALL_REQUESTS" }, { window_days: 31 },
    { window_start: "2026-11-20T12:00:00.000Z" }, { as_of: "2026-11-30T11:00:00.000Z" }, { rawPrompt: "PRIVATE" },
    { groups: [usageSnapshot().groups[0], usageSnapshot().groups[0]] },
    { groups: [{ ...usageSnapshot().groups[0], provider: "unknown" }] },
    { groups: [{ ...usageSnapshot().groups[0], model: "private@example.com" }] },
    { groups: [{ ...usageSnapshot().groups[0], capability: "INVENTED" }] },
    { groups: [{ ...usageSnapshot().groups[0], outcome: "INVENTED" }] },
    { groups: [{ ...usageSnapshot().groups[0], input_tokens_missing_events: 3 }] },
    { groups: [{ ...usageSnapshot().groups[0], estimated_cost_events: 0 }] },
    { groups: [{ ...usageSnapshot().groups[0], estimated_cost_micro_usd: -1 }] },
    { groups: [{ ...usageSnapshot().groups[0], input_tokens_known: 1.5 }] },
    { groups: [{ ...usageSnapshot().groups[0], no_paid_model_events: 1 }] },
    { totals: { ...usageSnapshot().totals, event_count: 3 } },
    { totals: { ...usageSnapshot().totals, output_tokens_known: Number.MAX_SAFE_INTEGER + 1 } },
    { groups: Array.from({ length: 501 }, () => usageSnapshot().groups[0]) },
  ])("rejects partial, inconsistent or fabricated usage %j", change => {
    expect(() => parseAtendeVendeiaUsage({ ...usageSnapshot(), ...change }, asOf, 7)).toThrow();
  });
  it("does not accept multi-domain or unsigned semantics in native health", () => {
    for (const capabilities of [["health"], ["health", "usage"], ["health", "commercial", "usage"], ["health", "health"]]) {
      expect(() => parseAtendeVendeiaHealth({ status: "ok", product_code: "ATENDEVENDEIA", read_only: true, capabilities }, "commercial")).toThrow();
    }
  });
  it("registers native commercial/usage alongside an explicitly different universal profile", () => {
    const profiles = availableSaasProfiles([{ slug: "atendevendeia", status: "active" }]);
    const native = profiles.filter(p => p.productSlug === "atendevendeia");
    expect(native.map(p => p.sourceType)).toEqual([ATENDEVENDEIA_COMMERCIAL_SOURCE_TYPE, ATENDEVENDEIA_USAGE_SOURCE_TYPE, "fmcc-saas-usage-v1"]);
    expect(native[0].readContract).toMatchObject({ method: "POST", authentication: "hmac-sha256-request-and-response" });
    expect(native[2].readContract).toMatchObject({ method: "GET", authentication: "bearer" });
    expect(sourceMatchesAdapter(nativeSource(), profileForSourceType(ATENDEVENDEIA_COMMERCIAL_SOURCE_TYPE)!)).toBe(true);
    expect(sourceMatchesAdapter(nativeSource("usage"), native[0])).toBe(false);
    expect(JSON.stringify(publicAdapterCatalog(profiles))).not.toContain("secretRef");
    const product = { id: "product_alpha", tenantId: ctx.tenantId, slug: "atendevendeia", name: "Atende", status: "active" as const };
    const preflight = buildSaasAdapterPreflight(ctx.tenantId, [product], [nativeSource(), nativeSource("usage")], profiles);
    expect(preflight.rows.map(r => r.status)).toEqual(["local_contract_ready", "local_contract_ready"]);
    expect(preflight.rows.every(r => r.authenticatedSaasE2eCertified === false)).toBe(true);
  });
  it("registry rejects legacy slug, bad native config, missing product and whitespace profile bypass", async () => {
    const source = nativeSource(), create = vi.fn(async () => source);
    const sources = { create } as unknown as SourceRepository;
    const findById = vi.fn(async () => ({ id: source.productId!, tenantId: source.tenantId, slug: "atendevendeia", name: "Atende", status: "active" as const }));
    const service = new SourceRegistryService(sources, { findById } as unknown as ProductRepository);
    const context = { ...ctx, role: "owner", userId: "synthetic_owner" } as TenantContext;
    await expect(service.register(context, source)).resolves.toMatchObject({ id: source.id });
    expect(create).toHaveBeenCalledTimes(1);
    await expect(service.register(context, { ...source, sourceType: source.sourceType + " ", productId: undefined })).rejects.toThrow();
    await expect(service.register(context, { ...source, config: { baseUrl: "https://evil.example.test/path" } })).rejects.toThrow();
    await expect(service.register(context, { ...source, config: { baseUrl: source.config.baseUrl, windowDays: 7 } })).rejects.toThrow();
    findById.mockResolvedValue({ id: source.productId!, tenantId: source.tenantId, slug: "vendeatendeia", name: "Legacy", status: "active" });
    await expect(service.register(context, source)).rejects.toThrow();
    expect(create).toHaveBeenCalledTimes(1);
  });
});
