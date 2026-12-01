import type { NewSourceDefinition, SourceDefinition, SourceRepository } from "@/domain/integration/contracts";
import type { ProductRepository } from "@/domain/products/contracts";
import { UNIVERSAL_SAAS_SOURCE_TYPE } from "@/domain/integration/universal-saas-contract";
import { requirePermission, type TenantContext } from "@/domain/security/tenant-context";
import { profileForSourceType, sourceMatchesAdapter, universalSaasProfileForProduct } from "@/application/integration/saas-adapter-profiles";
import { ATENDEVENDEIA_COMMERCIAL_SOURCE_TYPE, ATENDEVENDEIA_USAGE_SOURCE_TYPE } from "@/domain/integration/atendevendeia-read-contract";
import { validateAtendeVendeiaSource } from "@/infrastructure/integration/atendevendeia-read-transport";
import { ATENDE_LICENSE_SOURCE_TYPE, requireAtendeLicenseAuthority, validateNativeLicenseSource } from "@/domain/billing/atende-native-license";
import type { StepUpProof } from "@/application/security/password-step-up";

export class InvalidProductSourceBindingError extends Error {
  constructor() { super("integration.product_source_binding_invalid"); }
}
export class InvalidSecretReferenceError extends Error { constructor() { super("integration.secret_reference_invalid"); } }
export class ConfigSecretForbiddenError extends Error { constructor(path: string) { super(`integration.config_secret_forbidden:${path}`); } }
export class InvalidProductScopeError extends Error { constructor() { super("integration.product_scope_invalid"); } }

const SENSITIVE_CONFIG_KEY = /(secret|password|passwd|token|api[_-]?key|private[_-]?key|credential)/i;

function validateSecretRef(secretRef?: string): void {
  if (!secretRef) return;
  if (!/^[a-z][a-z0-9+.-]*:[^\s]+$/i.test(secretRef)) throw new InvalidSecretReferenceError();
}

function assertConfigContainsNoSecrets(value: unknown, path = "config"): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertConfigContainsNoSecrets(item, `${path}[${index}]`));
    return;
  }
  if (!value || typeof value !== "object") return;
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_CONFIG_KEY.test(key)) throw new ConfigSecretForbiddenError(`${path}.${key}`);
    assertConfigContainsNoSecrets(nested, `${path}.${key}`);
  }
}

export class SourceRegistryService {
  constructor(private readonly sources: SourceRepository, private readonly products?: ProductRepository) {}

  async list(context: TenantContext): Promise<readonly SourceDefinition[]> {
    requirePermission(context, "source:read");
    return this.sources.list(context.tenantId);
  }

  async register(context: TenantContext, input: NewSourceDefinition, proof?: StepUpProof): Promise<SourceDefinition> {
    requirePermission(context, "source:write");
    // Normalize before adapter lookup: whitespace must not route a native
    // source through the generic branch and turn it into a typed source later.
    input = { ...input, sourceType: input.sourceType.trim(), authoritativeDomain: input.authoritativeDomain.trim(),
      mappingVersion: input.mappingVersion?.trim() };
    validateSecretRef(input.secretRef);
    assertConfigContainsNoSecrets(input.config);
    if (!input.name.trim() || !input.sourceType.trim() || !input.authoritativeDomain.trim()) throw new Error("integration.source_definition_invalid");
    if (input.freshnessSeconds !== undefined && (!Number.isInteger(input.freshnessSeconds) || input.freshnessSeconds < 1)) throw new Error("integration.freshness_invalid");
    const fixedBinding = profileForSourceType(input.sourceType);
    const universal = input.sourceType === UNIVERSAL_SAAS_SOURCE_TYPE;
    const nativeLicense = input.sourceType === ATENDE_LICENSE_SOURCE_TYPE;
    if (nativeLicense) requireAtendeLicenseAuthority(context, true, proof);
    if (input.syncMode === "push" && !nativeLicense) throw new InvalidProductSourceBindingError();
    if ((fixedBinding || universal || nativeLicense) && !input.productId) {
      throw new InvalidProductSourceBindingError();
    }
    if (input.productId) {
      const product = await this.products?.findById(context.tenantId, input.productId);
      if (!product || product.status !== "active" ||
          product.tenantId !== context.tenantId || product.id !== input.productId) {
        throw new InvalidProductScopeError();
      }
      const binding = universal
        ? universalSaasProfileForProduct(product.slug)
        : fixedBinding;
      if (universal && !binding) throw new InvalidProductSourceBindingError();
      if (universal) {
        const origin = input.config?.baseUrl;
        if (typeof origin !== "string" || origin.length > 512) {
          throw new InvalidProductSourceBindingError();
        }
        let parsed: URL;
        try { parsed = new URL(origin); }
        catch { throw new InvalidProductSourceBindingError(); }
        if (parsed.protocol !== "https:" || parsed.username || parsed.password ||
          parsed.pathname !== "/" || parsed.search || parsed.hash) {
          throw new InvalidProductSourceBindingError();
        }
      }
      if (
        binding &&
        (product.slug !== binding.productSlug ||
          !sourceMatchesAdapter({
            id: "preflight", tenantId: context.tenantId,
            productId: input.productId, name: input.name,
            sourceType: input.sourceType,
            authoritativeDomain: input.authoritativeDomain,
            status: "configured", syncMode: input.syncMode,
            secretRef: input.secretRef, mappingVersion: input.mappingVersion ?? "",
            config: input.config ?? {},
          }, binding))
      ) {
        throw new InvalidProductSourceBindingError();
      }
      if (input.sourceType === ATENDEVENDEIA_COMMERCIAL_SOURCE_TYPE || input.sourceType === ATENDEVENDEIA_USAGE_SOURCE_TYPE) {
        try {
          validateAtendeVendeiaSource({ ...input, id: "preflight", tenantId: context.tenantId,
            status: "configured", mappingVersion: input.mappingVersion ?? "", config: input.config ?? {} },
          input.sourceType === ATENDEVENDEIA_COMMERCIAL_SOURCE_TYPE ? "commercial" : "usage");
        } catch { throw new InvalidProductSourceBindingError(); }
      }
      if (nativeLicense) {
        if (product.slug !== "atendevendeia") throw new InvalidProductSourceBindingError();
        try {
          validateNativeLicenseSource({ id: "00000000-0000-4000-8000-000000000001", tenant_id: context.tenantId,
            product_id: product.id, source_type: input.sourceType, authoritative_domain: input.authoritativeDomain,
            sync_mode: input.syncMode, secret_ref: input.secretRef ?? null, mapping_version: input.mappingVersion ?? "",
            status: "configured", config: input.config ?? {} });
        } catch { throw new InvalidProductSourceBindingError(); }
      }
    }
    return this.sources.create(context.tenantId, {
      ...input,
      name: input.name.trim(),
      sourceType: input.sourceType.trim(),
      authoritativeDomain: input.authoritativeDomain.trim(),
      mappingVersion: input.mappingVersion?.trim() || "v1",
    });
  }
}
