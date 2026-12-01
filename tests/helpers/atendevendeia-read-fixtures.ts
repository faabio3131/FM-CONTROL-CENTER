import { createHash, createHmac } from "node:crypto";
import type { ConnectorContext, SourceDefinition } from "@/domain/integration/contracts";
import {
  ATENDEVENDEIA_COMMERCIAL_SOURCE_TYPE, ATENDEVENDEIA_COMMERCIAL_SECRET_REF,
  ATENDEVENDEIA_USAGE_SOURCE_TYPE, ATENDEVENDEIA_USAGE_SECRET_REF,
  type AtendeVendeiaCommercialSnapshot, type AtendeVendeiaReadDomain, type AtendeVendeiaUsageSnapshot,
} from "@/domain/integration/atendevendeia-read-contract";

export const asOf = "2026-11-30T12:00:00.000Z";
export const now = Date.parse(asOf);
export const ctx: ConnectorContext = { tenantId: "fm_alpha", correlationId: "corr_read_alpha", timeoutMs: 1500 };
export function nativeSource(domain: AtendeVendeiaReadDomain = "commercial"): SourceDefinition {
  const commercial = domain === "commercial", sourceType = commercial ? ATENDEVENDEIA_COMMERCIAL_SOURCE_TYPE : ATENDEVENDEIA_USAGE_SOURCE_TYPE;
  return {
    id: commercial ? "source_commercial" : "source_usage", tenantId: ctx.tenantId, productId: "product_alpha",
    name: "Synthetic AtendeVendeIA", sourceType, mappingVersion: sourceType, status: "configured", syncMode: "pull",
    authoritativeDomain: commercial ? "commercial" : "operational-usage",
    secretRef: commercial ? ATENDEVENDEIA_COMMERCIAL_SECRET_REF : ATENDEVENDEIA_USAGE_SECRET_REF,
    config: { baseUrl: "https://atende.example.test" },
  };
}
export function commercialSnapshot(): AtendeVendeiaCommercialSnapshot {
  const catalog: AtendeVendeiaCommercialSnapshot["catalog"] = [
    { code: "BASIC", features: ["MULTISECTOR_OPERATIONS", "AI_CHAT", "CRM_AUTO", "QUOTE"], limits: { aiActionsPerMonth: 500, followUpsPerMonth: 0, recoveryActionsPerMonth: 0 } },
    { code: "STANDARD", features: ["MULTISECTOR_OPERATIONS", "AI_CHAT", "CRM_AUTO", "FOLLOW_UP", "QUOTE", "PAYMENTS"], limits: { aiActionsPerMonth: 2000, followUpsPerMonth: 500, recoveryActionsPerMonth: 0 } },
    { code: "PRO", features: ["MULTISECTOR_OPERATIONS", "AI_CHAT", "CRM_AUTO", "FOLLOW_UP", "SALES_RECOVERY", "QUOTE", "UPSELL", "CROSS_SELL", "PAYMENTS"], limits: { aiActionsPerMonth: 10000, followUpsPerMonth: 3000, recoveryActionsPerMonth: 1000 } },
    { code: "PREMIUM", features: ["MULTISECTOR_OPERATIONS", "AI_CHAT", "CRM_AUTO", "FOLLOW_UP", "SALES_RECOVERY", "QUOTE", "UPSELL", "CROSS_SELL", "CART_RECOVERY", "PAYMENTS", "AUTONOMOUS_SALES", "ADVANCED_ANALYTICS"], limits: { aiActionsPerMonth: 50000, followUpsPerMonth: 15000, recoveryActionsPerMonth: 5000 } },
  ];
  const payload = { external_id: "sub_alpha", customer_external_id: "local_alpha", plan_code: "BASIC" as const, status: "ACTIVE" as const,
    period_start: "2026-11-01T00:00:00.000Z", period_end: "2026-12-01T00:00:00.000Z", updated_at: "2026-11-20T00:00:00.000Z" };
  return {
    schema_version: "atendevendeia.fmcc.commercial.v1", product_code: "ATENDEVENDEIA", as_of: asOf,
    customers: [{ external_id: "local_alpha", kind: "LOCAL_TENANT" }, { external_id: "local_beta", kind: "LOCAL_TENANT" }],
    product_accounts: [], trials: [], subscriptions: [payload], billing_transactions: [],
    entitlements: [
      { customer_external_id: "local_alpha", subscription_external_id: "sub_alpha", plan_code: "BASIC", active: true,
        features: catalog[0].features, limits: catalog[0].limits, valid_until: payload.period_end, reason: "ACTIVE", authority: "LOCAL_SUBSCRIPTION_SNAPSHOT" },
      { customer_external_id: "local_beta", subscription_external_id: null, plan_code: null, active: false,
        features: [], limits: {}, valid_until: null, reason: "MISSING_SUBSCRIPTION", authority: "LOCAL_SUBSCRIPTION_SNAPSHOT" },
    ], catalog,
    summary: { local_tenant_count: 2, subscription_count: 1, active_subscription_count: 1, inactive_subscription_count: 0, missing_subscription_count: 1 },
    coverage: { customers: "CONFIGURED_LOCAL_TENANTS_ONLY", product_accounts: "NOT_INTEGRATED", trials: "NOT_RECORDED",
      subscriptions: "LOCAL_SUBSCRIPTION_SNAPSHOT", billing_transactions: "FM_COMMAND_AUTHORITY", entitlements: "LOCAL_VALIDITY_ONLY",
      catalog: "LOCAL_PLAN_CATALOG", prices: "NOT_EXPORTED", quotas: "NOT_INTEGRATED" },
    facts: [{ external_id: "atendevendeia-subscription:" + createHash("sha256").update(JSON.stringify(payload)).digest("hex"),
      fact_type: "atendevendeia.subscription.snapshot", payload, source_timestamp: payload.updated_at }],
  };
}
export function usageSnapshot(days = 7): AtendeVendeiaUsageSnapshot {
  const totals = { event_count: 2, input_tokens_known: 20, input_tokens_missing_events: 1, output_tokens_known: 4,
    output_tokens_missing_events: 1, estimated_cost_micro_usd: 23, estimated_cost_events: 1, unknown_cost_events: 1, no_paid_model_events: 0 };
  return {
    schema_version: "atendevendeia.fmcc.operational-usage.v1", product_code: "ATENDEVENDEIA", as_of: asOf,
    window_start: new Date(now - days * 86400000).toISOString(), window_days: days, metering: "RECORDED_EVENTS_ONLY",
    quota_enforcement: "NOT_INTEGRATED", cost_currency: "USD", cost_unit: "MICRO_USD",
    groups: [{ capability: "FAST_CHAT", provider: "gemini", model: "gemini-test", outcome: "SUCCESS", ...totals }], totals,
    coverage: { tenant_scope: "CONFIGURED_LOCAL_TENANTS_ONLY", events: "PERSISTED_EVENTS_ONLY", tokens: "KNOWN_VALUES_AND_MISSING_COUNTS",
      cost: "ESTIMATES_AND_EXPLICIT_UNAVAILABILITY", billing: "NOT_A_BILLING_MEASUREMENT" },
  };
}
/** Independent wire signer: no production signing helper is reused. */
export function signedResponse(init: RequestInit, secret: string, data: unknown, changes: Record<string, unknown> = {}): Response {
  const headers = new Headers(init.headers), kind = JSON.parse(String(init.body)).kind;
  const nonce = headers.get("x-fm-command-nonce")!;
  const body = { schema_version: "atendevendeia.command.read-response.v1", kind,
    scope: { command_tenant_id: headers.get("x-fm-command-tenant"), command_product_id: headers.get("x-fm-command-product"), command_source_id: headers.get("x-fm-command-source") },
    as_of: asOf, request_nonce: nonce, data, ...changes };
  const raw = JSON.stringify(body);
  const signature = createHmac("sha256", Buffer.from(secret, "utf8")).update([
    "ATENDEVENDEIA-COMMAND-READ-RESPONSE-V1", nonce, "200", createHash("sha256").update(raw).digest("hex"),
  ].join("\n"), "utf8").digest("hex");
  return new Response(raw, { status: 200, headers: { "content-type": "application/json; charset=utf-8", "x-fm-command-response-signature": signature } });
}
