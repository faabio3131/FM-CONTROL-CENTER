import { isDeepStrictEqual } from "node:util";
import type { SourceDefinition } from "@/domain/integration/contracts";
import type { ProductDefinition } from "@/domain/products/contracts";
import {
  ATENDEVENDEIA_COMMERCIAL_SECRET_REF,
  ATENDEVENDEIA_COMMERCIAL_SOURCE_TYPE,
  ATENDEVENDEIA_USAGE_SECRET_REF,
  ATENDEVENDEIA_USAGE_SOURCE_TYPE,
} from "@/domain/integration/atendevendeia-read-contract";

export class AtendeVendeiaSourceBindingError extends Error {
  constructor() {
    super("integration.atendevendeia_source_binding_denied");
    this.name = "AtendeVendeiaSourceBindingError";
  }
}

export function isAtendeVendeiaBoundSourceType(sourceType: string): boolean {
  return sourceType === ATENDEVENDEIA_COMMERCIAL_SOURCE_TYPE ||
    sourceType === ATENDEVENDEIA_USAGE_SOURCE_TYPE;
}

function bindingSnapshot(source: SourceDefinition) {
  // Operational health is an observation, not a grant. A concurrent health
  // check may update status without changing any authority or read scope.
  return {
    id: source.id,
    tenantId: source.tenantId,
    productId: source.productId,
    name: source.name,
    sourceType: source.sourceType,
    authoritativeDomain: source.authoritativeDomain,
    syncMode: source.syncMode,
    secretRef: source.secretRef,
    config: source.config,
    freshnessSeconds: source.freshnessSeconds,
    mappingVersion: source.mappingVersion,
  };
}

/** Shared by the transport's before/after checks and the database write fence.
 * The caller must also bind expected.tenantId to its authenticated context. */
export function assertAtendeVendeiaSourceBinding(
  expected: SourceDefinition,
  current: SourceDefinition | null,
  product: ProductDefinition | null,
): void {
  const commercial = expected.sourceType === ATENDEVENDEIA_COMMERCIAL_SOURCE_TYPE;
  if (!isAtendeVendeiaBoundSourceType(expected.sourceType) ||
    !expected.id || !expected.tenantId || !expected.productId ||
    expected.mappingVersion !== expected.sourceType ||
    expected.authoritativeDomain !== (commercial ? "commercial" : "operational-usage") ||
    expected.syncMode !== "pull" ||
    expected.secretRef !== (commercial ? ATENDEVENDEIA_COMMERCIAL_SECRET_REF : ATENDEVENDEIA_USAGE_SECRET_REF) ||
    !current || !isDeepStrictEqual(bindingSnapshot(expected), bindingSnapshot(current)) ||
    !product || product.id !== expected.productId ||
    product.tenantId !== expected.tenantId ||
    product.slug !== "atendevendeia" || product.status !== "active") {
    throw new AtendeVendeiaSourceBindingError();
  }
}
