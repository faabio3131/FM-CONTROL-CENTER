import { ATENDE_LICENSE_PROOF_TTL_MS, deny, nativeFingerprint } from "./atende-native-license";
import { fmLocalCivilDate, scheduleVendeDelinquency, validateVendeBusinessCalendar, type FmApprovedBusinessCalendar } from "./vende-commercial-policy-v1";
import {
  COMMAND_LICENSE_TRANSITION_SCHEMA, commandLicenseCanonicalJson, licenseExact, licenseHash, licenseId,
  licenseIso, licenseObject, licenseUuid, licenseVersion, parseCommandLicenseTransitionBody, sameCommandLicenseScope,
  type CommandLicenseScope, type CommandLicenseTransitionRequest,
} from "@/domain/integration/atendevendeia-license-contract";
import { isAtendePaymentDueDate } from "./atende-payment-readback";
import type { AtendeCancellationSnapshot } from "./atende-native-lifecycle";

const reference = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:/#-]{2,255}$/.test(value);

export interface AtendeSuspensionInput {
  operationId: string;
  licenseId: string;
  invoiceId: string;
  expectedRevision: number;
  policyId: string;
  policyVersion: number;
  approvalReference: string;
}

/** No financial evidence, clock, due date, calendar or effective date may come
 * from the administrative request. They must be supplied by the native authority. */
export function parseAtendeSuspension(value: unknown): AtendeSuspensionInput {
  if (!licenseObject(value) || !licenseExact(value, ["operationId", "licenseId", "invoiceId", "expectedRevision",
    "policyId", "policyVersion", "approvalReference"]) ||
    !licenseUuid(value.operationId) || !licenseUuid(value.licenseId) || !licenseUuid(value.invoiceId) ||
    !licenseVersion(value.expectedRevision) || Number(value.expectedRevision) >= Number.MAX_SAFE_INTEGER ||
    !licenseId(value.policyId) || !licenseVersion(value.policyVersion) || !reference(value.approvalReference))
    deny("suspension_terms_invalid", 400);
  return value as unknown as AtendeSuspensionInput;
}

/** Explicit native policy. The legacy pure calendar algorithm is reused ONLY
 * as calculation, never as entitlement, contract, calendar or payment authority. */
export interface AtendeSuspensionPolicy {
  productCode: "ATENDEVENDEIA";
  action: "SUSPEND";
  scope: CommandLicenseScope;
  licenseId: string;
  policyId: string;
  version: number;
  enabled: boolean;
  approvalReference: string;
  calendarRevision: string;
  calendarSha256: string;
}

/** A trusted repository must obtain these fields under canonical scoped locks.
 * The date is an explicit civil contractual due date, not invoice.created_at. */
export interface AtendeSuspensionInvoice {
  scope: CommandLicenseScope;
  invoiceId: string;
  gatewayAccountId: string;
  provider: "asaas";
  environment: "production";
  paymentId: string;
  providerCustomerRef: string;
  amountMinor: number;
  currency: "BRL";
  invoiceStatus: string;
  paymentStatus: string;
  subscriptionStatus: string;
  dueDate: string;
  periodEnd: string;
  paidThrough: string | null;
  competingInvoice: boolean;
}

export interface AtendeSuspensionObservation {
  scope: CommandLicenseScope;
  invoiceId: string;
  gatewayAccountId: string;
  paymentId: string;
  providerCustomerRef: string;
  amountMinor: number;
  currency: "BRL";
  dueDate: string;
  observationId: string;
  observedAt: string;
  outcome: "unpaid_verified" | "settled_verified" | "reversed_verified" | "needs_attention";
}

/** Pure admission only: not a service, financial observation producer,
 * persistence authority, or permission to dispatch. The future transactional
 * caller must load the latest evidence (including negative/uncertain attempts),
 * ensure no unresolved predecessor, and revalidate all fences before I/O. */
export function buildAtendeSuspension(
  input: AtendeSuspensionInput, policy: AtendeSuspensionPolicy | null,
  snapshot: AtendeCancellationSnapshot, invoice: AtendeSuspensionInvoice,
  observation: AtendeSuspensionObservation | null, calendar: FmApprovedBusinessCalendar | null,
  ids: {commandId: string; decisionId: string}, now: Date,
): CommandLicenseTransitionRequest {
  parseAtendeSuspension(input);
  if (!Number.isFinite(now.getTime())) deny("suspension_clock_invalid");
  const current = now.toISOString();
  if (!policy || policy.productCode !== "ATENDEVENDEIA" || policy.action !== "SUSPEND" || !policy.enabled ||
    !sameCommandLicenseScope(policy.scope, snapshot.scope) || policy.licenseId !== input.licenseId ||
    policy.policyId !== input.policyId || policy.version !== input.policyVersion || !reference(policy.approvalReference) ||
    !calendar || calendar.revision !== policy.calendarRevision || !licenseHash(policy.calendarSha256) ||
    nativeFingerprint(calendar) !== policy.calendarSha256)
    deny("suspension_policy_denied", 403);
  if (snapshot.licenseId !== input.licenseId || snapshot.revision !== input.expectedRevision ||
    snapshot.status !== "ACTIVE" || snapshot.reviewRequired !== null || !licenseHash(snapshot.projectionHash) ||
    !licenseIso(snapshot.periodStart) || !licenseIso(snapshot.periodEnd) || snapshot.periodStart >= snapshot.periodEnd)
    deny("suspension_predecessor_invalid");
  if (!sameCommandLicenseScope(invoice.scope, snapshot.scope) || invoice.invoiceId !== input.invoiceId ||
    !licenseUuid(invoice.gatewayAccountId) || invoice.provider !== "asaas" || invoice.environment !== "production" ||
    !/^pay_[A-Za-z0-9_-]{1,128}$/.test(invoice.paymentId) || !/^cus_[A-Za-z0-9_-]{1,128}$/.test(invoice.providerCustomerRef) ||
    !Number.isSafeInteger(invoice.amountMinor) || invoice.amountMinor <= 0 || invoice.currency !== "BRL" ||
    invoice.invoiceStatus !== "pending" || !["pending", "PENDING", "OVERDUE"].includes(invoice.paymentStatus) ||
    !["active", "past_due"].includes(invoice.subscriptionStatus) ||
    invoice.competingInvoice !== false || !licenseIso(invoice.periodEnd) || invoice.periodEnd <= snapshot.periodEnd ||
    (invoice.paidThrough !== null && (!licenseIso(invoice.paidThrough) || invoice.paidThrough > snapshot.periodEnd)))
    deny("suspension_invoice_denied");
  if (!observation || observation.outcome !== "unpaid_verified" || !sameCommandLicenseScope(observation.scope, snapshot.scope) ||
    observation.invoiceId !== invoice.invoiceId || observation.gatewayAccountId !== invoice.gatewayAccountId ||
    observation.paymentId !== invoice.paymentId || observation.providerCustomerRef !== invoice.providerCustomerRef ||
    observation.amountMinor !== invoice.amountMinor || observation.currency !== invoice.currency || observation.dueDate !== invoice.dueDate ||
    !licenseUuid(observation.observationId) || !licenseIso(observation.observedAt) ||
    observation.observedAt > current || now.getTime() - Date.parse(observation.observedAt) > ATENDE_LICENSE_PROOF_TTL_MS)
    deny("suspension_financial_evidence_denied");
  const schedule = scheduleVendeDelinquency(invoice.dueDate, calendar);
  if (fmLocalCivilDate(now) < schedule.earliestSuspensionDate || current < snapshot.periodEnd)
    deny("suspension_not_due");
  // The immutable command uses the observed instant, not a moving dispatch clock.
  if (fmLocalCivilDate(new Date(observation.observedAt)) < schedule.earliestSuspensionDate ||
    observation.observedAt < snapshot.periodEnd) deny("suspension_observation_before_due");
  const request: CommandLicenseTransitionRequest = {
    schema_version: COMMAND_LICENSE_TRANSITION_SCHEMA, product_code: "ATENDEVENDEIA",
    command_id: ids.commandId, scope: snapshot.scope, license_id: snapshot.licenseId,
    revision: snapshot.revision + 1, expected_revision: snapshot.revision, expected_projection_sha256: snapshot.projectionHash,
    action: "SUSPEND", plan_binding: snapshot.planBinding, period_start: snapshot.periodStart, period_end: snapshot.periodEnd,
    effective_at: observation.observedAt, decision_id: ids.decisionId, policy_id: input.policyId, policy_version: input.policyVersion,
    approval_reference: input.approvalReference, consent_reference: null,
    financial_reference: {kind: "unpaid_verified", invoice_id: invoice.invoiceId,
      observation_id: observation.observationId, observed_at: observation.observedAt},
  };
  return parseCommandLicenseTransitionBody(Buffer.from(commandLicenseCanonicalJson(request)));
}

/** Separate FM-authorized configuration actions, never fields on SUSPEND. */
export interface AtendeSuspendPolicyInput {
  licenseId: string; policyId: string; expectedVersion: number; enabled: boolean;
  approvalReference: string; calendar: FmApprovedBusinessCalendar;
}
export interface AtendeSuspendDueInput {
  licenseId: string; invoiceId: string; expectedVersion: number; dueDate: string; approvalReference: string;
}
const previousVersion = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v < 2147483647;
export function parseAtendeSuspendPolicy(value: unknown): AtendeSuspendPolicyInput {
  if (!licenseObject(value) || !licenseExact(value, ["licenseId","policyId","expectedVersion","enabled","approvalReference","calendar"]) ||
    !licenseUuid(value.licenseId) || !licenseId(value.policyId) || !previousVersion(value.expectedVersion) ||
    typeof value.enabled !== "boolean" || !reference(value.approvalReference))
    deny("suspension_policy_invalid",400);
  const c=value.calendar;
  if (!licenseObject(c) || !licenseExact(c,["authority","revision","timezone","validFrom","validThrough","holidays"]) ||
    c.authority !== "fm_governed_business_calendar" || c.timezone !== "America/Sao_Paulo" ||
    typeof c.revision !== "string" || !isAtendePaymentDueDate(c.validFrom) || !isAtendePaymentDueDate(c.validThrough) ||
    !Array.isArray(c.holidays) || !c.holidays.every(isAtendePaymentDueDate)) deny("suspension_calendar_invalid",400);
  try { validateVendeBusinessCalendar(c as unknown as FmApprovedBusinessCalendar); }
  catch { deny("suspension_calendar_invalid",400); }
  return value as unknown as AtendeSuspendPolicyInput;
}
export function parseAtendeSuspendDue(value: unknown): AtendeSuspendDueInput {
  if (!licenseObject(value) || !licenseExact(value,["licenseId","invoiceId","expectedVersion","dueDate","approvalReference"]) ||
    !licenseUuid(value.licenseId) || !licenseUuid(value.invoiceId) || !previousVersion(value.expectedVersion) ||
    !isAtendePaymentDueDate(value.dueDate) || !reference(value.approvalReference))
    deny("suspension_due_invalid",400);
  return value as unknown as AtendeSuspendDueInput;
}

export interface AtendeRetireSuspensionInput { decisionId:string; licenseId:string; approvalReference:string }
export function parseAtendeRetireSuspension(value:unknown):AtendeRetireSuspensionInput {
  if(!licenseObject(value)||!licenseExact(value,["decisionId","licenseId","approvalReference"])||
    !licenseUuid(value.decisionId)||!licenseUuid(value.licenseId)||!reference(value.approvalReference))deny("suspension_retirement_invalid",400);
  return value as unknown as AtendeRetireSuspensionInput;
}
