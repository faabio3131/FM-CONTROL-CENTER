/** Native AtendeVendeIA C08 read contract. It is independent of SaaS GET/Bearer usage/v1. */
export const ATENDEVENDEIA_COMMERCIAL_SOURCE_TYPE = "atendevendeia-commercial-v1";
export const ATENDEVENDEIA_USAGE_SOURCE_TYPE = "atendevendeia-operational-usage-v1";
export const ATENDEVENDEIA_COMMERCIAL_SECRET_REF = "file:fmcc-atendevendeia-commercial-read-binding";
export const ATENDEVENDEIA_USAGE_SECRET_REF = "file:fmcc-atendevendeia-usage-read-binding";
export const ATENDEVENDEIA_READ_PATH = "/internal/v1/command/read";
export const ATENDEVENDEIA_READ_SCHEMA = "atendevendeia.command.read.v1";
export const ATENDEVENDEIA_RESPONSE_SCHEMA = "atendevendeia.command.read-response.v1";
export const ATENDEVENDEIA_BINDINGS_SCHEMA = "fmcc.atendevendeia-read-bindings.v1";
export const ATENDEVENDEIA_REQUEST_SIGNATURE_DOMAIN = "ATENDEVENDEIA-COMMAND-READ-V1";
export const ATENDEVENDEIA_RESPONSE_SIGNATURE_DOMAIN = "ATENDEVENDEIA-COMMAND-READ-RESPONSE-V1";
export type AtendeVendeiaReadKind = "health" | "commercial" | "usage" | "quota";
export type AtendeVendeiaReadDomain = "commercial" | "usage";
export const ATENDEVENDEIA_PLAN_CODES = ["BASIC", "STANDARD", "PRO", "PREMIUM"] as const;
export type AtendeVendeiaPlanCode = typeof ATENDEVENDEIA_PLAN_CODES[number];
export const ATENDEVENDEIA_FEATURE_CODES = [
  "MULTISECTOR_OPERATIONS", "AI_CHAT", "CRM_AUTO", "FOLLOW_UP", "SALES_RECOVERY", "QUOTE",
  "UPSELL", "CROSS_SELL", "CART_RECOVERY", "PAYMENTS", "AUTONOMOUS_SALES", "ADVANCED_ANALYTICS",
] as const;
export type AtendeVendeiaFeatureCode = typeof ATENDEVENDEIA_FEATURE_CODES[number];
export const ATENDEVENDEIA_CAPABILITIES = [
  "FAST_CHAT", "LEAD_CLASSIFICATION", "DATA_EXTRACTION", "GENERAL_REASONING",
  "ADVANCED_REASONING", "VISION", "AUDIO", "TOOL_USE",
] as const;
export type AtendeVendeiaCapability = typeof ATENDEVENDEIA_CAPABILITIES[number];
export const ATENDEVENDEIA_USAGE_COUNTERS = [
  "event_count", "input_tokens_known", "input_tokens_missing_events",
  "output_tokens_known", "output_tokens_missing_events", "estimated_cost_micro_usd",
  "estimated_cost_events", "unknown_cost_events", "no_paid_model_events",
] as const;
export type AtendeVendeiaUsageCounters = Record<typeof ATENDEVENDEIA_USAGE_COUNTERS[number], number>;
export interface AtendeVendeiaUsageGroup extends AtendeVendeiaUsageCounters {
  readonly capability: AtendeVendeiaCapability;
  readonly provider: string;
  readonly model: string;
  readonly outcome: "SUCCESS" | "FAILED" | "TIMEOUT" | "SKIPPED";
}
export interface AtendeVendeiaUsageSnapshot {
  readonly schema_version: "atendevendeia.fmcc.operational-usage.v1";
  readonly product_code: "ATENDEVENDEIA";
  readonly as_of: string;
  readonly window_start: string;
  readonly window_days: number;
  readonly metering: "RECORDED_EVENTS_ONLY";
  readonly quota_enforcement: "NOT_INTEGRATED";
  readonly cost_currency: "USD";
  readonly cost_unit: "MICRO_USD";
  readonly groups: readonly AtendeVendeiaUsageGroup[];
  readonly totals: AtendeVendeiaUsageCounters;
  readonly coverage: {
    readonly tenant_scope: "CONFIGURED_LOCAL_TENANTS_ONLY";
    readonly events: "PERSISTED_EVENTS_ONLY";
    readonly tokens: "KNOWN_VALUES_AND_MISSING_COUNTS";
    readonly cost: "ESTIMATES_AND_EXPLICIT_UNAVAILABILITY";
    readonly billing: "NOT_A_BILLING_MEASUREMENT";
  };
}
export interface AtendeVendeiaSubscriptionSnapshot {
  readonly external_id: string;
  readonly customer_external_id: string;
  readonly plan_code: AtendeVendeiaPlanCode;
  readonly status: "ACTIVE" | "PAST_DUE" | "CANCELLED" | "EXPIRED";
  readonly period_start: string;
  readonly period_end: string;
  readonly updated_at: string;
}
export interface AtendeVendeiaEntitlementSnapshot {
  readonly customer_external_id: string;
  readonly subscription_external_id: string | null;
  readonly plan_code: AtendeVendeiaPlanCode | null;
  readonly active: boolean;
  readonly features: readonly AtendeVendeiaFeatureCode[];
  readonly limits: Readonly<Record<string, number>>;
  readonly valid_until: string | null;
  readonly reason: "ACTIVE" | "MISSING_SUBSCRIPTION" | "INACTIVE_STATUS" | "OUTSIDE_PERIOD";
  readonly authority: "LOCAL_SUBSCRIPTION_SNAPSHOT";
}
export interface AtendeVendeiaCommercialSnapshot {
  readonly schema_version: "atendevendeia.fmcc.commercial.v1";
  readonly product_code: "ATENDEVENDEIA";
  readonly as_of: string;
  readonly customers: readonly {readonly external_id: string; readonly kind: "LOCAL_TENANT"}[];
  readonly product_accounts: readonly never[];
  readonly trials: readonly never[];
  readonly subscriptions: readonly AtendeVendeiaSubscriptionSnapshot[];
  readonly billing_transactions: readonly never[];
  readonly entitlements: readonly AtendeVendeiaEntitlementSnapshot[];
  readonly catalog: readonly {
    readonly code: AtendeVendeiaPlanCode;
    readonly features: readonly AtendeVendeiaFeatureCode[];
    readonly limits: Readonly<Record<string, number>>;
  }[];
  readonly summary: {
    readonly local_tenant_count: number;
    readonly subscription_count: number;
    readonly active_subscription_count: number;
    readonly inactive_subscription_count: number;
    readonly missing_subscription_count: number;
  };
  readonly coverage: {
    readonly customers: "CONFIGURED_LOCAL_TENANTS_ONLY";
    readonly product_accounts: "NOT_INTEGRATED";
    readonly trials: "NOT_RECORDED";
    readonly subscriptions: "LOCAL_SUBSCRIPTION_SNAPSHOT";
    readonly billing_transactions: "FM_COMMAND_AUTHORITY";
    readonly entitlements: "LOCAL_VALIDITY_ONLY";
    readonly catalog: "LOCAL_PLAN_CATALOG";
    readonly prices: "NOT_EXPORTED";
    readonly quotas: "NOT_INTEGRATED";
  };
  readonly facts: readonly {
    readonly external_id: string;
    readonly fact_type: "atendevendeia.subscription.snapshot";
    readonly payload: AtendeVendeiaSubscriptionSnapshot;
    readonly source_timestamp: string;
  }[];
}

export interface AtendeVendeiaQuotaMetric {
 readonly metric:"aiActions"|"followUps"|"recoveryActions";readonly used:number;readonly limit:number|null;readonly remaining:number|null;readonly thresholds:readonly number[];readonly blocked:boolean;
}
export interface AtendeVendeiaQuotaSnapshot {
 readonly schema_version:"atendevendeia.fmcc.quota.v1";readonly product_code:"ATENDEVENDEIA";readonly as_of:string;readonly period_key:string;readonly authority:"LOCAL_TRANSACTIONAL_COUNTERS";
 readonly tenants:readonly {readonly tenantId:string;readonly active:boolean;readonly metrics:readonly AtendeVendeiaQuotaMetric[]}[];
}
