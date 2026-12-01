import Link from "next/link";
import type { AtendeLicensePreflightService } from "@/application/billing/atende-license-preflight-service";

type Report = Awaited<ReturnType<AtendeLicensePreflightService["inspect"]>>;
type Candidates = Awaited<ReturnType<AtendeLicensePreflightService["listCandidates"]>>;

const labels: Record<string, { title: string; description: string }> = {
  native_product: { title: "Produto AtendeVendeIA", description: "Verifica se o produto é nativo e está ativo no cadastro desta organização." },
  commercial_customer: { title: "Cliente comercial", description: "Verifica se o cliente pertence à organização responsável pela assinatura." },
  commercial_subscription: { title: "Assinatura comercial", description: "Confere o vínculo da assinatura com o mesmo produto e cliente." },
  customer_tenant_binding: { title: "Vínculo com a empresa", description: "Confere a correspondência cadastrada entre cliente comercial e empresa do SaaS." },
  commercial_plan: { title: "Plano comercial", description: "Verifica se o plano financeiro está ativo no cadastro do produto." },
  commercial_invoice: { title: "Fatura da assinatura", description: "Confere a fatura com a assinatura, o produto e o cliente selecionados." },
  payment_gateway: { title: "Conta de recebimento", description: "Confere a conta registrada na própria fatura, preservando o histórico da cobrança." },
  payment_record: { title: "Registro de pagamento", description: "Registro local da fatura. Sua existência não comprova liquidação." },
  immutable_plan_mapping: { title: "Direito contratado", description: "Falta comprovar a versão imutável que relaciona a oferta ao plano do AtendeVendeIA." },
  contract_period_start: { title: "Vigência contratada", description: "Falta comprovar o início e o fim do direito; a data de criação da fatura não define esse período." },
  canonical_settlement: { title: "Liquidação comprovada", description: "Exige evidência financeira autenticada, atual e vinculada à cobrança. Os estados locais de pagamento não bastam." },
  saas_tenant_ownership: { title: "Identidade da empresa no SaaS", description: "Um identificador cadastrado ou uma leitura da assinatura não autoriza concessão de direitos." },
  c04_write_binding: { title: "Autorização de entrega", description: "A conexão de leitura não concede permissão para aplicar uma licença." },
};
const statuses = {
  observed: "Registro encontrado",
  missing: "Registro ausente",
  inconsistent: "Divergência encontrada",
  not_proven: "Ainda não comprovado",
} as const;

export function AtendeLicensePreflightPanel({ productId, candidates, report, error, selected }: {
  productId: string;
  candidates: Candidates | null;
  report: Report | null;
  error: string | null;
  selected?: string;
}) {
  return <section className="executive-section" aria-labelledby="atende-license-preflight-title">
    <div className="section-heading">
      <div><span className="eyebrow">AtendeVendeIA · Preparação comercial</span>
        <h2 id="atende-license-preflight-title">Conferência para entrega da licença</h2></div>
      <p>Consulte os vínculos comerciais e veja quais comprovações ainda faltam para entregar o direito contratado.</p>
    </div>
    <div className="panel">
      {candidates === null ? <p role="status">A consulta de faturas está indisponível. Nenhum vínculo foi considerado comprovado.</p>
        : candidates.items.length === 0 ? <p>Nenhuma fatura deste produto foi localizada no cadastro consultado.</p>
        : <form action={`/dashboard/products/${productId}/billing`} method="get">
          <label htmlFor="atende-license-invoice">Fatura e assinatura</label>
          <select id="atende-license-invoice" name="c04Selection" defaultValue={selected ?? ""} required>
            <option value="" disabled>Selecione uma fatura cadastrada</option>
            {candidates.items.map(item => <option key={item.invoiceId} value={`${item.subscriptionId}.${item.invoiceId}`}>
              {item.planCode} · Fatura {item.invoiceId} · Empresa {item.externalTenantId ?? "sem vínculo"}
            </option>)}
          </select>
          <button className="button" type="submit">Verificar vínculos</button>
        </form>}
      {candidates?.truncated ? <p>Exibidas as 50 faturas mais recentes. Esta seleção não representa todo o histórico do produto.</p> : null}
      {error ? <p role="alert">{error}</p> : null}
      <p>A conferência consulta os cadastros do Command. A entrega da licença permanece indisponível enquanto faltarem os vínculos e as comprovações necessários.</p>
      <Link className="button" href="/dashboard/subscriptions">Consultar assinaturas</Link>
    </div>
    {report ? <div className="panel" aria-label="Resultado da conferência de licença">
      <h3>{report.verdict === "inconsistent" ? "Há divergências no vínculo comercial" : "Ainda faltam comprovações para entregar a licença"}</h3>
      <p role="status">Diagnóstico concluído. Nenhuma licença foi concedida.</p>
      <div className="foundation-grid">
        {report.checks.map(check => <article key={check.code}>
          <strong>{labels[check.code]?.title ?? "Verificação adicional"}</strong>
          <span>{statuses[check.status]}</span>
          <p>{labels[check.code]?.description ?? "A comprovação precisa ser consultada na autoridade responsável."}</p>
        </article>)}
      </div>
      {report.binding ? <p>Empresa vinculada no cadastro: <strong>{report.binding.externalTenantId}</strong>.
        A existência desse vínculo não comprova autorização de escrita no SaaS.</p> : null}
    </div> : null}
  </section>;
}
