import { describe, expect, it, vi } from "vitest";
import {
  IRON_COMMERCIAL_SECRET_REF,
  IRON_COMMERCIAL_SOURCE_TYPE,
  IronCommercialConnector,
} from "@/infrastructure/integration/iron-commercial-connector";

const source = {
  id: "source-iron",
  tenantId: "fm-tenant",
  productId: "product-iron",
  name: "IRON FIT CORE Commercial",
  sourceType: IRON_COMMERCIAL_SOURCE_TYPE,
  authoritativeDomain: "commercial",
  status: "configured" as const,
  syncMode: "pull" as const,
  secretRef: IRON_COMMERCIAL_SECRET_REF,
  config: { baseUrl: "https://iron.example.test" },
  freshnessSeconds: 300,
  mappingVersion: "iron-commercial-v1",
};

const context = {
  tenantId: "fm-tenant",
  correlationId: "corr-iron-1",
  timeoutMs: 5000,
};

describe("IRON commercial connector", () => {
  it("pulls canonical facts through the governed snapshot", async () => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify({
      schema_version: "iron.fmcc.commercial.v1",
      product_code: "IRON_FIT_CORE",
      as_of: "2026-10-12T00:00:00.000Z",
      customers: [],
      trials: [],
      subscriptions: [],
      entitlements: [],
      onboarding: [],
      billing_transactions: [],
      summary: { customers: 0, active_subscriptions: 0 },
      facts: [{
        external_id: "tenant:gym-1",
        fact_type: "iron.tenant",
        payload: { tenant_id: "gym-1" },
        source_timestamp: "2026-10-12T00:00:00.000Z",
      }],
      coverage: { billing_transactions: "FM_COMMAND_AUTHORITY" },
    }), { status: 200, headers: { "content-type": "application/json" } }));

    const connector = new IronCommercialConnector(
      () => "x".repeat(40),
      fetcher as typeof fetch,
      () => ["https://iron.example.test"],
      () => "fm-tenant",
    );

    const result = await connector.pull(context, source);
    expect(result.facts).toHaveLength(1);
    expect(result.facts[0]?.factType).toBe("iron.tenant");
    expect(fetcher).toHaveBeenCalledWith(
      "https://iron.example.test/api/v1/control-plane/fmcc/snapshot?limit=50",
      expect.objectContaining({
        headers: expect.any(Headers),
      }),
    );
    const calls = fetcher.mock.calls as unknown as Array<[RequestInfo | URL, RequestInit | undefined]>;
    const request = calls[0]?.[1];
    const headers = request?.headers as Headers;
    expect(request?.redirect).toBe("error");
    expect(request?.cache).toBe("no-store");
    expect(headers.get("authorization")).toBe("Bearer " + "x".repeat(40));
    expect(headers.get("x-correlation-id")).toBe("corr-iron-1");
  });

  it("fails closed for a different control tenant or origin", async () => {
    const connector = new IronCommercialConnector(
      () => "x".repeat(40),
      vi.fn() as unknown as typeof fetch,
      () => ["https://other.example.test"],
      () => "fm-tenant",
    );
    await expect(connector.health({ ...context, tenantId: "other" }, source)).resolves.toBe("unavailable");
    await expect(connector.snapshot(context, source)).rejects.toThrow("integration.iron_origin_not_allowed");
  });

  it("sends license commands with idempotency and no gateway authority", async () => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify({
      idempotent: false,
      result: { entitlementStatus: "ACTIVE" },
    }), { status: 200, headers: { "content-type": "application/json" } }));

    const connector = new IronCommercialConnector(
      () => "x".repeat(40),
      fetcher as typeof fetch,
      () => ["https://iron.example.test"],
      () => "fm-tenant",
    );

    await connector.subscriptionCommand(context, source, {
      action: "subscription.status.sync",
      gymId: "gym-1",
      expectedSubscriptionId: "sub-1",
      commercialStatus: "active",
      entitlementStatus: "ACTIVE",
      reason: "payment-confirmed",
    }, "invoice-1:payment-1");

    const calls = fetcher.mock.calls as unknown as Array<[RequestInfo | URL, RequestInit | undefined]>;
    const request = calls[0]?.[1];
    const headers = request?.headers as Headers;
    expect(headers.get("idempotency-key")).toBe("invoice-1:payment-1");
    expect(request?.redirect).toBe("error");
    expect(request?.cache).toBe("no-store");
    expect(String(request?.body)).not.toContain("gatewayAccountId");
  });

  it("never forwards IRON service credentials to a Kordena or foreign-tenant source", async () => {
    const fetcher = vi.fn(async () => new Response("{}", { status: 200 }));
    const connector = new IronCommercialConnector(
      () => "iron-only-secret-of-fm-technology-123456",
      fetcher as typeof fetch,
      () => ["https://iron.example.test"],
      () => "fm-tenant",
    );
    for (const malformed of [
      { ...source, tenantId: "another-tenant" },
      { ...source, sourceType: "kordena-commercial-v1" },
      { ...source, secretRef: "env:FMCC_KORDENA_CONTROL_PLANE_TOKEN" },
      { ...source, authoritativeDomain: "student-finance" },
      { ...source, productId: undefined },
    ]) {
      await expect(connector.snapshot(context, malformed)).rejects.toThrow(
        "integration.iron_source_scope_denied",
      );
    }
    expect(fetcher).not.toHaveBeenCalled();
  });

});

describe("D-03 IRON snapshot pagination", () => {
  const anchor = "2026-12-13T00:00:00.000Z";
  function page(offset: number, count: number, next: string | null) {
    const customers = Array.from({ length: count }, (_, i) => ({
      tenant_id: "gym-" + (offset + i), active: true,
    }));
    return {
      schema_version: "iron.fmcc.commercial.v1",
      product_code: "IRON_FIT_CORE",
      as_of: anchor,
      customers,
      trials: [],
      subscriptions: [],
      entitlements: [],
      onboarding: [],
      billing_transactions: [],
      summary: {
        customers: count, active_customers: count, active_trials: 0,
        active_subscriptions: 0, suspended_subscriptions: 0, canceled_subscriptions: 0,
      },
      facts: customers.map(row => ({
        external_id: "tenant:" + row.tenant_id,
        fact_type: "iron.tenant", payload: row, source_timestamp: anchor,
      })),
      coverage: { billing_transactions: "FM_COMMAND_AUTHORITY" },
      page: { limit: 50, next_cursor: next, consistency: "PER_PAGE_REPEATABLE_READ", summary_scope: "PAGE" },
    };
  }
  function connectorFor(pages: unknown[]) {
    const fetcher = vi.fn(async () => {
      if (!pages.length) return new Response("{}", { status: 503 });
      return new Response(JSON.stringify(pages.shift()), { status: 200 });
    });
    const connector = new IronCommercialConnector(
      () => "x".repeat(40), fetcher as typeof fetch,
      () => ["https://iron.example.test"], () => "fm-tenant",
    );
    return { connector, fetcher };
  }

  it("returns a complete aggregate only after the terminal page", async () => {
    const { connector, fetcher } = connectorFor([page(0, 50, "next_1"), page(50, 3, null)]);
    const snapshot = await connector.snapshot(context, source);
    expect(snapshot.customers).toHaveLength(53);
    expect(snapshot.facts).toHaveLength(53);
    expect(snapshot.summary.customers).toBe(53);
    expect(snapshot.summary.active_customers).toBe(53);
    expect(snapshot.as_of).toBe(anchor);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher).toHaveBeenLastCalledWith(
      "https://iron.example.test/api/v1/control-plane/fmcc/snapshot?limit=50&cursor=next_1",
      expect.objectContaining({ headers: expect.any(Headers) }),
    );
  });

  it("rejects every malformed traversal with its specific contract error", async () => {
    const cases = [
      { pages: [page(0, 50, "next"), page(50, 50, "next")], code: "integration.iron_snapshot_cursor_cycle" },
      { pages: [page(0, 50, "next"), page(49, 1, null)], code: "integration.iron_snapshot_duplicate_tenant" },
      { pages: [page(0, 50, "next"), { ...page(50, 1, null), as_of: "2026-12-14T00:00:00.000Z" }], code: "integration.iron_snapshot_pagination_changed" },
      { pages: [page(0, 50, "next"), { ...page(50, 1, null), page: undefined }], code: "integration.iron_snapshot_pagination_lost" },
      { pages: [{ ...page(0, 1, null), trials: [{ tenant_id: "other" }] }], code: "integration.iron_snapshot_tenant_mismatch" },
      { pages: [{ ...page(0, 1, null), summary: { ...page(0, 1, null).summary, customers: 2 } }], code: "integration.iron_snapshot_summary_mismatch" },
    ];
    for (const { pages, code } of cases) {
      const count = pages.length;
      const { connector, fetcher } = connectorFor(pages);
      await expect(connector.pull(context, source)).rejects.toMatchObject({ message: code });
      expect(fetcher).toHaveBeenCalledTimes(count);
    }
  });

  it("keeps an unavailable subsequent page retryable and never returns a partial pull", async () => {
    const { connector, fetcher } = connectorFor([page(0, 50, "next")]);
    // The missing fixture page produces HTTP 503, not an invalid 200
    // envelope. Keep the existing transport-level retry classification.
    await expect(connector.pull(context, source)).rejects.toMatchObject({
      name: "RetryableConnectorError",
      message: "integration.iron_upstream_retryable",
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
});

describe("B04 temporal observation contract", () => {
  const anchor = "2026-12-13T00:00:00.000Z";
  const first = "2026-12-13T00:00:01.000Z";
  const second = "2026-12-13T00:00:02.000Z";
  function page(offset: number, count: number, next: string | null, readAt?: unknown) {
    const customers = Array.from({length: count}, (_, i) => ({tenant_id: "gym-" + (offset + i), active: true}));
    return {
      schema_version: "iron.fmcc.commercial.v1", product_code: "IRON_FIT_CORE", as_of: anchor,
      customers, trials: [], subscriptions: [], entitlements: [], onboarding: [], billing_transactions: [],
      summary: {customers: count, active_customers: count, active_trials: 0, active_subscriptions: 0,
        suspended_subscriptions: 0, canceled_subscriptions: 0},
      facts: customers.map(row => ({external_id: "tenant:" + row.tenant_id, fact_type: "iron.tenant",
        payload: row, source_timestamp: anchor})),
      coverage: {billing_transactions: "FM_COMMAND_AUTHORITY"},
      page: {limit: 50, next_cursor: next, consistency: "PER_PAGE_REPEATABLE_READ", summary_scope: "PAGE",
        ...(readAt === undefined ? {} : {read_at: readAt})},
    };
  }
  function connectorFor(pages: unknown[]) {
    const fetcher = vi.fn(async () => new Response(JSON.stringify(pages.shift()), {status: 200}));
    return new IronCommercialConnector(() => "x".repeat(40), fetcher as typeof fetch,
      () => ["https://iron.example.test"], () => "fm-tenant");
  }
  it("preserves cohort cursor and reports earliest/latest page observation without implying atomicity", async () => {
    const result = await connectorFor([page(0, 50, "next", first), page(50, 1, null, second)]).snapshot(context, source);
    expect(result.as_of).toBe(anchor);
    expect(result.read_window).toEqual({earliest_read_at: first, latest_read_at: second, consistency: "PER_PAGE_REPEATABLE_READ"});
    const legacy = await connectorFor([page(0, 1, null)]).snapshot(context, source);
    expect(legacy.read_window).toBeUndefined();
  });
  it("rejects backward, malformed and missing observations instead of publishing a partial snapshot", async () => {
    for (const bad of [null, 1, "invalid", "2026-12-12T23:59:59.000Z"]) {
      await expect(connectorFor([page(0, 1, null, bad)]).snapshot(context, source))
        .rejects.toThrow("integration.iron_snapshot_read_at_invalid");
    }
    await expect(connectorFor([page(0, 50, "next", second), page(50, 1, null, first)]).snapshot(context, source))
      .rejects.toThrow("integration.iron_snapshot_read_at_invalid");
    for (const pages of [[page(0, 50, "next", first), page(50, 1, null)],
      [page(0, 50, "next"), page(50, 1, null, second)]]) {
      await expect(connectorFor(pages).snapshot(context, source))
        .rejects.toThrow("integration.iron_snapshot_read_window_changed");
    }
  });
});
