import { describe, expect, it } from "vitest";
import {
  buildAtendeSuspension, parseAtendeSuspension,
  type AtendeSuspensionInvoice, type AtendeSuspensionObservation, type AtendeSuspensionPolicy,
} from "../src/domain/billing/atende-native-suspension";
import { nativeFingerprint } from "../src/domain/billing/atende-native-license";
import type { AtendeCancellationSnapshot } from "../src/domain/billing/atende-native-lifecycle";
import type { FmApprovedBusinessCalendar } from "../src/domain/billing/vende-commercial-policy-v1";
import { uiCommand, uiId } from "./support/atende-license-ui-fixture";

const scope = uiCommand().receiverHandoff.scope;
const input = {operationId: uiId(30), licenseId: uiId(11), invoiceId: uiId(22),
  expectedRevision: 1, policyId: "atende_suspend_v1", policyVersion: 1, approvalReference: "approval/suspension"};
const snapshot: AtendeCancellationSnapshot = {scope, licenseId: input.licenseId, revision: 1,
  projectionHash: "a".repeat(64), planBinding: uiCommand().receiverHandoff.planBinding,
  periodStart: "2026-11-07T03:00:00.000Z", periodEnd: "2026-12-07T03:00:00.000Z",
  status: "ACTIVE", reviewRequired: null};
const invoice: AtendeSuspensionInvoice = {scope, invoiceId: input.invoiceId, gatewayAccountId: uiId(20),
  provider: "asaas", environment: "production", paymentId: "pay_synthetic", providerCustomerRef: "cus_synthetic",
  amountMinor: 19900, currency: "BRL", invoiceStatus: "pending", paymentStatus: "pending",
  subscriptionStatus: "past_due", dueDate: "2026-12-07", periodEnd: "2027-01-07T03:00:00.000Z",
  paidThrough: snapshot.periodEnd, competingInvoice: false};
const observation: AtendeSuspensionObservation = {scope, invoiceId: invoice.invoiceId,
  gatewayAccountId: invoice.gatewayAccountId, paymentId: invoice.paymentId, providerCustomerRef: invoice.providerCustomerRef,
  amountMinor: invoice.amountMinor, currency: invoice.currency, dueDate: invoice.dueDate,
  observationId: uiId(23), observedAt: "2026-12-12T03:00:00.000Z", outcome: "unpaid_verified"};
const calendar: FmApprovedBusinessCalendar = {authority: "fm_governed_business_calendar",
  revision: "calendar-2026-12", timezone: "America/Sao_Paulo", validFrom: "2026-12-01",
  validThrough: "2027-01-31", holidays: []};
const policy: AtendeSuspensionPolicy = { productCode: "ATENDEVENDEIA", action: "SUSPEND", scope,
  licenseId: input.licenseId, policyId: input.policyId, version: 1, enabled: true,
  approvalReference: "approval/policy", calendarRevision: calendar.revision, calendarSha256: nativeFingerprint(calendar) };
const ids = {commandId: uiId(31), decisionId: uiId(32)};
const now = new Date("2026-12-12T03:00:00.000Z");
function build(overrides: {policy?: AtendeSuspensionPolicy | null; snapshot?: AtendeCancellationSnapshot;
  invoice?: AtendeSuspensionInvoice; observation?: AtendeSuspensionObservation | null;
  calendar?: FmApprovedBusinessCalendar | null; now?: Date} = {}) {
  return buildAtendeSuspension(input, overrides.policy === undefined ? policy : overrides.policy,
    overrides.snapshot ?? snapshot, overrides.invoice ?? invoice,
    overrides.observation === undefined ? observation : overrides.observation,
    overrides.calendar === undefined ? calendar : overrides.calendar, ids, overrides.now ?? now);
}

describe("C06 native SUSPEND pure admission", () => {
  it("preserves plan and paid period; uses the real overdue invoice and fresh observation", () => {
    expect(build()).toMatchObject({product_code: "ATENDEVENDEIA", action: "SUSPEND", revision: 2,
      expected_revision: 1, expected_projection_sha256: snapshot.projectionHash, period_start: snapshot.periodStart,
      period_end: snapshot.periodEnd, effective_at: now.toISOString(), consent_reference: null,
      financial_reference: {kind: "unpaid_verified", invoice_id: invoice.invoiceId,
        observation_id: observation.observationId, observed_at: observation.observedAt}});
  });
  it("requires D5 in Sao Paulo civil time, not UTC midnight", () => {
    const before = new Date("2026-12-12T02:59:59.999Z");
    expect(() => build({now: before, observation: {...observation, observedAt: before.toISOString()}})).toThrow("suspension_not_due");
  });
  it("waits for three COMPLETE business days even after D5, respecting approved holidays", () => {
    const revised = {...calendar, revision: "calendar-2026-12-r2", holidays: ["2026-12-08", "2026-12-09", "2026-12-10"]};
    const revisedPolicy = {...policy, calendarRevision: revised.revision, calendarSha256: nativeFingerprint(revised)};
    const before = new Date("2026-12-16T02:59:59.999Z");
    const after = new Date("2026-12-16T03:00:00.000Z");
    expect(() => build({calendar: revised, policy: revisedPolicy, now: before, observation: {...observation, observedAt: before.toISOString()}})).toThrow("suspension_not_due");
    expect(build({calendar: revised, policy: revisedPolicy, now: after, observation: {...observation, observedAt: after.toISOString()}}).action).toBe("SUSPEND");
  });
  it("requires explicit native authorization and exact approved calendar coverage", () => {
    for (const p of [null, {...policy, enabled: false}, {...policy, version: 2},
      {...policy, licenseId: uiId(90)}, {...policy, scope: {...scope, command_tenant_id: "foreign"}},
      {...policy, calendarRevision: "other-calendar"}])
      expect(() => build({policy: p})).toThrow("suspension_policy_denied");
    expect(() => build({calendar: null})).toThrow();
    expect(() => build({calendar: {...calendar, validThrough: "2026-12-09"}})).toThrow();
    expect(() => build({calendar: {...calendar, holidays: ["2026-12-08"]}})).toThrow("suspension_policy_denied");
  });
  it("fails closed on cross-tenant, paid, unknown or conflicting invoice and predecessor", () => {
    for (const i of [{...invoice, scope: {...scope, local_tenant_id: "foreign"}}, {...invoice, invoiceId: uiId(90)},
      {...invoice, invoiceStatus: "paid"}, {...invoice, paymentStatus: "received"}, {...invoice, paymentStatus: "unknown"},
      {...invoice, competingInvoice: true}, {...invoice, paidThrough: "2026-12-13T03:00:00.000Z"},
      {...invoice, periodEnd: snapshot.periodEnd!}])
      expect(() => build({invoice: i})).toThrow("suspension_invoice_denied");
    for (const s of [{...snapshot, status: "CANCELLED"}, {...snapshot, revision: 2},
      {...snapshot, projectionHash: null}, {...snapshot, reviewRequired: "diverged"}])
      expect(() => build({snapshot: s})).toThrow("suspension_predecessor_invalid");
  });
  it("rejects stale, future, non-unpaid or differently scoped financial observations", () => {
    for (const o of [null, {...observation, outcome: "settled_verified" as const}, {...observation, outcome: "needs_attention" as const},
      {...observation, outcome: "reversed_verified" as const}, {...observation, observedAt: "2026-12-12T02:54:59.999Z"},
      {...observation, observedAt: "2026-12-12T03:00:00.001Z"}, {...observation, amountMinor: 1},
      {...observation, paymentId: "pay_foreign"}, {...observation, gatewayAccountId: uiId(90)},
      {...observation, providerCustomerRef: "cus_foreign"}, {...observation, dueDate: "2026-12-06"},
      {...observation, scope: {...scope, command_subscription_id: uiId(90)}}])
      expect(() => build({observation: o})).toThrow("suspension_financial_evidence_denied");
  });
  it("keeps the same immutable command within the freshness window", () => {
    expect(build({now: new Date("2026-12-12T03:01:00.000Z")})).toEqual(build());
    expect(() => build({observation: {...observation, observedAt: "2026-12-12T02:59:59.999Z"}}))
      .toThrow("suspension_observation_before_due");
  });
  it("never accepts calendar, evidence or dates from the caller", () => {
    for (const extra of [{dueDate: invoice.dueDate}, {calendar}, {financialReference: observation}, {effectiveAt: now.toISOString()}])
      expect(() => parseAtendeSuspension({...input, ...extra})).toThrow("suspension_terms_invalid");
  });
});
