import { createHash } from "node:crypto";
import {
  ATENDEVENDEIA_CAPABILITIES, ATENDEVENDEIA_FEATURE_CODES, ATENDEVENDEIA_PLAN_CODES,
  ATENDEVENDEIA_USAGE_COUNTERS, type AtendeVendeiaCommercialSnapshot, type AtendeVendeiaEntitlementSnapshot,
  type AtendeVendeiaFeatureCode, type AtendeVendeiaReadDomain, type AtendeVendeiaSubscriptionSnapshot,
  type AtendeVendeiaUsageCounters, type AtendeVendeiaUsageSnapshot, type AtendeVendeiaQuotaSnapshot,
} from "@/domain/integration/atendevendeia-read-contract";
import {
  atendeReadCount, atendeReadExactKeys as exact, atendeReadFailure as fail,
  atendeReadId, atendeReadIso, atendeReadObject as object,
} from "@/infrastructure/integration/atendevendeia-read-transport";

function choice<T extends string>(value: unknown, choices: readonly T[]): T {
  if (typeof value !== "string" || !choices.includes(value as T)) return fail("schema_invalid");
  return value as T;
}
function array(value: unknown, max: number): unknown[] {
  if (!Array.isArray(value) || value.length > max) return fail("schema_invalid");
  return value;
}
function count(value: unknown): number {
  return atendeReadCount(value) ? value : fail("schema_invalid");
}
function id(value: unknown): string { return atendeReadId(value) ? value : fail("schema_invalid"); }
function iso(value: unknown): string { return atendeReadIso(value) ? value : fail("schema_invalid"); }
function fixed(value: unknown, expected: Record<string, string>): void {
  const row = object(value);
  exact(row, Object.keys(expected));
  if (Object.entries(expected).some(([key, expectedValue]) => row[key] !== expectedValue)) fail("schema_invalid");
}
function unique(values: readonly string[]): void {
  if (new Set(values).size !== values.length) fail("schema_invalid");
}
function features(value: unknown): AtendeVendeiaFeatureCode[] {
  const result = array(value, ATENDEVENDEIA_FEATURE_CODES.length).map(item => choice(item, ATENDEVENDEIA_FEATURE_CODES));
  unique(result);
  return result;
}
function limits(value: unknown, active = true): Readonly<Record<string, number>> {
  const row = object(value);
  const keys = active ? ["aiActionsPerMonth", "followUpsPerMonth", "recoveryActionsPerMonth"] : [];
  exact(row, keys);
  return Object.fromEntries(keys.map(key => [key, count(row[key])]));
}
function subscription(value: unknown): AtendeVendeiaSubscriptionSnapshot {
  const row = object(value);
  exact(row, ["external_id", "customer_external_id", "plan_code", "status", "period_start", "period_end", "updated_at"]);
  const result: AtendeVendeiaSubscriptionSnapshot = {
    external_id: id(row.external_id), customer_external_id: id(row.customer_external_id),
    plan_code: choice(row.plan_code, ATENDEVENDEIA_PLAN_CODES),
    status: choice(row.status, ["ACTIVE", "PAST_DUE", "CANCELLED", "EXPIRED"]),
    period_start: iso(row.period_start), period_end: iso(row.period_end), updated_at: iso(row.updated_at),
  };
  if (result.period_start >= result.period_end) fail("schema_invalid");
  return result;
}

export function parseAtendeVendeiaHealth(value: unknown, domain: AtendeVendeiaReadDomain): void {
  const row = object(value);
  exact(row, ["status", "product_code", "read_only", "capabilities"]);
  const capabilities = array(row.capabilities, 2).map(v => choice(v, ["health", domain]));
  unique(capabilities);
  if (row.status !== "ok" || row.product_code !== "ATENDEVENDEIA" || row.read_only !== true ||
      capabilities.length !== 2 || !capabilities.includes("health") || !capabilities.includes(domain)) fail("schema_invalid");
}

/** A verified local subscription snapshot is observational, never a license instruction. */
export function parseAtendeVendeiaCommercial(value: unknown, asOf: string): AtendeVendeiaCommercialSnapshot {
  const row = object(value);
  exact(row, ["schema_version", "product_code", "as_of", "customers", "product_accounts", "trials",
    "subscriptions", "billing_transactions", "entitlements", "catalog", "summary", "coverage", "facts"]);
  if (row.schema_version !== "atendevendeia.fmcc.commercial.v1" || row.product_code !== "ATENDEVENDEIA" ||
      iso(row.as_of) !== asOf) fail("schema_invalid");
  for (const name of ["product_accounts", "trials", "billing_transactions"]) array(row[name], 0);
  const customers = array(row.customers, 100).map(value => {
    const item = object(value); exact(item, ["external_id", "kind"]);
    if (item.kind !== "LOCAL_TENANT") fail("schema_invalid");
    return { external_id: id(item.external_id), kind: "LOCAL_TENANT" as const };
  });
  if (customers.length < 1) fail("schema_invalid");
  unique(customers.map(c => c.external_id));
  const customerIds = new Set(customers.map(c => c.external_id));
  const subscriptions = array(row.subscriptions, 100).map(subscription);
  unique(subscriptions.map(s => s.customer_external_id));
  if (subscriptions.some(s => !customerIds.has(s.customer_external_id) || s.updated_at > asOf)) fail("schema_invalid");
  const catalog = array(row.catalog, 4).map(value => {
    const item = object(value); exact(item, ["code", "features", "limits"]);
    return { code: choice(item.code, ATENDEVENDEIA_PLAN_CODES), features: features(item.features), limits: limits(item.limits) };
  });
  unique(catalog.map(p => p.code));
  if (catalog.length !== 4) fail("schema_invalid");
  const byCustomer = new Map(subscriptions.map(s => [s.customer_external_id, s]));
  const entitlements = array(row.entitlements, 100).map(value => {
    const item = object(value);
    exact(item, ["customer_external_id", "subscription_external_id", "plan_code", "active", "features", "limits", "valid_until", "reason", "authority"]);
    const customerId = id(item.customer_external_id), s = byCustomer.get(customerId);
    if (!customerIds.has(customerId) || typeof item.active !== "boolean" || item.authority !== "LOCAL_SUBSCRIPTION_SNAPSHOT") fail("schema_invalid");
    const active = Boolean(s && s.status === "ACTIVE" && s.period_start <= asOf && asOf < s.period_end);
    const reason = !s ? "MISSING_SUBSCRIPTION" : active ? "ACTIVE" : s.status !== "ACTIVE" ? "INACTIVE_STATUS" : "OUTSIDE_PERIOD";
    if (item.active !== active || item.reason !== reason || item.subscription_external_id !== (s?.external_id ?? null) ||
        item.plan_code !== (s?.plan_code ?? null) || item.valid_until !== (s?.period_end ?? null)) fail("schema_invalid");
    const grantedFeatures = features(item.features), planFeatures = active ? catalog.find(p => p.code === s?.plan_code)?.features : [];
    if (!planFeatures || grantedFeatures.length !== planFeatures.length || grantedFeatures.some(f => !planFeatures.includes(f))) fail("schema_invalid");
    return {
      customer_external_id: customerId, subscription_external_id: s?.external_id ?? null,
      plan_code: s?.plan_code ?? null, active, features: grantedFeatures, limits: limits(item.limits, active),
      valid_until: s?.period_end ?? null, reason, authority: "LOCAL_SUBSCRIPTION_SNAPSHOT",
    } satisfies AtendeVendeiaEntitlementSnapshot;
  });
  unique(entitlements.map(e => e.customer_external_id));
  if (entitlements.length !== customers.length) fail("schema_invalid");
  const summary = object(row.summary);
  exact(summary, ["local_tenant_count", "subscription_count", "active_subscription_count", "inactive_subscription_count", "missing_subscription_count"]);
  const activeCount = entitlements.filter(e => e.active).length;
  const expectedSummary = {
    local_tenant_count: customers.length, subscription_count: subscriptions.length,
    active_subscription_count: activeCount, inactive_subscription_count: subscriptions.length - activeCount,
    missing_subscription_count: customers.length - subscriptions.length,
  };
  if (Object.entries(expectedSummary).some(([key, expected]) => count(summary[key]) !== expected)) fail("summary_invalid");
  const coverage = {
    customers: "CONFIGURED_LOCAL_TENANTS_ONLY", product_accounts: "NOT_INTEGRATED", trials: "NOT_RECORDED",
    subscriptions: "LOCAL_SUBSCRIPTION_SNAPSHOT", billing_transactions: "FM_COMMAND_AUTHORITY", entitlements: "LOCAL_VALIDITY_ONLY",
    catalog: "LOCAL_PLAN_CATALOG", prices: "NOT_EXPORTED", quotas: "NOT_INTEGRATED",
  } as const;
  fixed(row.coverage, coverage);
  const facts = array(row.facts, 100).map(value => {
    const fact = object(value); exact(fact, ["external_id", "fact_type", "payload", "source_timestamp"]);
    const payload = subscription(fact.payload), known = byCustomer.get(payload.customer_external_id);
    const canonical = JSON.stringify(payload), digest = createHash("sha256").update(canonical).digest("hex");
    if (JSON.stringify(known) !== canonical || fact.external_id !== "atendevendeia-subscription:" + digest ||
        fact.fact_type !== "atendevendeia.subscription.snapshot" || fact.source_timestamp !== payload.updated_at) fail("fact_invalid");
    return { external_id: fact.external_id as string, fact_type: "atendevendeia.subscription.snapshot" as const,
      payload, source_timestamp: payload.updated_at };
  });
  unique(facts.map(f => f.external_id));
  if (facts.length !== subscriptions.length) fail("fact_invalid");
  return {
    schema_version: "atendevendeia.fmcc.commercial.v1", product_code: "ATENDEVENDEIA", as_of: asOf,
    customers, product_accounts: [], trials: [], subscriptions, billing_transactions: [], entitlements,
    catalog, summary: expectedSummary, coverage, facts,
  };
}

function counters(value: unknown, extraKeys: readonly string[] = []): AtendeVendeiaUsageCounters {
  const row = object(value); exact(row, [...extraKeys, ...ATENDEVENDEIA_USAGE_COUNTERS]);
  const result = Object.fromEntries(ATENDEVENDEIA_USAGE_COUNTERS.map(key => [key, count(row[key])])) as AtendeVendeiaUsageCounters;
  if (result.event_count > 5000 || result.input_tokens_missing_events > result.event_count ||
      result.output_tokens_missing_events > result.event_count ||
      result.estimated_cost_events + result.unknown_cost_events + result.no_paid_model_events !== result.event_count ||
      (result.estimated_cost_events === 0 && result.estimated_cost_micro_usd !== 0)) fail("usage_counters_invalid");
  return result;
}

/** Known values and missing counts remain distinct; costs are catalog estimates only. */
export function parseAtendeVendeiaUsage(value: unknown, asOf: string, days: number): AtendeVendeiaUsageSnapshot {
  const row = object(value);
  exact(row, ["schema_version", "product_code", "as_of", "window_start", "window_days", "metering", "quota_enforcement",
    "cost_currency", "cost_unit", "groups", "totals", "coverage"]);
  if (row.schema_version !== "atendevendeia.fmcc.operational-usage.v1" || row.product_code !== "ATENDEVENDEIA" ||
      iso(row.as_of) !== asOf || !Number.isSafeInteger(days) || days < 1 || days > 31 || row.window_days !== days ||
      iso(row.window_start) !== new Date(Date.parse(asOf) - days * 86400000).toISOString() ||
      row.metering !== "RECORDED_EVENTS_ONLY" || row.quota_enforcement !== "NOT_INTEGRATED" ||
      row.cost_currency !== "USD" || row.cost_unit !== "MICRO_USD") fail("schema_invalid");
  const groups = array(row.groups, 500).map(value => {
    const item = object(value), measured = counters(item, ["capability", "provider", "model", "outcome"]);
    const provider = choice(item.provider, ["gemini", "openai", "fm-cognitive"]);
    if (typeof item.model !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(item.model) ||
        measured.event_count === 0 || (measured.no_paid_model_events > 0 && (provider !== "fm-cognitive" || item.model !== "commercial-baseline-v1"))) fail("schema_invalid");
    return { capability: choice(item.capability, ATENDEVENDEIA_CAPABILITIES), provider, model: item.model,
      outcome: choice(item.outcome, ["SUCCESS", "FAILED", "TIMEOUT", "SKIPPED"]), ...measured };
  });
  unique(groups.map(g => JSON.stringify([g.capability, g.provider, g.model, g.outcome])));
  const totals = counters(row.totals);
  for (const key of ATENDEVENDEIA_USAGE_COUNTERS) {
    const sum = groups.reduce((n, g) => n + g[key], 0);
    if (!Number.isSafeInteger(sum) || sum !== totals[key]) fail("summary_invalid");
  }
  const coverage = {
    tenant_scope: "CONFIGURED_LOCAL_TENANTS_ONLY", events: "PERSISTED_EVENTS_ONLY",
    tokens: "KNOWN_VALUES_AND_MISSING_COUNTS", cost: "ESTIMATES_AND_EXPLICIT_UNAVAILABILITY", billing: "NOT_A_BILLING_MEASUREMENT",
  } as const;
  fixed(row.coverage, coverage);
  return {
    schema_version: "atendevendeia.fmcc.operational-usage.v1", product_code: "ATENDEVENDEIA", as_of: asOf,
    window_start: row.window_start as string, window_days: days, metering: "RECORDED_EVENTS_ONLY",
    quota_enforcement: "NOT_INTEGRATED", cost_currency: "USD", cost_unit: "MICRO_USD", groups, totals, coverage,
  };
}

/** C05 is a distinct snapshot. Reject unverifiable arithmetic, duplicate
 * tenants/metrics, and unexpected fields; the C08 transport authenticates scope. */
export function parseAtendeVendeiaQuota(value:unknown,asOf:string):AtendeVendeiaQuotaSnapshot {
 const row=object(value);exact(row,["schema_version","product_code","as_of","period_key","authority","tenants"]);
 if(row.schema_version!=="atendevendeia.fmcc.quota.v1"||row.product_code!=="ATENDEVENDEIA"||row.as_of!==asOf||!atendeReadIso(asOf)||row.period_key!==asOf.slice(0,7)||row.authority!=="LOCAL_TRANSACTIONAL_COUNTERS")return fail("schema_invalid");
 const tenants=array(row.tenants,100).map(raw=>{
  const tenant=object(raw);exact(tenant,["tenantId","active","metrics"]);
  if(typeof tenant.active!=="boolean")return fail("schema_invalid");
  const active=tenant.active;
  const metrics=array(tenant.metrics,3).map(rawMetric=>{
   const m=object(rawMetric);exact(m,["metric","used","limit","remaining","thresholds","blocked"]);
   const metric=choice(m.metric,["aiActions","followUps","recoveryActions"] as const),used=count(m.used);
   const limit=active?count(m.limit):null;
   if(!active&&m.limit!==null)return fail("schema_invalid");
   const remaining=limit===null?null:Math.max(0,limit-used),blocked=limit===null||used>=limit;
   const thresholds=limit===null?[]:[70,90,100].filter(n=>limit===0?n===100:BigInt(used)*100n>=BigInt(limit)*BigInt(n));
   if(m.remaining!==remaining||m.blocked!==blocked||!Array.isArray(m.thresholds)||JSON.stringify(m.thresholds)!==JSON.stringify(thresholds))return fail("schema_invalid");
   return {metric,used,limit,remaining,thresholds,blocked};
  });
  if(metrics.length!==3)return fail("schema_invalid");unique(metrics.map(m=>m.metric));
  return {tenantId:id(tenant.tenantId),active,metrics};
 });
 if(!tenants.length)return fail("schema_invalid");unique(tenants.map(t=>t.tenantId));
 return {schema_version:"atendevendeia.fmcc.quota.v1",product_code:"ATENDEVENDEIA",as_of:asOf,period_key:asOf.slice(0,7),authority:"LOCAL_TRANSACTIONAL_COUNTERS",tenants};
}
