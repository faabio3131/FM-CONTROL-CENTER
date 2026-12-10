import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { RenewalInvoicePanel, readRenewalInvoiceResult, renewalCandidates, renewalRequest } from "../src/app/dashboard/products/[productId]/billing/licenses/renewal-invoice-panel";
import { licenseUiFixture, uiCommand, uiDecision, uiId } from "./support/atende-license-ui-fixture";

function fixture() {
  const view = licenseUiFixture();
  view.capabilities.renewalInvoiceEnabled = true;
  const hash = "a".repeat(64);
  view.commands = [{ ...uiCommand("delivered"),
    receipt: { revision: 1, applied_at: view.asOf, projection_sha256: hash },
    current_projection: { revision: 1, projection_sha256: hash, integrity: "CONSISTENT" } }];
  view.decisions = [{ ...uiDecision(), proof_state: "verified", proof_outcome: "settled_verified" }];
  return view;
}

describe("C06 administrative renewal invoice", () => {
  it("selects the confirmed predecessor and does not infer period or price", () => {
    const view = fixture(), candidates = renewalCandidates(view);
    expect(candidates).toEqual([{ commandId: uiId(13), subscriptionId: uiId(10),
      externalTenantId: "tenant-ui", planCode: "BASIC_MONTHLY", amountMinor: "19900", currency: "BRL",
      expectedRevision: 1, periodStart: view.decisions[0].terms.projectionEnd }]);
    const operation = { candidate: candidates[0], periodEnd: "2027-02-01T12:00:00.000Z", approvalReference: "approval/renewal", key: uiId(99) };
    expect(renewalRequest(operation)).toEqual({ externalTenantId: "tenant-ui", planCode: "BASIC_MONTHLY",
      renewal: { expectedRevision: 1, periodStart: "2027-01-01T12:00:00.000Z",
        periodEnd: operation.periodEnd, approvalReference: operation.approvalReference } });
  });
  it("fails closed on incomplete history, unknown successor, divergence or mismatched offer", () => {
    const mutations: ((view: ReturnType<typeof fixture>) => void)[] = [
      v => { v.truncated.commands = true; },
      v => { v.truncated.decisions = true; },
      v => { v.options.truncated.plans = true; },
      v => { v.commands[0].review_required = "canonical_changed"; },
      v => { v.commands[0].current_projection!.projection_sha256 = "b".repeat(64); },
      v => { v.commands.push({ ...uiCommand("unknown"), id: uiId(99), revision: 2 }); },
      v => { v.decisions.push({ ...uiDecision(), id: uiId(99), terms: { ...uiDecision().terms, expectedRevision: 1 } }); },
      v => { v.decisions[0].proof_outcome = "reversed_verified"; },
      v => { v.options.plans[0].amountMinor = "20000"; },
    ];
    for (const mutate of mutations) { const view = fixture(); mutate(view); expect(renewalCandidates(view)).toEqual([]); }
  });
  it("never confirms a response belonging to another subscription, plan or amount", () => {
    const candidate = renewalCandidates(fixture())[0];
    const result = { productId: uiId(1), externalTenantId: "tenant-ui", subscriptionId: uiId(10),
      planCode: "BASIC_MONTHLY", amountMinor: 19900, currency: "BRL", invoiceId: uiId(44),
      idempotentReplay: false, invoiceStatus: "pending" };
    expect(readRenewalInvoiceResult(result, uiId(1), candidate)).toEqual({ invoiceId: uiId(44), idempotentReplay: false });
    for (const change of [{ subscriptionId: uiId(20) }, { externalTenantId: "other" }, { amountMinor: 0 },
      { planCode: "OTHER" }, { invoiceStatus: "paid" }, { invoiceId: "-".repeat(36) }])
      expect(() => readRenewalInvoiceResult({ ...result, ...change }, uiId(1), candidate)).toThrow("renewal_unconfirmed");
  });
  it("does not expose a mutation form to read-only sessions or disabled capabilities", () => {
    const view = fixture();
    const render = (canWrite: boolean) => renderToStaticMarkup(createElement(RenewalInvoicePanel,
      { productId: uiId(1), view, canWrite, locked: false, onRefresh: async () => {} }));
    expect(render(false)).not.toContain("Revisar fatura de renovação");
    expect(render(true)).toContain("Revisar fatura de renovação");
    view.capabilities.renewalInvoiceEnabled = false;
    expect(render(true)).not.toContain("Revisar fatura de renovação");
  });
});
