import type { AtendeLicensePanelProps } from "../../src/app/dashboard/products/[productId]/billing/licenses/atende-license-panel";
import type { AtendeLicenseView, LicenseCommandView, LicenseDecisionView } from "../../src/app/dashboard/products/[productId]/billing/licenses/license-view";

export const uiId = (n: number) => `11111111-1111-4111-8111-${String(n).padStart(12, "0")}`;
export const uiNow = Date.parse("2026-12-01T12:00:00.000Z");
export const uiCatalog: AtendeLicensePanelProps["catalog"] = { version: "atendevendeia.t12.v1",
  sha256: "b4af217b5a9d0ad7907bb3d79e6d7ac335242937e526bcfd08d07dc1045be918", plans: ["BASIC", "STANDARD", "PRO", "PREMIUM"] };
export const uiSourceContract: AtendeLicensePanelProps["sourceContract"] = { sourceType: "atendevendeia-license-v1",
  authoritativeDomain: "commercial-license", syncMode: "push", secretRef: "env://FMCC_ATENDEVENDEIA_LICENSE_BINDINGS_FILE",
  mappingVersion: "atendevendeia.command.license.apply.v1" };
export function licenseUiFixture(): AtendeLicenseView {
  return {
    observedAt: uiNow,
    asOf: new Date(uiNow).toISOString(),
    deliveryTotals: { pending: 0, processing: 0, unknown: 0, delivered: 0, blocked: 0 },
    truncated: { mappings: false, decisions: false, commands: false },
    capabilities: { deliveryEnabled: true, verificationEnabled: true, workerEnabled: false, renewalInvoiceEnabled: false, cancellationEnabled:false, maxApplyAttempts: 3, maxReceiptAttempts: 12 },
    lifecycle:{bindings:[],cancellations:[],truncated:false},
    options: {
      plans: [
        { id: uiId(2), planCode: "BASIC_MONTHLY", name: "Oferta Básica", amountMinor: "19900", currency: "BRL", interval: "monthly", status: "active" },
        { id: uiId(3), planCode: "STANDARD_MONTHLY", name: "Oferta Standard", amountMinor: "29900", currency: "BRL", interval: "monthly", status: "active" },
      ],
      invoices: [{ id: uiId(6), customerId: uiId(9), customerReference: "Cliente de teste", subscriptionId: uiId(10),
        planCode: "BASIC_MONTHLY", amountMinor: "19900", currency: "BRL", status: "paid", periodEnd: "2027-01-01T12:00:00.000Z",
        provider: "asaas", gatewayAccountId: uiId(20), paymentStatus: "received", providerCustomerRef: "cus_test", decisionId: null }],
      sources: [{ id: uiId(5), name: "AtendeVendeIA · Licenças", origin: "https://atende.example.test" }], truncated: { plans: false, invoices: false, sources: false },
    },
    mappings: [{ id: uiId(4), plan_code: "BASIC_MONTHLY", local_plan_code: "BASIC", mapping_revision: 1, commercial_plan_revision: 1,
      catalog_version: uiCatalog.version, catalog_sha256: uiCatalog.sha256, amount_minor: "19900", currency: "BRL", interval: "monthly",
      source_ref: "approval/test-mapping", created_at: "2026-11-30T12:00:00.000Z" }],
    decisions: [], commands: [],
  };
}
export function uiDecision(): LicenseDecisionView {
  return { id: uiId(12), license_id: uiId(11), invoice_id: uiId(6), command_id: uiId(13),
    proof_state: "prepared", proof_outcome: null, proof_revision: 0, proof_claimed_at: null, verified_at: null, created_at: "2026-12-01T12:00:00.000Z",
    terms: { operationId: uiId(19), invoiceId: uiId(6), sourceId: uiId(5), mappingId: uiId(4),
      periodStart: "2026-12-01T12:00:00.000Z", periodEnd: "2027-01-01T12:00:00.000Z", providerCustomerRef: "cus_test",
      sourceRef: "approval/test-period", expectedProjectionSha256: null, adoptionReference: null, expectedRevision: 0,
      projectionStart: "2026-12-01T12:00:00.000Z", projectionEnd: "2027-01-01T12:00:00.000Z" } };
}
export function uiCommand(state = "pending"): LicenseCommandView {
  return { id: uiId(13), license_id: uiId(11), decision_id: uiId(12), invoice_id: uiId(6), revision: 1,
    body_sha256: "a".repeat(64), state, attempts: 0, receipt: null, current_projection: null,
    review_required: null, last_error: null, created_at: "2026-12-01T12:00:00.000Z", delivered_at: null, lease_until: null,
    apply_attempts: state === "pending" ? 0 : 1, readback_attempts: 0, next_apply_at: null, next_receipt_at: null,
    last_not_found_at: null, last_not_found_proof_revision: null,
    receiverHandoff: { scope: { command_tenant_id: "fm-org", command_product_id: uiId(1), command_source_id: uiId(5),
      command_customer_id: uiId(9), customer_binding_id: uiId(21), command_subscription_id: uiId(10), local_tenant_id: "tenant-ui" },
      licenseId: uiId(11), planBinding: { mapping_id: uiId(4), mapping_revision: 1, commercial_plan_code: "BASIC_MONTHLY",
        commercial_plan_revision: 1, local_plan_code: "BASIC", catalog_version: uiCatalog.version, catalog_sha256: uiCatalog.sha256 },
      expectedProjectionSha256: null, adoptionReference: null } };
}
