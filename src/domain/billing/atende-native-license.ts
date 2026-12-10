import {
  COMMAND_LICENSE_APPLY_SCHEMA, commandLicenseCanonicalJson, commandLicenseSha256,
  licenseExact, licenseHash, licenseId, licenseIso, licenseObject, licenseUuid, licenseCommercialPlanCode,
  type CommandLicensePlanCode,
} from "@/domain/integration/atendevendeia-license-contract";
import { ATENDE_LICENSE_CATALOG_VERSION, ATENDE_LICENSE_CATALOG_SHA256, nativeAtendeCatalog } from "./atende-license-catalog";
import type { TenantContext } from "@/domain/security/tenant-context";
import { requirePermission } from "@/domain/security/tenant-context";

export const ATENDE_LICENSE_PRODUCT_SLUG = "atendevendeia";
export const ATENDE_LICENSE_SOURCE_TYPE = "atendevendeia-license-v1";
export const ATENDE_LICENSE_SECRET_REF = "env://FMCC_ATENDEVENDEIA_LICENSE_BINDINGS_FILE";
export const ATENDE_T12_VERSION = ATENDE_LICENSE_CATALOG_VERSION;
export const ATENDE_T12_SHA256 = ATENDE_LICENSE_CATALOG_SHA256;
export const ATENDE_LICENSE_PROOF_TTL_MS = 300_000;
export const ATENDE_LICENSE_LEASE_MS = 45_000;
export const ATENDE_LICENSE_MAX_APPLY_ATTEMPTS = 3;
export const ATENDE_LICENSE_MAX_RECEIPT_ATTEMPTS = 12;
export function atendeLicenseBackoff(attempt: number): number { return Math.min(300_000, 30_000 * 2 ** Math.min(Math.max(attempt - 1, 0), 4)); }
export const ATENDE_LICENSE_PLANS = ["BASIC", "STANDARD", "PRO", "PREMIUM"] as const;

export class AtendeLicenseDenied extends Error {
  constructor(readonly code = "unavailable", readonly status = 409) {
    super(`atende.license.${code}`);
  }
}
export function deny(code: string, status = 409): never { throw new AtendeLicenseDenied(code, status); }

export function requireAtendeLicenseAuthority(context: TenantContext, write: boolean,
  proof?: { readonly userId: string; readonly verifiedAt: Date }, now = new Date()): void {
  const corporate = process.env.FM_COMMAND_PLATFORM_ORGANIZATION_ID;
  if (!corporate || context.tenantId !== corporate || !context.userId.trim() || !["owner", "admin"].includes(context.role))
    deny("fm_authority_required", 403);
  requirePermission(context, write ? "commercial:write" : "commercial:read");
  if (write && (!proof || proof.userId !== context.userId ||
    !Number.isFinite(proof.verifiedAt.getTime()) || now.getTime() < proof.verifiedAt.getTime() ||
    now.getTime() - proof.verifiedAt.getTime() > ATENDE_LICENSE_PROOF_TTL_MS)) deny("step_up_required", 403);
}
export function nativeUuid(value: unknown): asserts value is string {
  if (!licenseUuid(value)) deny("identifier_invalid", 400);
}
function sourceReference(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:/#-]{2,255}$/.test(value);
}
export function nativeFingerprint(value: unknown): string {
  return commandLicenseSha256(commandLicenseCanonicalJson(value));
}
export interface AtendeMappingInput {
  planCode: string; localPlanCode: CommandLicensePlanCode; sourceRef: string;
}
export function parseAtendeMapping(value: unknown): AtendeMappingInput {
  if (!licenseObject(value) || !licenseExact(value, ["planCode", "localPlanCode", "sourceRef"]) ||
    !licenseCommercialPlanCode(value.planCode) || !ATENDE_LICENSE_PLANS.includes(value.localPlanCode as CommandLicensePlanCode) ||
    !sourceReference(value.sourceRef) ||
    !nativeAtendeCatalog(value.localPlanCode as string, ATENDE_T12_VERSION, ATENDE_T12_SHA256)) deny("mapping_invalid", 400);
  return value as unknown as AtendeMappingInput;
}
export interface AtendePrepareInput {
  operationId: string; invoiceId: string; sourceId: string; mappingId: string;
  lifecycleOperation?: "RENEW";
  periodStart: string; periodEnd: string; providerCustomerRef: string; sourceRef: string;
  expectedProjectionSha256: string | null;
  adoptionReference: { adoption_id: string; version: number } | null;
}
export function parseAtendePrepare(value: unknown): AtendePrepareInput {
  if (!licenseObject(value) || !licenseExact(value, ["operationId", "invoiceId", "sourceId", "mappingId",
    "periodStart", "periodEnd", "providerCustomerRef", "sourceRef", "expectedProjectionSha256", "adoptionReference", ...(Object.hasOwn(value,"lifecycleOperation")?["lifecycleOperation"]:[])]) ||
    (Object.hasOwn(value,"lifecycleOperation")&&value.lifecycleOperation!=="RENEW") ||
    ![value.operationId, value.invoiceId, value.sourceId, value.mappingId].every(licenseUuid) ||
    !licenseIso(value.periodStart) || !licenseIso(value.periodEnd) || value.periodStart >= value.periodEnd ||
    typeof value.providerCustomerRef !== "string" || !/^cus_[A-Za-z0-9_-]{1,128}$/.test(value.providerCustomerRef) ||
    !sourceReference(value.sourceRef) ||
    (value.expectedProjectionSha256 !== null && !licenseHash(value.expectedProjectionSha256))) deny("terms_invalid", 400);
  const adoption = value.adoptionReference;
  if (adoption !== null && (!licenseObject(adoption) || !licenseExact(adoption, ["adoption_id", "version"]) ||
    !licenseId(adoption.adoption_id) || !Number.isSafeInteger(adoption.version) || (adoption.version as number) < 1))
    deny("adoption_invalid", 400);
  if(value.lifecycleOperation==="RENEW"&&(adoption!==null||value.expectedProjectionSha256!==null))deny("renewal_terms_invalid",400);
  if ((adoption === null) !== (value.expectedProjectionSha256 === null)) deny("adoption_invalid", 400);
  return value as unknown as AtendePrepareInput;
}

export interface NativeLicenseSource {
  id: string; tenant_id: string; product_id: string; source_type: string;
  authoritative_domain: string; sync_mode: string; secret_ref: string | null;
  mapping_version: string; status: string; config: unknown;
}
export function validateNativeLicenseSource(source: NativeLicenseSource): string {
  if (!licenseId(source.tenant_id) || !licenseUuid(source.id) || !licenseUuid(source.product_id) ||
    source.source_type !== ATENDE_LICENSE_SOURCE_TYPE || source.authoritative_domain !== "commercial-license" ||
    source.sync_mode !== "push" || source.secret_ref !== ATENDE_LICENSE_SECRET_REF ||
    source.mapping_version !== COMMAND_LICENSE_APPLY_SCHEMA ||
    !["configured", "healthy", "active"].includes(source.status) ||
    !licenseObject(source.config) || !licenseExact(source.config, ["baseUrl"]) ||
    typeof source.config.baseUrl !== "string") deny("source_binding_denied", 403);
  let url: URL;
  try { url = new URL(source.config.baseUrl); } catch { return deny("source_binding_denied", 403); }
  if (url.protocol !== "https:" || url.origin !== source.config.baseUrl || url.username || url.password ||
    url.hash || url.search) deny("source_binding_denied", 403);
  return url.origin;
}

/** C04 is unchanged. Explicit C06 renewal may reach an existing ACTIVE
 * commercial subscription after natural expiration, with contiguous paid coverage.
 * No grace, new charge, reactivation or implicit month. */
export function projectAtendePaidPeriod(input: {
  paidStart: string; paidEnd: string; lastRevision: number;
  currentStart: string | null; currentEnd: string | null; renewal?: boolean;
}, now: Date): { start: string; end: string } {
  if (!licenseIso(input.paidStart) || !licenseIso(input.paidEnd) || input.paidStart >= input.paidEnd)
    deny("period_invalid", 400);
  const current = now.toISOString();
  if(!Number.isSafeInteger(input.lastRevision)||input.lastRevision<0)deny("period_invalid",400);
  if (input.lastRevision === 0) {
    if(input.renewal)deny("renewal_existing_license_required");
    if (input.paidStart > current || input.paidEnd <= current) deny("initial_period_not_current");
    return { start: input.paidStart, end: input.paidEnd };
  }
  if (!licenseIso(input.currentStart) || !licenseIso(input.currentEnd) || input.currentStart>=input.currentEnd || input.currentStart > current || (!input.renewal&&input.currentEnd <= current) || (input.renewal&&input.paidEnd<=current) ||
    input.paidStart !== input.currentEnd || input.paidEnd <= input.currentEnd) deny("same_plan_active_extension_required");
  return { start: input.currentStart, end: input.paidEnd };
}
