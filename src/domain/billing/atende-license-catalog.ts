import { createHash } from "node:crypto";
import snapshot from "./atende-license-catalog-v1.json";
import { ATENDE_LICENSE_CATALOG_VERSION, ATENDE_LICENSE_CATALOG_SHA256 } from "./atende-license-catalog-reference";
export { ATENDE_LICENSE_CATALOG_VERSION, ATENDE_LICENSE_CATALOG_SHA256 } from "./atende-license-catalog-reference";

/** Approved T12 rights, copied from the native consumer's immutable snapshot.
 * A future catalog is a different version; never alter this version in place. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value !== null && typeof value === "object") return "{" + Object.keys(value).sort()
    .map(key => JSON.stringify(key) + ":" + canonical((value as Record<string, unknown>)[key])).join(",") + "}";
  return JSON.stringify(value);
}

export const ATENDE_LICENSE_CATALOG_CANONICAL = canonical(snapshot);
if (createHash("sha256").update(ATENDE_LICENSE_CATALOG_CANONICAL, "utf8").digest("hex") !== ATENDE_LICENSE_CATALOG_SHA256) {
  throw new Error("billing.atende_license_catalog_integrity_invalid");
}

/** This registry establishes only which native rights are implemented locally.
 * The operator still binds the exact commercial offer version explicitly. */
export function nativeAtendeCatalog(planCode: string, version: string, sha256: string): { canonicalCatalog: string } | null {
  if (version !== ATENDE_LICENSE_CATALOG_VERSION || sha256 !== ATENDE_LICENSE_CATALOG_SHA256 ||
    !Object.hasOwn(snapshot.plans, planCode)) return null;
  return { canonicalCatalog: ATENDE_LICENSE_CATALOG_CANONICAL };
}
