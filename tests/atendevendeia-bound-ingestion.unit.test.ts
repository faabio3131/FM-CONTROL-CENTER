import { describe, expect, it, vi } from "vitest";
import { ConnectorRuntime } from "@/application/integration/connector-runtime";
import type { CanonicalFactRepository, Connector, ConnectorFact, SourceDefinition, SourceRepository } from "@/domain/integration/contracts";
import type { ProductDefinition } from "@/domain/products/contracts";
import type { TenantContext } from "@/domain/security/tenant-context";
import { assertAtendeVendeiaSourceBinding } from "@/domain/integration/atendevendeia-source-binding";
import {
  ATENDEVENDEIA_COMMERCIAL_SECRET_REF, ATENDEVENDEIA_COMMERCIAL_SOURCE_TYPE,
  ATENDEVENDEIA_USAGE_SECRET_REF, ATENDEVENDEIA_USAGE_SOURCE_TYPE,
} from "@/domain/integration/atendevendeia-read-contract";

const context: TenantContext = { tenantId: "tenant-a", userId: "owner-a", role: "owner", correlationId: "corr-native-read" };
const source: SourceDefinition = {
  id: "source-a", tenantId: context.tenantId, productId: "product-a", name: "Atende commercial",
  sourceType: ATENDEVENDEIA_COMMERCIAL_SOURCE_TYPE, mappingVersion: ATENDEVENDEIA_COMMERCIAL_SOURCE_TYPE,
  authoritativeDomain: "commercial", syncMode: "pull", status: "configured",
  secretRef: ATENDEVENDEIA_COMMERCIAL_SECRET_REF, config: { baseUrl: "https://atende.example.test" }, freshnessSeconds: 300,
};
const product: ProductDefinition = { id: "product-a", tenantId: context.tenantId, slug: "atendevendeia", name: "AtendeVendeIA", status: "active" };
const facts: readonly ConnectorFact[] = [1, 2].map(n => ({
  externalId: `native-${n}`, factType: "atendevendeia.subscription.snapshot", payload: { external_id: `s-${n}` },
  sourceTimestamp: new Date("2026-11-30T12:00:00.000Z"),
}));

function fixture(repository: CanonicalFactRepository, result: readonly ConnectorFact[] = facts,
  sourceValue: SourceDefinition = structuredClone(source)) {
  const begin = vi.fn(async () => ({ id: "sync-native", state: "started" as const }));
  const complete = vi.fn(async () => {}), fail = vi.fn(async () => {});
  const pull = vi.fn(async () => ({ facts: result, nextCursor: "native-cursor" }));
  const connector: Connector = { sourceType: sourceValue.sourceType, capabilities: [], health: async () => "healthy", pull };
  const sources: SourceRepository = {
    findById: async () => sourceValue, list: async () => [sourceValue], create: async () => sourceValue,
  };
  return { runtime: new ConnectorRuntime(sources, { begin, complete, fail }, repository, [connector], 1000, 1, 0),
    begin, complete, fail, pull, sourceValue };
}
const syncInput = { sourceId: source.id, idempotencyKey: "native-read-once" };

describe("AtendeVendeIA persisted source authority", () => {
  it("accepts both native profiles and independent operational health changes", () => {
    expect(() => assertAtendeVendeiaSourceBinding(source, { ...source, status: "healthy" }, product)).not.toThrow();
    const usage: SourceDefinition = { ...source, sourceType: ATENDEVENDEIA_USAGE_SOURCE_TYPE,
      mappingVersion: ATENDEVENDEIA_USAGE_SOURCE_TYPE, authoritativeDomain: "operational-usage",
      secretRef: ATENDEVENDEIA_USAGE_SECRET_REF, config: { baseUrl: "https://atende.example.test", windowDays: 7 } };
    expect(() => assertAtendeVendeiaSourceBinding(usage,
      { ...usage, config: { windowDays: 7, baseUrl: "https://atende.example.test" } }, product)).not.toThrow();
  });

  it.each([
    ["missing", null], ["inactive", { ...product, status: "inactive" }],
    ["foreign tenant", { ...product, tenantId: "tenant-b" }], ["different product", { ...product, id: "product-b" }],
    ["legacy Assistant", { ...product, slug: "vendeatendeia" }],
  ])("denies a %s product", (_label, current) => {
    expect(() => assertAtendeVendeiaSourceBinding(source, source, current as ProductDefinition | null))
      .toThrow("integration.atendevendeia_source_binding_denied");
  });

  it.each([
    ["missing", null], ["foreign tenant", { ...source, tenantId: "tenant-b" }],
    ["different ID", { ...source, id: "source-b" }], ["different product", { ...source, productId: "product-b" }],
    ["different kind", { ...source, sourceType: ATENDEVENDEIA_USAGE_SOURCE_TYPE }],
    ["mapping", { ...source, mappingVersion: "v2" }], ["domain", { ...source, authoritativeDomain: "billing" }],
    ["mode", { ...source, syncMode: "hybrid" }], ["credential reference", { ...source, secretRef: ATENDEVENDEIA_USAGE_SECRET_REF }],
    ["origin", { ...source, config: { baseUrl: "https://other.example.test" } }],
    ["window", { ...source, config: { ...source.config, windowDays: 31 } }],
    ["freshness", { ...source, freshnessSeconds: 60 }],
  ])("denies source revocation or change: %s", (_label, current) => {
    expect(() => assertAtendeVendeiaSourceBinding(source, current as SourceDefinition | null, product))
      .toThrow("integration.atendevendeia_source_binding_denied");
  });

  it("rejects an invalid profile even when stored and expected rows agree", () => {
    const forged = { ...source, secretRef: "env:OTHER_PRODUCT_TOKEN" };
    expect(() => assertAtendeVendeiaSourceBinding(forged, forged, product)).toThrow("source_binding_denied");
  });
});

describe("AtendeVendeIA runtime batch boundary", () => {
  it("uses one atomic batch, keeps the original source snapshot, and never calls legacy ingest", async () => {
    const ingest = vi.fn(async () => 1);
    const ingestBoundBatch = vi.fn(async () => 1);
    const f = fixture({ ingest, ingestBoundBatch });
    f.pull.mockImplementationOnce(async () => {
      (f.sourceValue.config as Record<string, unknown>).baseUrl = "https://changed.example.test";
      return { facts, nextCursor: "native-cursor" };
    });
    const result = await f.runtime.syncPull(context, syncInput);
    expect(result).toMatchObject({ status: "completed", ingested: 2, inserted: 1 });
    expect(ingest).not.toHaveBeenCalled();
    expect(ingestBoundBatch).toHaveBeenCalledExactlyOnceWith({
      tenantId: context.tenantId, expectedSource: source, facts, correlationId: context.correlationId,
    });
    expect(f.complete).toHaveBeenCalledOnce();
  });

  it("revalidates empty pulls before marking the sync completed", async () => {
    const ingestBoundBatch = vi.fn(async () => 0);
    const f = fixture({ ingest: async () => 1, ingestBoundBatch }, []);
    await expect(f.runtime.syncPull(context, syncInput)).resolves.toMatchObject({ inserted: 0, ingested: 0 });
    expect(ingestBoundBatch).toHaveBeenCalledOnce();
  });

  it("fails before network/ledger work if atomic native persistence is not available", async () => {
    const ingest = vi.fn(async () => 1), f = fixture({ ingest });
    await expect(f.runtime.syncPull(context, syncInput)).rejects.toThrow("bound_ingestion_required");
    expect(f.begin).not.toHaveBeenCalled(); expect(f.pull).not.toHaveBeenCalled(); expect(ingest).not.toHaveBeenCalled();
  });

  it("marks rejected binding as failed without advancing the cursor or invoking legacy inserts", async () => {
    const ingest = vi.fn(async () => 1);
    const f = fixture({ ingest, ingestBoundBatch: async () => { throw new Error("binding changed"); } });
    await expect(f.runtime.syncPull(context, syncInput)).rejects.toThrow("binding changed");
    expect(f.complete).not.toHaveBeenCalled(); expect(ingest).not.toHaveBeenCalled();
    expect(f.fail).toHaveBeenCalledWith(expect.objectContaining({ errorMessage: "integration.connector_failure" }));
  });

  it.each([-1, 3, Number.NaN])("rejects invalid persisted counts %s", async count => {
    const f = fixture({ ingest: async () => 1, ingestBoundBatch: async () => count });
    await expect(f.runtime.syncPull(context, syncInput)).rejects.toThrow("canonical_fact_insert_count_invalid");
    expect(f.complete).not.toHaveBeenCalled();
  });

  it("retains the integration permission boundary", async () => {
    const ingestBoundBatch = vi.fn(async () => 2), f = fixture({ ingest: async () => 1, ingestBoundBatch });
    await expect(f.runtime.syncPull({ ...context, role: "viewer" }, syncInput)).rejects.toThrow("security.permission_denied");
    expect(f.pull).not.toHaveBeenCalled(); expect(ingestBoundBatch).not.toHaveBeenCalled();
  });
});
