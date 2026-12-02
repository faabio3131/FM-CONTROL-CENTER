import { deny } from "./atende-native-license";
import {
  COMMAND_LICENSE_TRANSITION_SCHEMA, commandLicenseCanonicalJson, licenseExact, licenseId, licenseIso,
  licenseHash, licenseObject, licenseUuid, licenseVersion, parseCommandLicenseTransitionBody,
  type CommandLicensePlanBinding, type CommandLicenseScope, type CommandLicenseTransitionRequest,
} from "@/domain/integration/atendevendeia-license-contract";

const reference = (v: unknown): v is string =>
  typeof v === "string" && /^[A-Za-z0-9][A-Za-z0-9._:/#-]{2,255}$/.test(v);

export interface AtendeCancellationPolicyInput {
  licenseId: string; policyId: string; expectedVersion: number; enabled: boolean; approvalReference: string;
}
export interface AtendeCancellationInput {
  operationId: string; licenseId: string; expectedRevision: number;
  effectiveAt: string; policyId: string; policyVersion: number;
  approvalReference: string; consentReference: string;
}
export interface AtendeCancellationPolicy {
  policy_id: string; version: number; enabled: boolean; approval_reference: string;
}
export function parseAtendeCancellationPolicy(value: unknown): AtendeCancellationPolicyInput {
  if (!licenseObject(value) || !licenseExact(value, ["licenseId","policyId","expectedVersion","enabled","approvalReference"]) ||
    !licenseUuid(value.licenseId) || !licenseId(value.policyId) ||
    !Number.isSafeInteger(value.expectedVersion) || Number(value.expectedVersion) < 0 ||
    Number(value.expectedVersion) >= Number.MAX_SAFE_INTEGER ||
    typeof value.enabled !== "boolean" || !reference(value.approvalReference))
    deny("lifecycle_policy_invalid", 400);
  return value as unknown as AtendeCancellationPolicyInput;
}
export function parseAtendeCancellation(value: unknown): AtendeCancellationInput {
  if (!licenseObject(value) || !licenseExact(value, ["operationId","licenseId","expectedRevision","effectiveAt","policyId","policyVersion","approvalReference","consentReference"]) ||
    !licenseUuid(value.operationId) || !licenseUuid(value.licenseId) || !licenseVersion(value.expectedRevision) ||
    Number(value.expectedRevision) >= Number.MAX_SAFE_INTEGER || !licenseIso(value.effectiveAt) ||
    !licenseId(value.policyId) || !licenseVersion(value.policyVersion) ||
    !reference(value.approvalReference) || !reference(value.consentReference))
    deny("cancellation_terms_invalid", 400);
  return value as unknown as AtendeCancellationInput;
}
export interface AtendeCancellationSnapshot {
  scope: CommandLicenseScope; licenseId: string; revision: number; projectionHash: string | null;
  planBinding: CommandLicensePlanBinding; periodStart: string | null; periodEnd: string | null;
  status: string; reviewRequired: string | null;
}
export function requireCancellationPolicy(input: AtendeCancellationInput, policy: AtendeCancellationPolicy | null) {
  if (!policy || !policy.enabled || input.policyId !== policy.policy_id || input.policyVersion !== policy.version)
    deny("lifecycle_policy_denied", 403);
}
/** Only the explicitly approved end-of-coverage policy is implemented here.
 * Scheduling is not permission to alter a subscription before its effective date. */
export function buildAtendeCancellation(input: AtendeCancellationInput, policy: AtendeCancellationPolicy | null,
  snapshot: AtendeCancellationSnapshot, ids: { commandId: string; decisionId: string }): CommandLicenseTransitionRequest {
  requireCancellationPolicy(input, policy);
  if (snapshot.licenseId !== input.licenseId || snapshot.revision !== input.expectedRevision ||
    snapshot.status !== "ACTIVE" || snapshot.reviewRequired !== null || !licenseHash(snapshot.projectionHash) ||
    !licenseIso(snapshot.periodStart) || !licenseIso(snapshot.periodEnd) ||
    snapshot.periodStart >= snapshot.periodEnd || input.effectiveAt < snapshot.periodEnd)
    deny("cancellation_predecessor_invalid");
  const request: CommandLicenseTransitionRequest = {
    schema_version: COMMAND_LICENSE_TRANSITION_SCHEMA, product_code: "ATENDEVENDEIA",
    command_id: ids.commandId, scope: snapshot.scope, license_id: snapshot.licenseId,
    revision: snapshot.revision + 1, expected_revision: snapshot.revision, expected_projection_sha256: snapshot.projectionHash,
    action: "CANCEL", plan_binding: snapshot.planBinding, period_start: snapshot.periodStart, period_end: snapshot.periodEnd,
    effective_at: input.effectiveAt, decision_id: ids.decisionId, policy_id: input.policyId, policy_version: input.policyVersion,
    approval_reference: input.approvalReference, consent_reference: input.consentReference, financial_reference: null,
  };
  return parseCommandLicenseTransitionBody(Buffer.from(commandLicenseCanonicalJson(request)));
}
