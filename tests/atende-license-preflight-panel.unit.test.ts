import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AtendeLicensePreflightPanel } from "@/app/dashboard/products/[productId]/billing/atende-license-preflight-panel";

type Props = React.ComponentProps<typeof AtendeLicensePreflightPanel>;
const productId = "11111111-1111-4111-8111-111111111111";
const subscriptionId = "22222222-2222-4222-8222-222222222222";
const invoiceId = "33333333-3333-4333-8333-333333333333";
const props: Props = {
  productId, error: null, report: null,
  candidates: { authority: "fmcc_billing_invoice_and_subscription", items: [{ subscriptionId, invoiceId, planCode: "BASIC", invoiceStatus: "paid", externalTenantId: "company-alpha" }], limit: 50, truncated: false },
};
function html(changes: Partial<Props> = {}) {
  return renderToStaticMarkup(React.createElement(AtendeLicensePreflightPanel, { ...props, ...changes }));
}
const report: NonNullable<Props["report"]> = {
  schema: "fmcc.atendevendeia-license-preflight.v1", verdict: "incomplete", diagnosticOnly: true,
  deliveryEligible: false, licenseGranted: false, financialSettlementVerified: false,
  scope: { productId, subscriptionId, invoiceId },
  binding: { customerId: "customer-alpha", bindingId: "binding-alpha", externalTenantId: "company-alpha" },
  checks: [
    { code: "payment_record", status: "observed" }, { code: "canonical_settlement", status: "not_proven" },
    { code: "customer_tenant_binding", status: "missing" }, { code: "commercial_plan", status: "inconsistent" },
  ],
};

describe("Atende C04 preflight operator presentation", () => {
  it("offers only a read-only GET from existing invoice/contract selectors", () => {
    const result = html({ selected: `${subscriptionId}.${invoiceId}` });
    expect(result).toContain(`action="/dashboard/products/${productId}/billing"`);
    expect(result).toContain('method="get"');
    expect(result).toContain('for="atende-license-invoice"');
    expect(result).toContain(`value="${subscriptionId}.${invoiceId}" selected=""`);
    expect(result).toContain("Verificar vínculos");
    expect(result).not.toContain('method="post"');
    expect(result).not.toContain("Ativar licença");
  });
  it("does not render an unavailable lookup as an empty or successful register", () => {
    expect(html({ candidates: null })).toContain("consulta de faturas está indisponível");
    expect(html({ candidates: null })).not.toContain("Nenhuma fatura deste produto");
    const empty = html({ candidates: { authority: "fmcc_billing_invoice_and_subscription", items: [], limit: 50, truncated: false } });
    expect(empty).toContain("Nenhuma fatura deste produto");
    expect(empty).not.toContain("Verificar vínculos");
  });
  it("distinguishes observed payment, missing records, inconsistent links and unproven settlement", () => {
    const result = html({ report });
    expect(result).toContain("Registro encontrado");
    expect(result).toContain("Registro ausente");
    expect(result).toContain("Divergência encontrada");
    expect(result).toContain("Não verificado nesta consulta");
    expect(result).toContain("Nenhuma licença foi concedida");
    expect(result).toContain("Os estados locais de pagamento não bastam");
    expect(result).not.toContain("Licença aprovada");
    expect(result).toContain("não altera nem substitui essa evidência");
    expect(result).not.toContain("Ainda faltam comprovações para entregar a licença");
    expect(result).toContain(`href="/dashboard/products/${productId}/billing/licenses"`);
    expect(result).not.toContain("/atende-license/status");
  });
  it("makes truncation and errors explicit without discarding them into an empty state", () => {
    const result = html({ candidates: { ...props.candidates!, truncated: true }, error: "Não foi possível comprovar este vínculo comercial." });
    expect(result).toContain("50 faturas mais recentes");
    expect(result).toContain("não representa todo o histórico");
    expect(result).toContain('role="alert"');
  });
  it("escapes stored labels and keeps divergence visible", () => {
    const result = html({ report: { ...report, verdict: "inconsistent", binding: { ...report.binding!, externalTenantId: "<script>alert(1)</script>" } } });
    expect(result).toContain("Há divergências no vínculo comercial");
    expect(result).not.toContain("<script>");
    expect(result).toContain("&lt;script&gt;");
  });
});
