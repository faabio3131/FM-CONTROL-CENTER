import { NfcoreCognitiveConnector, NFCORE_COGNITIVE_SECRET_REF } from "@/infrastructure/integration/nfcore-cognitive-connector";
import { NfcoreCommercialConnector, NFCORE_COMMERCIAL_SECRET_REF } from "@/infrastructure/integration/nfcore-commercial-connector";
import { describe, expect, it, vi } from "vitest";
import { ConnectorRuntime, RetryableConnectorError } from "@/application/integration/connector-runtime";
import type { Connector, SourceDefinition, SourceRepository } from "@/domain/integration/contracts";
import type { TenantContext } from "@/domain/security/tenant-context";

const context: TenantContext = { tenantId: "tenant-a", userId: "u1", role: "owner", correlationId: "corr-1" };
const source: SourceDefinition = {
  id: "source-1", tenantId: "tenant-a", name: "fixture", sourceType: "fixture",
  authoritativeDomain: "billing", status: "configured", syncMode: "pull", config: {}, mappingVersion: "v1", secretRef: "render:fixture",
};

function sourceRepo(sourceResult: SourceDefinition | null): SourceRepository {
  return {
    async findById() { return sourceResult; },
    async list() { return sourceResult ? [sourceResult] : []; },
    async create(tenantId, input) {
      return {
        id: "created", tenantId, name: input.name, sourceType: input.sourceType,
        authoritativeDomain: input.authoritativeDomain, status: "configured" as const, syncMode: input.syncMode,
        secretRef: input.secretRef, config: input.config ?? {}, freshnessSeconds: input.freshnessSeconds, mappingVersion: input.mappingVersion ?? "v1",
      };
    },
  };
}

function runtimeFor(sourceResult: SourceDefinition | null = source, connectorOverride?: Connector) {
  const completed = new Map<string, string>();
  const facts: unknown[] = [];
  const failures: Array<{ errorCode: string; errorMessage: string }> = [];
  const connector: Connector = connectorOverride ?? {
    sourceType: "fixture", capabilities: ["billing.read"],
    async health() { return "healthy"; },
    async pull() { return { facts: [{ externalId: "invoice-1", factType: "billing.invoice", payload: { amount: 10 }, sourceTimestamp: new Date("2026-09-20T00:00:00Z") }], nextCursor: "next" }; },
  };
  const runtime = new ConnectorRuntime(
    sourceRepo(sourceResult),
    {
      async begin(input) {
        const id = completed.get(input.idempotencyKey);
        return id ? { id, state: "completed" as const } : { id: "exec-1", state: "started" as const };
      },
      async complete(input) { completed.set("idem-1", input.id); },
      async fail(input) { failures.push({ errorCode: input.errorCode, errorMessage: input.errorMessage }); },
    },
    { async ingest(input) { facts.push(input); } },
    [connector],
    100,
    3,
    0,
  );
  return { runtime, facts, failures };
}

describe("F07 integration fabric", () => {
  it("ingere facts com provenance e respeita idempotência", async () => {
    const { runtime, facts } = runtimeFor();
    const first = await runtime.syncPull(context, { sourceId: "source-1", idempotencyKey: "idem-1" });
    const duplicate = await runtime.syncPull(context, { sourceId: "source-1", idempotencyKey: "idem-1" });
    expect(first).toMatchObject({ status: "completed", ingested: 1, nextCursor: "next" });
    expect(duplicate).toMatchObject({ status: "duplicate", ingested: 0 });
    expect(facts).toHaveLength(1);
  });

  it("distingue fatos recebidos de inserts novos e reconhece deduplicação", async () => {
    const connector: Connector = {
      sourceType: "fixture", capabilities: ["billing.read"],
      async health() { return "healthy"; },
      async pull() {
        return { facts: [
          { externalId: "f1", factType: "billing.invoice", payload: {}, sourceTimestamp: new Date("2026-11-06T10:00:00Z") },
          { externalId: "f2", factType: "billing.invoice", payload: {}, sourceTimestamp: new Date("2026-11-06T10:00:00Z") },
        ] };
      },
    };
    let attempts = 0;
    const runtime = new ConnectorRuntime(
      sourceRepo(source),
      {
        async begin() { return { id: "execution-insert", state: "started" as const }; },
        async complete() {},
        async fail() {},
      },
      { async ingest() { attempts++; return attempts === 1 ? 1 : 0; } },
      [connector], 1000, 1, 0,
    );
    const result = await runtime.syncPull(context, { sourceId: "source-1", idempotencyKey: "unique" });
    expect(result).toMatchObject({ status: "completed", ingested: 2, inserted: 1 });
  });

  it("não inventa zero inserts quando repositório não devolve contagem", async () => {
    const { runtime } = runtimeFor();
    const result = await runtime.syncPull(context, { sourceId: "source-1", idempotencyKey: "idem-no-insert-count" });
    expect(result).toMatchObject({ ingested: 1, inserted: null });
  });

  it("falha fechado quando a source não pertence ao tenant", async () => {
    const { runtime } = runtimeFor(null);
    await expect(runtime.syncPull(context, { sourceId: "other", idempotencyKey: "idem-x" }))
      .rejects.toThrow("security.cross_tenant_access_denied");
  });

  it("aplica retry apenas a falhas classificadas como transitórias", async () => {
    let attempts = 0;
    const connector: Connector = {
      sourceType: "fixture", capabilities: ["billing.read"],
      async health() { return "healthy"; },
      async pull() {
        attempts += 1;
        if (attempts < 3) throw new RetryableConnectorError();
        return { facts: [], nextCursor: "done", rateLimitRemaining: 10 };
      },
    };
    const { runtime } = runtimeFor(source, connector);
    const result = await runtime.syncPull(context, { sourceId: "source-1", idempotencyKey: "idem-1" });
    expect(attempts).toBe(3);
    expect(result).toMatchObject({ status: "completed", nextCursor: "done", rateLimitRemaining: 10 });
  });

  it("não persiste mensagem bruta de erro externo que possa conter segredo", async () => {
    const leaked = "https://provider.example.test?token=super-secret-value";
    const connector: Connector = {
      sourceType: "fixture", capabilities: ["billing.read"],
      async health() { return "healthy"; },
      async pull() { throw new Error(leaked); },
    };
    const { runtime, failures } = runtimeFor(source, connector);

    await expect(runtime.syncPull(context, { sourceId: "source-1", idempotencyKey: "idem-secret" }))
      .rejects.toThrow(leaked);

    expect(failures).toEqual([{
      errorCode: "Error",
      errorMessage: "integration.connector_failure",
    }]);
    expect(JSON.stringify(failures)).not.toContain("super-secret-value");
  });

  it.each([
    [NfcoreCognitiveConnector, "nfcore", "cognitive", NFCORE_COGNITIVE_SECRET_REF],
    [NfcoreCommercialConnector, "nfcore_commercial", "commercial", NFCORE_COMMERCIAL_SECRET_REF],
  ] as const)("reports the precise NFCore rejection before fetch (%s)", async (Adapter, prefix, domain, secretRef) => {
    const fetcher = vi.fn<typeof fetch>();
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const connector = new Adapter(() => "x".repeat(40), fetcher,
        () => ["https://api.nfcore.example.test"], () => context.tenantId);
      const linked: SourceDefinition = { ...source, sourceType: connector.sourceType,
        mappingVersion: connector.sourceType, authoritativeDomain: domain, secretRef,
        productId: "product-1", config: { baseUrl: "https://api.nfcore.example.test" } };
      for (const [definition, inputContext, suffix] of [
        [{ ...linked, productId: undefined }, context, "scope_denied.product_unbound"],
        [{ ...linked, mappingVersion: "wrong" }, context, "scope_denied.mapping_version_mismatch"],
        [linked, { ...context, correlationId: "invalid id" }, "context_invalid.correlation_id"],
        [{ ...linked, config: { baseUrl: "https://unapproved.example.test" } }, context, "origin_not_allowed"],
      ] as const) {
        const { runtime, failures, facts } = runtimeFor(definition, connector);
        const code = `${prefix}.${suffix}`;
        await expect(runtime.syncPull(inputContext, { sourceId: source.id, idempotencyKey: "nfcore-test" }))
          .rejects.toThrow(code);
        expect(failures[0]?.errorMessage).toBe(code);
        expect(facts).toHaveLength(0);
        expect(JSON.parse(String(log.mock.lastCall?.[0]))).toMatchObject({
          event: "connector_sync_failed", errorMessage: code, failureRecorded: true,
        });
      }
      expect(fetcher).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });

  it("preserves the original connector error when the sync failure write fails", async () => {
    const original = new Error("Bearer confidential");
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const runtime = new ConnectorRuntime(sourceRepo(source), {
      async begin() { return { id: "exec-1", state: "started" }; },
      async complete() {},
      async fail() { throw new Error("database connection details"); },
    }, { async ingest() {} }, [{
      sourceType: source.sourceType, capabilities: [], async health() { return "unavailable"; },
      async pull() { throw original; },
    }]);
    try {
      await expect(runtime.syncPull(context, { sourceId: source.id, idempotencyKey: "db-failure" }))
        .rejects.toBe(original);
      const output = String(log.mock.lastCall?.[0]);
      expect(JSON.parse(output)).toMatchObject({
        event: "connector_sync_failed", errorMessage: "integration.connector_failure", failureRecorded: false,
      });
      expect(output).not.toMatch(/confidential|connection details/);
    } finally {
      log.mockRestore();
    }
  });

  it("nega sync para papel sem integration:write", async () => {
    const viewer: TenantContext = { ...context, role: "viewer" };
    const { runtime } = runtimeFor();
    await expect(runtime.syncPull(viewer, { sourceId: "source-1", idempotencyKey: "idem-viewer" }))
      .rejects.toThrow("security.permission_denied:integration:write");
  });

  it("expõe health pelo connector boundary", async () => {
    const { runtime } = runtimeFor();
    await expect(runtime.health(context, "source-1")).resolves.toBe("healthy");
  });

  it("persiste o health quando o repositório suporta estado operacional", async () => {
    const updates: string[] = [];
    const sources = {
      ...sourceRepo(source),
      async updateStatus(
        tenantId: string,
        sourceId: string,
        status: "configured" | "healthy" | "degraded" | "unavailable",
      ) {
        expect(tenantId).toBe("tenant-a");
        expect(sourceId).toBe("source-1");
        updates.push(status);
      },
    };
    const runtime = new ConnectorRuntime(
      sources,
      {
        async begin() {
          return { id: "unused", state: "started" as const };
        },
        async complete() {},
        async fail() {},
      },
      { async ingest() {} },
      [{
        sourceType: "fixture",
        capabilities: ["billing.read"],
        async health() {
          return "degraded";
        },
      }],
      100,
      1,
      0,
    );

    await expect(runtime.health(context, "source-1")).resolves.toBe("degraded");
    expect(updates).toEqual(["degraded"]);
  });
});
