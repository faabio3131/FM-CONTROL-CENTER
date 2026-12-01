import {
  UNIVERSAL_SAAS_SOURCE_TYPE, isValidSaasSlug, universalSaasSecretRef,
} from "@/domain/integration/universal-saas-contract";
import { NFCORE_COGNITIVE_SECRET_REF, NFCORE_COGNITIVE_SOURCE_TYPE } from "@/infrastructure/integration/nfcore-cognitive-connector";
import { NFCORE_COMMERCIAL_SECRET_REF, NFCORE_COMMERCIAL_SOURCE_TYPE } from "@/infrastructure/integration/nfcore-commercial-connector";
import type { ConnectorSyncMode, SourceDefinition } from "@/domain/integration/contracts";
import { IRON_USAGE_SECRET_REF, IRON_USAGE_SOURCE_TYPE } from "@/infrastructure/integration/iron-usage-connector";
import { NFCORE_OPERATIONAL_USAGE_SECRET_REF, NFCORE_OPERATIONAL_USAGE_SOURCE_TYPE } from "@/infrastructure/integration/nfcore-operational-usage-connector";
import { KORDENA_COMMERCIAL_SECRET_REF, KORDENA_COMMERCIAL_SOURCE_TYPE } from "@/infrastructure/integration/kordena-commercial-connector";
import { IRON_COMMERCIAL_SECRET_REF, IRON_COMMERCIAL_SOURCE_TYPE } from "@/infrastructure/integration/iron-commercial-connector";
import {
  ATENDEVENDEIA_COMMERCIAL_SOURCE_TYPE, ATENDEVENDEIA_COMMERCIAL_SECRET_REF,
  ATENDEVENDEIA_USAGE_SOURCE_TYPE, ATENDEVENDEIA_USAGE_SECRET_REF,
  ATENDEVENDEIA_READ_PATH, ATENDEVENDEIA_READ_SCHEMA,
} from "@/domain/integration/atendevendeia-read-contract";
import { validateAtendeVendeiaSource } from "@/infrastructure/integration/atendevendeia-read-transport";

/**
 * Adapters actually implemented in this FMCC build, not evidence of live
 * connectivity or approval. Every new profile must have a real runtime adapter.
 */
export interface SaasAdapterProfile {
  readonly productSlug: string;
  readonly title: string;
  readonly name: string;
  readonly sourceType: string;
  readonly mappingVersion: string;
  readonly authoritativeDomain: "commercial" | "cognitive" | "operational-usage" | "operational";
  readonly syncMode: ConnectorSyncMode;
  readonly secretRef: string; // reference only, never credential material
  readonly urlLabel: string;
  readonly placeholder: string;
  readonly readContract?: {
    readonly method: "GET" | "POST";
    readonly path: string;
    readonly schema: string;
    readonly authentication: "bearer" | "hmac-sha256-request-and-response";
  };
}
export const SAAS_ADAPTER_PROFILES: readonly SaasAdapterProfile[] = Object.freeze([
  Object.freeze({
    productSlug: "kordena",
    title: "Conectar Kordena",
    name: "Kordena Commercial",
    sourceType: KORDENA_COMMERCIAL_SOURCE_TYPE,
    mappingVersion: KORDENA_COMMERCIAL_SOURCE_TYPE,
    authoritativeDomain: "commercial",
    syncMode: "pull",
    secretRef: KORDENA_COMMERCIAL_SECRET_REF,
    urlLabel: "URL HTTPS do Kordena",
    placeholder: "https://seu-kordena.exemplo.com",
  }),
  Object.freeze({
    productSlug: "nfcore",
    title: "Conectar NFCore — Cobertura Cognitiva",
    name: "NFCore Cognitive Operational Telemetry",
    sourceType: NFCORE_COGNITIVE_SOURCE_TYPE,
    mappingVersion: NFCORE_COGNITIVE_SOURCE_TYPE,
    authoritativeDomain: "cognitive",
    syncMode: "pull",
    secretRef: NFCORE_COGNITIVE_SECRET_REF,
    urlLabel: "URL HTTPS do NFCore",
    placeholder: "https://api.nfcore.com.br",
  }),
  // Independent of the cognitive profile above: NFCore has two separate
  // adapter profiles for the SAME product, one per authoritativeDomain,
  // per FM-CONTROL-CENTER AGENTS.md's explicit domain-separation rule.
  // Never merge these into a single profile or infer one from the other.
  Object.freeze({
    productSlug: "nfcore",
    title: "Conectar NFCore — Cobertura Comercial",
    name: "NFCore Commercial Snapshot",
    sourceType: NFCORE_COMMERCIAL_SOURCE_TYPE,
    mappingVersion: NFCORE_COMMERCIAL_SOURCE_TYPE,
    authoritativeDomain: "commercial",
    syncMode: "pull",
    secretRef: NFCORE_COMMERCIAL_SECRET_REF,
    urlLabel: "URL HTTPS do NFCore (comercial)",
    placeholder: "https://api.nfcore.com.br",
  }),
  Object.freeze({
    productSlug: "iron",
    title: "Conectar IRON FIT CORE",
    name: "IRON FIT CORE Commercial",
    sourceType: IRON_COMMERCIAL_SOURCE_TYPE,
    mappingVersion: IRON_COMMERCIAL_SOURCE_TYPE,
    authoritativeDomain: "commercial",
    syncMode: "pull",
    secretRef: IRON_COMMERCIAL_SECRET_REF,
    urlLabel: "URL HTTPS do backend IRON",
    placeholder: "https://seu-iron.exemplo.com",
  }),
  Object.freeze({
    productSlug: "iron",
    title: "Conectar consumo operacional IRON",
    name: "IRON FIT CORE AI Usage",
    sourceType: IRON_USAGE_SOURCE_TYPE,
    mappingVersion: IRON_USAGE_SOURCE_TYPE,
    authoritativeDomain: "operational-usage",
    syncMode: "pull",
    secretRef: IRON_USAGE_SECRET_REF,
    urlLabel: "URL HTTPS do backend IRON",
    placeholder: "https://api.ironfitcore.com.br",
  }),
  Object.freeze({
    productSlug: "nfcore",
    title: "Conectar consumo operacional NFCore",
    name: "NFCore Operational Quota Usage",
    sourceType: NFCORE_OPERATIONAL_USAGE_SOURCE_TYPE,
    mappingVersion: NFCORE_OPERATIONAL_USAGE_SOURCE_TYPE,
    authoritativeDomain: "operational-usage",
    syncMode: "pull",
    secretRef: NFCORE_OPERATIONAL_USAGE_SECRET_REF,
    urlLabel: "URL HTTPS do NFCore",
    placeholder: "https://api.nfcore.com.br",
  }),
  Object.freeze({
    productSlug: "atendevendeia", title: "Conectar AtendeVendeIA — Cobertura Comercial",
    name: "AtendeVendeIA Local Subscription Snapshot", sourceType: ATENDEVENDEIA_COMMERCIAL_SOURCE_TYPE,
    mappingVersion: ATENDEVENDEIA_COMMERCIAL_SOURCE_TYPE, authoritativeDomain: "commercial", syncMode: "pull",
    secretRef: ATENDEVENDEIA_COMMERCIAL_SECRET_REF, urlLabel: "Origem HTTPS do AtendeVendeIA",
    placeholder: "https://api.seu-atendevendeia.com.br",
    readContract: Object.freeze({ method: "POST", path: ATENDEVENDEIA_READ_PATH, schema: ATENDEVENDEIA_READ_SCHEMA, authentication: "hmac-sha256-request-and-response" }),
  }),
  Object.freeze({
    productSlug: "atendevendeia", title: "Conectar AtendeVendeIA — Consumo Operacional",
    name: "AtendeVendeIA Recorded AI Usage", sourceType: ATENDEVENDEIA_USAGE_SOURCE_TYPE,
    mappingVersion: ATENDEVENDEIA_USAGE_SOURCE_TYPE, authoritativeDomain: "operational-usage", syncMode: "pull",
    secretRef: ATENDEVENDEIA_USAGE_SECRET_REF, urlLabel: "Origem HTTPS do AtendeVendeIA",
    placeholder: "https://api.seu-atendevendeia.com.br",
    readContract: Object.freeze({ method: "POST", path: ATENDEVENDEIA_READ_PATH, schema: ATENDEVENDEIA_READ_SCHEMA, authentication: "hmac-sha256-request-and-response" }),
  }),
]);
/**
 * Universal consumption reader for ANY FM SaaS implementing usage/v1.
 * Existing bespoke adapters remain authoritative for commercial/billing data.
 * Each SaaS needs its OWN env key and registered product; profile does not
 * grant credentials, perform handshakes or certify integration.
 */
export function universalSaasProfileForProduct(slug: string): SaasAdapterProfile | null {
  if (!isValidSaasSlug(slug)) return null;
  return Object.freeze({
    productSlug: slug,
    title: `Conectar consumo SaaS · ${slug}`,
    name: `SaaS Usage v1 · ${slug}`,
    sourceType: UNIVERSAL_SAAS_SOURCE_TYPE,
    mappingVersion: UNIVERSAL_SAAS_SOURCE_TYPE,
    authoritativeDomain: "operational" as const,
    syncMode: "pull" as const,
    secretRef: universalSaasSecretRef(slug),
    urlLabel: `Origem HTTPS de ${slug}`,
    placeholder: "https://api.seu-saas.com.br",
    readContract: Object.freeze({ method: "GET", path: "/v1/fmcc/saas/usage", schema: "fmcc.saas.usage/v1", authentication: "bearer" }),
  });
}

export function availableSaasProfiles(
  products: readonly { readonly slug: string; readonly status?: string }[],
): readonly SaasAdapterProfile[] {
  const unique = new Set<string>();
  const universal = products.filter(p => p.status === undefined || p.status === "active")
    .map(p => p.slug)
    .filter(slug => {
      if (unique.has(slug)) return false;
      unique.add(slug);
      return true;
    })
    .map(universalSaasProfileForProduct).filter((p): p is SaasAdapterProfile => p !== null);
  return [...SAAS_ADAPTER_PROFILES, ...universal];
}

export function profileForSourceType(
  sourceType: string, profiles: readonly SaasAdapterProfile[] = SAAS_ADAPTER_PROFILES,
): SaasAdapterProfile | undefined {
  return profiles.find(profile => profile.sourceType === sourceType);
}
export function profileForProductSlug(
  slug: string, profiles: readonly SaasAdapterProfile[] = SAAS_ADAPTER_PROFILES,
): SaasAdapterProfile | undefined {
  return profiles.find(profile => profile.productSlug === slug);
}
export function sourceMatchesAdapter(
  source: SourceDefinition, profile: SaasAdapterProfile,
): boolean {
  if (profile.sourceType === ATENDEVENDEIA_COMMERCIAL_SOURCE_TYPE || profile.sourceType === ATENDEVENDEIA_USAGE_SOURCE_TYPE) {
    try { validateAtendeVendeiaSource(source, profile.sourceType === ATENDEVENDEIA_COMMERCIAL_SOURCE_TYPE ? "commercial" : "usage"); }
    catch { return false; }
  }
  return source.sourceType === profile.sourceType &&
    source.mappingVersion === profile.mappingVersion &&
    source.authoritativeDomain === profile.authoritativeDomain &&
    source.syncMode === profile.syncMode &&
    source.secretRef === profile.secretRef &&
    (profile.sourceType !== UNIVERSAL_SAAS_SOURCE_TYPE ||
      source.config.productSlug === profile.productSlug);
}
/** Sanitized, read-only metadata for the authenticated C08 API. */
export function publicAdapterCatalog(profiles: readonly SaasAdapterProfile[] = SAAS_ADAPTER_PROFILES) {
  return profiles.map(profile => ({
    productSlug: profile.productSlug,
    sourceType: profile.sourceType,
    mappingVersion: profile.mappingVersion,
    syncMode: profile.syncMode,
    authoritativeDomain: profile.authoritativeDomain,
    ...(profile.readContract ? { readContract: profile.readContract } : {}),
    integrationState: "adapter_implemented_not_connected" as const,
  }));
}
