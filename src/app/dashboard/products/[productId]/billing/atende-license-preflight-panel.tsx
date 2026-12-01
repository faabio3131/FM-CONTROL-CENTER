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
  immutable_plan_mapping: { title: "Direito contratado", description: "A versão imutável que relaciona a oferta ao plano é verificada no controle de licenças." },
  contract_period_start: { title: "Vigência contratada", description: "O início e o fim do direito são verificados no controle de licenças; a criação da fatura não define esse período." },
  canonical_settlement: { title: "Liquidação comprovada", description: "Exige evidência financeira autenticada, atual e vinculada à cobrança. Os estados locais de pagamento não bastam." },
  saas_tenant_ownership: { title: "Identidade da empresa no SaaS", description: "Um identificador cadastrado ou uma leitura da assinatura não autoriza concessão de direitos." },
  c04_write_binding: { title: "Autorização de entrega", description: "A conexão de leitura não concede permissão para aplicar uma licença." },
};
const statuses = {
  observed: "Registro encontrado",
  missing: "Registro ausente",
  inconsistent: "Divergência encontrada",
  not_proven: "Não verificado nesta consulta",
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
      <div><span className="eyebrow">AtendeVendeIA · Cadastros comerciais</span>
        <h2 id="atende-license-preflight-title">Conferência de cadastros comerciais</h2></div>
      <p>Confira os vínculos entre fatura, assinatura, cliente, produto e conta de recebimento.</p>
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
      <p>Esta conferência verifica os cadastros comerciais. As provas adicionais e o resultado da entrega são consultados no controle nativo de licenças.</p>
      <Link className="button" href={`/dashboard/products/${productId}/billing/licenses`}>Abrir controle de licenças</Link>
      <Link className="button" href="/dashboard/subscriptions">Consultar assinaturas</Link>
    </div>
    {report ? <div className="panel" aria-label="Resultado da conferência de licença">
      <h3>{report.verdict === "inconsistent" ? "Há divergências no vínculo comercial" : "Cadastros consultados; entrega exige suas próprias verificações"}</h3>
      <p role="status">Diagnóstico concluído. Nenhuma licença foi concedida.</p>
      <p>Os itens não verificados ficam fora desta consulta de cadastros. Eles podem ter evidência no controle de licenças; este diagnóstico não altera nem substitui essa evidência.</p>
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
