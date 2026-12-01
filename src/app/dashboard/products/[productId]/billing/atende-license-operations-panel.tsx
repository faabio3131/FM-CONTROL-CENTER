'use client';

import { useState, type FormEvent } from 'react';
import { ATENDE_LICENSE_CATALOG_SHA256, ATENDE_LICENSE_CATALOG_VERSION } from '@/domain/billing/atende-license-catalog-reference';
import type { AtendeLicenseConsoleStatus, AtendeConsoleDeliveryState } from '@/domain/billing/atende-license-console';

export const atendeLicenseOperationLabels = {
  register_binding: 'Registrar vínculo de entrega',
  revoke_binding: 'Revogar vínculo de entrega',
  register_mapping: 'Registrar versão da oferta',
  register_contract: 'Registrar período contratado',
  observe_payment: 'Consultar liquidação do pagamento',
  prepare_first_grant: 'Preparar primeira licença paga',
  process_one: 'Enviar comando pendente',
  reconcile_receipt: 'Consultar recibo da entrega',
  retry_same_command: 'Recolocar o mesmo comando na fila',
} as const;
export type AtendeLicenseConsoleAction = keyof typeof atendeLicenseOperationLabels;
const actions = Object.keys(atendeLicenseOperationLabels) as AtendeLicenseConsoleAction[];
const deliveryLabels: Record<AtendeConsoleDeliveryState, string> = {
  pending: 'Pendente', leased: 'Em processamento', uncertain: 'Resultado incerto',
  applied: 'Entrega registrada', needs_attention: 'Revisão necessária',
};
const evidenceLabels = { settled_verified: 'Liquidação verificada', unpaid_verified: 'Pagamento não liquidado',
  reversed_verified: 'Reversão verificada', needs_attention: 'Verificação inconclusiva' } as const;
const pageLabels = { sources: 'fontes comerciais', subscriptions: 'assinaturas', invoices: 'faturas', plans: 'planos comerciais',
  bindings: 'vínculos de entrega', mappings: 'versões de oferta', contracts: 'períodos contratados', evidence: 'observações financeiras', outboxes: 'comandos de entrega' } as const;
const money = (amount: number) => new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(amount / 100);
const date = (value: string | null) => value === null ? 'Não registrado' : value.replace('T', ' ').replace('.000Z', ' UTC').replace('Z', ' UTC');
const invalidInput = (): never => { throw new Error('Confira os registros selecionados, as versões e a referência documental.'); };
function field(form: FormData, name: string): string {
  const value = form.get(name);
  return typeof value === 'string' && value.length > 0 ? value : invalidInput();
}
function revision(form: FormData, name: string): number {
  const text = field(form, name), value = Number(text);
  return /^[1-9][0-9]{0,9}$/.test(text) && Number.isSafeInteger(value) && value <= 2_147_483_647 ? value : invalidInput();
}
function sourceRef(form: FormData): string {
  const value = field(form, 'sourceRef');
  return /^[A-Za-z0-9][A-Za-z0-9_.:/-]{3,127}$/.test(value) ? value : invalidInput();
}
function utcStart(form: FormData): string {
  const value = field(form, 'periodStart');
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?$/.test(value)) return invalidInput();
  const parsed = new Date(value + 'Z');
  if (!Number.isFinite(parsed.getTime())) return invalidInput();
  const canonical = parsed.toISOString();
  if (canonical.slice(0, 16) !== value.slice(0, 16)) return invalidInput();
  return canonical;
}

/** Exact POST inputs are built only from the current server list. This is a UI
 * correctness check; authorization and financial validation remain server-side. */
export function buildAtendeLicenseConsoleInput(action: AtendeLicenseConsoleAction, form: FormData,
  status: AtendeLicenseConsoleStatus, observationId?: string): Record<string, unknown> {
  const selectedSource = () => status.sources.items.find(row => row.id === field(form, 'sourceId') && row.status !== 'disabled' && row.status !== 'unknown') ?? invalidInput();
  if (action === 'register_binding') {
    const source = selectedSource(), subscription = status.subscriptions.items.find(row => row.id === field(form, 'subscriptionId') && row.localTenantId !== null) ?? invalidInput();
    return { sourceId: source.id, subscriptionId: subscription.id, generation: revision(form, 'generation'), sourceRef: sourceRef(form) };
  }
  if (action === 'revoke_binding') {
    const binding = status.bindings.items.find(row => `${row.id}:${row.generation}` === field(form, 'bindingSelection') && row.status === 'active') ?? invalidInput();
    return { writeBindingId: binding.id, expectedGeneration: binding.generation, sourceRef: sourceRef(form) };
  }
  if (action === 'register_mapping') {
    const source = selectedSource(), plan = status.plans.items.find(row => row.commercialPlanCode === field(form, 'commercialPlanCode') && row.status === 'active') ?? invalidInput();
    const planCode = field(form, 'planCode');
    if (!['BASIC', 'STANDARD', 'PRO', 'PREMIUM'].includes(planCode)) return invalidInput();
    return { sourceId: source.id, commercialPlanCode: plan.commercialPlanCode, mappingRevision: revision(form, 'mappingRevision'),
      offerRevision: revision(form, 'offerRevision'), planCode, catalogVersion: ATENDE_LICENSE_CATALOG_VERSION,
      catalogSha256: ATENDE_LICENSE_CATALOG_SHA256, sourceRef: sourceRef(form) };
  }
  if (action === 'register_contract') {
    const invoice = status.invoices.items.find(row => row.id === field(form, 'invoiceId')) ?? invalidInput();
    const binding = status.bindings.items.find(row => row.id === field(form, 'writeBindingId') && row.subscriptionId === invoice.subscriptionId && row.status === 'active') ?? invalidInput();
    const mapping = status.mappings.items.find(row => row.id === field(form, 'mappingId') && row.sourceId === binding.sourceId && row.commercialPlanCode === invoice.planCode) ?? invalidInput();
    const periodStart = utcStart(form);
    if (!invoice.periodEnd || periodStart >= invoice.periodEnd) return invalidInput();
    return { invoiceId: invoice.id, writeBindingId: binding.id, mappingId: mapping.id, periodStart, periodEnd: invoice.periodEnd, sourceRef: sourceRef(form) };
  }
  if (action === 'observe_payment' || action === 'prepare_first_grant') {
    const contract = status.contracts.items.find(row => row.id === field(form, 'contractId')) ?? invalidInput();
    if (action === 'prepare_first_grant') return { contractId: contract.id };
    if (!observationId || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(observationId)) return invalidInput();
    return { contractId: contract.id, observationId };
  }
  if (action === 'process_one' || action === 'reconcile_receipt' || action === 'retry_same_command') {
    const outbox = status.outboxes.items.find(row => row.id === field(form, 'outboxId')) ?? invalidInput();
    if (action === 'process_one' && outbox.state !== 'pending' || action === 'retry_same_command' &&
        (outbox.state !== 'uncertain' || outbox.lastError !== 'receipt_not_found' || outbox.receipt.kind !== 'not_observed')) return invalidInput();
    return { outboxId: outbox.id };
  }
  return invalidInput();
}

function validStatus(value: unknown, productId: string): value is AtendeLicenseConsoleStatus {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const data = value as AtendeLicenseConsoleStatus;
  return data.schema === 'fmcc.atendevendeia-license-console.v1' && data.productId === productId &&
    typeof data.asOf === 'string' && typeof data.productActive === 'boolean' &&
    !!data.availability && ['operationsEnabled', 'paymentReadbackEnabled', 'deliveryEnabled'].every(key => typeof data.availability[key as keyof typeof data.availability] === 'boolean') &&
    !!data.deliveryTotals && (Object.keys(deliveryLabels) as AtendeConsoleDeliveryState[]).every(key => Number.isSafeInteger(data.deliveryTotals[key]) && data.deliveryTotals[key] >= 0) &&
    Object.keys(pageLabels).every(key => {
      const page = data[key as keyof typeof pageLabels];
      return page && page.limit === 50 && typeof page.truncated === 'boolean' && Array.isArray(page.items) && page.items.length <= 50;
    });
}

export function AtendeLicenseOperationsPanel({ productId, initialStatus = null }: {
  productId: string; initialStatus?: AtendeLicenseConsoleStatus | null;
}) {
  const [status, setStatus] = useState<AtendeLicenseConsoleStatus | null>(initialStatus);
  const [action, setAction] = useState<AtendeLicenseConsoleAction>('register_binding');
  const [invoiceId, setInvoiceId] = useState('');
  const [bindingId, setBindingId] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [failure, setFailure] = useState(false);
  const endpoint = `/api/billing/products/${encodeURIComponent(productId)}/atende-license`;
  const invoice = status?.invoices.items.find(row => row.id === invoiceId);
  const binding = status?.bindings.items.find(row => row.id === bindingId && row.status === 'active');
  const disabled = busy || !status || !status.productActive || !status.availability.operationsEnabled;
  const needsDelivery = ['register_binding', 'process_one', 'reconcile_receipt'].includes(action);
  const unavailable = disabled || needsDelivery && !status?.availability.deliveryEnabled || action === 'observe_payment' && !status?.availability.paymentReadbackEnabled;
  const needsReference = ['register_binding', 'revoke_binding', 'register_mapping', 'register_contract'].includes(action);

  async function loadStatus() {
    const response = await fetch(endpoint + '/status', { method: 'GET', credentials: 'same-origin', cache: 'no-store' });
    if (!response.ok) throw new Error('STATUS_UNAVAILABLE');
    const next: unknown = await response.json();
    if (!validStatus(next, productId)) throw new Error('STATUS_INVALID');
    setStatus(next); setInvoiceId(''); setBindingId('');
  }
  async function refresh() {
    if (busy) return;
    setBusy(true); setMessage(''); setFailure(false); setPassword('');
    try { await loadStatus(); }
    catch { setStatus(null); setFailure(true); setMessage('A consulta está indisponível. Atualize novamente quando o acesso estiver restabelecido.'); }
    finally { setBusy(false); }
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (unavailable || !status || !password.trim()) return;
    let input: Record<string, unknown>;
    try { input = buildAtendeLicenseConsoleInput(action, new FormData(event.currentTarget), status,
      action === 'observe_payment' ? crypto.randomUUID() : undefined); }
    catch { setFailure(true); setMessage('Confira os registros selecionados, as versões e a referência documental.'); setPassword(''); return; }
    const submittedPassword = password;
    setBusy(true); setPassword(''); setMessage(''); setFailure(false);
    try {
      const response = await fetch(endpoint, { method: 'POST', credentials: 'same-origin', cache: 'no-store',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action, password: submittedPassword, input }) });
      if (!response.ok) {
        setFailure(true);
        setMessage(response.status === 503 ? 'O resultado desta operação não foi confirmado. Atualize a consulta e confira o recibo antes de repetir uma entrega.' : response.status === 409
          ? 'Os registros mudaram ou apresentam conflito. Atualize a consulta antes de prosseguir.'
          : 'A operação não foi autorizada. Confira a senha, a seleção e os vínculos comerciais.');
        return;
      }
      setMessage('Solicitação processada. Consulte o estado da fila e a evidência registrada abaixo.');
      try { await loadStatus(); }
      catch { setStatus(null); setFailure(true); setMessage('A solicitação foi processada, mas a consulta seguinte está indisponível. Atualize antes de decidir uma nova operação.'); }
    } catch {
      setFailure(true); setMessage('O resultado da solicitação não foi confirmado. Atualize a consulta e confira o recibo antes de repetir uma entrega.');
    } finally { setPassword(''); setBusy(false); }
  }

  return <section className="executive-section" aria-labelledby="atende-license-operations-title">
    <div className="section-heading">
      <div><span className="eyebrow">AtendeVendeIA · Entrega comercial</span><h2 id="atende-license-operations-title">Licença paga e acompanhamento da entrega</h2></div>
      <p>Este fluxo prepara a primeira licença paga para uma empresa que ainda não possui assinatura local. Cada ação confere novamente os vínculos e as evidências.</p>
    </div>
    <div className="panel">
      <button className="button" type="button" disabled={busy} onClick={() => { void refresh(); }}>{busy ? 'Consultando…' : 'Atualizar consulta de licenças'}</button>
      {status ? <p>Consulta registrada em {date(status.asOf)}.</p> : <p role="status">A consulta de licenças está indisponível. Nenhuma ausência ou entrega foi presumida.</p>}
      {status && !status.availability.operationsEnabled ? <p>Operações indisponíveis neste ambiente. Os registros podem ser consultados.</p> : null}
      {status && !status.productActive ? <p>O produto está inativo. As operações permanecem indisponíveis.</p> : null}
      {message ? <p role={failure ? 'alert' : 'status'}>{message}</p> : null}
    </div>
    {status ? <>
      <div className="foundation-grid" aria-label="Totais da fila de entrega">
        {(Object.keys(deliveryLabels) as AtendeConsoleDeliveryState[]).map(state => <article key={state}>
          <strong>{deliveryLabels[state]}</strong><span>{status.deliveryTotals[state]}</span>
        </article>)}
      </div>
      <p>Os totais abrangem a fila deste produto. As listas abaixo mostram até 50 registros por categoria; uma lista vazia descreve somente o cadastro consultado.</p>
      {(Object.keys(pageLabels) as (keyof typeof pageLabels)[]).filter(key => status[key].truncated).map(key =>
        <p key={key} role="status">A lista de {pageLabels[key]} foi limitada aos 50 registros mais recentes. O restante do histórico não está nesta seleção.</p>)}

      <div className="panel">
        <h3>Operação selecionada</h3>
        <form action={endpoint} method="post" onSubmit={event => { void submit(event); }}>
          <div className="product-create-form">
            <label htmlFor="atende-c04-operation">Operação
              <select id="atende-c04-operation" value={action} disabled={busy} onChange={event => {
                setAction(event.target.value as AtendeLicenseConsoleAction); setInvoiceId(''); setBindingId(''); setPassword(''); setMessage(''); setFailure(false);
              }}>{actions.map(value => <option key={value} value={value}>{atendeLicenseOperationLabels[value]}</option>)}</select>
            </label>
          </div>
          <fieldset disabled={unavailable} key={action} className="product-create-form">
            <legend>{atendeLicenseOperationLabels[action]}</legend>
            {action === 'register_binding' || action === 'register_mapping' ? <label htmlFor="atende-c04-source">Fonte comercial cadastrada
              <select id="atende-c04-source" name="sourceId" required defaultValue=""><option value="" disabled>Selecione uma fonte</option>
                {status.sources.items.map(row => <option key={row.id} value={row.id} disabled={row.status === 'disabled' || row.status === 'unknown'}>{row.id}</option>)}</select>
            </label> : null}
            {action === 'register_binding' ? <>
              <label htmlFor="atende-c04-subscription">Assinatura comercial
                <select id="atende-c04-subscription" name="subscriptionId" required defaultValue=""><option value="" disabled>Selecione uma assinatura</option>
                  {status.subscriptions.items.map(row => <option key={row.id} value={row.id} disabled={row.localTenantId === null}>{row.planCode} · {row.localTenantId ?? 'Sem empresa vinculada'} · {row.id}</option>)}</select>
              </label>
              <label htmlFor="atende-c04-generation">Geração autorizada do vínculo<input id="atende-c04-generation" name="generation" type="number" min="1" max="2147483647" step="1" required /></label>
              <p>A primeira geração é 1. Uma geração posterior exige a revogação da anterior e a configuração administrativa correspondente no SaaS.</p>
            </> : null}
            {action === 'revoke_binding' ? <>
              <label htmlFor="atende-c04-revoke">Vínculo ativo a revogar
                <select id="atende-c04-revoke" name="bindingSelection" defaultValue="" required><option value="" disabled>Selecione um vínculo</option>
                  {status.bindings.items.filter(row => row.status === 'active').map(row => <option key={`${row.id}:${row.generation}`} value={`${row.id}:${row.generation}`}>{row.localTenantId} · geração {row.generation} · {row.id}</option>)}</select>
              </label>
              <p>A revogação interrompe novas entregas por esse vínculo. Direitos já aplicados permanecem no histórico e exigem seu fluxo comercial próprio para alteração.</p>
            </> : null}
            {action === 'register_mapping' ? <>
              <label htmlFor="atende-c04-commercial-plan">Oferta comercial cadastrada
                <select id="atende-c04-commercial-plan" name="commercialPlanCode" required defaultValue=""><option value="" disabled>Selecione uma oferta</option>
                  {status.plans.items.map(row => <option key={row.id} value={row.commercialPlanCode} disabled={row.status !== 'active'}>{row.commercialPlanCode} · {money(row.amountMinor)} · {row.billingInterval === 'monthly' ? 'Mensal' : 'Anual'}</option>)}</select>
              </label>
              <label htmlFor="atende-c04-mapping-revision">Revisão do vínculo da oferta<input id="atende-c04-mapping-revision" name="mappingRevision" type="number" min="1" max="2147483647" step="1" required /></label>
              <label htmlFor="atende-c04-offer-revision">Revisão comercial aprovada<input id="atende-c04-offer-revision" name="offerRevision" type="number" min="1" max="2147483647" step="1" required /></label>
              <label htmlFor="atende-c04-native-plan">Plano contratado no AtendeVendeIA<select id="atende-c04-native-plan" name="planCode" required defaultValue=""><option value="" disabled>Selecione o plano aprovado</option>
                {['BASIC', 'STANDARD', 'PRO', 'PREMIUM'].map(code => <option key={code} value={code}>{code}</option>)}</select></label>
              <p>O preço vem da oferta selecionada. O conjunto de direitos fica vinculado ao catálogo publicado {ATENDE_LICENSE_CATALOG_VERSION}.</p>
            </> : null}
            {action === 'register_contract' ? <>
              <label htmlFor="atende-c04-invoice">Fatura do período contratado
                <select id="atende-c04-invoice" name="invoiceId" value={invoiceId} onChange={event => { setInvoiceId(event.target.value); setBindingId(''); }} required>
                  <option value="" disabled>Selecione uma fatura</option>{status.invoices.items.map(row => <option key={row.id} value={row.id} disabled={!row.periodEnd}>{row.planCode} · {money(row.amountMinor)} · {row.id}{!row.periodEnd ? ' · Sem fim contratado' : ''}</option>)}
                </select>
              </label>
              <label htmlFor="atende-c04-contract-binding">Vínculo de entrega da assinatura
                <select id="atende-c04-contract-binding" name="writeBindingId" value={bindingId} onChange={event => setBindingId(event.target.value)} required disabled={!invoice}>
                  <option value="" disabled>Selecione o vínculo</option>{status.bindings.items.filter(row => row.status === 'active' && row.subscriptionId === invoice?.subscriptionId)
                    .map(row => <option key={`${row.id}:${row.generation}`} value={row.id}>{row.localTenantId} · geração {row.generation} · {row.id}</option>)}
                </select>
              </label>
              <label htmlFor="atende-c04-contract-mapping">Versão imutável da oferta
                <select id="atende-c04-contract-mapping" name="mappingId" key={`${invoiceId}:${bindingId}`} defaultValue="" required disabled={!binding}>
                  <option value="" disabled>Selecione a versão</option>{status.mappings.items.filter(row => row.sourceId === binding?.sourceId && row.commercialPlanCode === invoice?.planCode)
                    .map(row => <option key={row.id} value={row.id}>{row.commercialPlanCode} · revisão {row.mappingRevision} · {row.planCode}</option>)}
                </select>
              </label>
              <label htmlFor="atende-c04-period-start">Início contratado (UTC)<input id="atende-c04-period-start" name="periodStart" type="datetime-local" step="0.001" required /></label>
              <label htmlFor="atende-c04-period-end">Fim registrado na fatura (UTC)<input id="atende-c04-period-end" value={invoice?.periodEnd ? date(invoice.periodEnd) : ''} readOnly /></label>
              <p>Informe o início que consta no documento aprovado. A criação da fatura e a data do pagamento não definem esse início.</p>
            </> : null}
            {action === 'observe_payment' || action === 'prepare_first_grant' ? <label htmlFor="atende-c04-contract">Período contratado registrado
              <select id="atende-c04-contract" name="contractId" required defaultValue=""><option value="" disabled>Selecione um contrato</option>
                {status.contracts.items.map(row => <option key={row.id} value={row.id}>{row.id} · até {date(row.periodEnd)}</option>)}</select>
            </label> : null}
            {action === 'observe_payment' ? <p>A consulta autenticada confere a cobrança no provedor. Uma verificação inconclusiva não comprova liquidação.</p> : null}
            {action === 'prepare_first_grant' ? <p>Prepara um comando durável após conferir o contrato e a liquidação. A aplicação no SaaS depende da entrega e de seu recibo autenticado.</p> : null}
            {action === 'process_one' || action === 'reconcile_receipt' || action === 'retry_same_command' ? <>
              <label htmlFor="atende-c04-outbox">Comando de entrega
                <select id="atende-c04-outbox" name="outboxId" required defaultValue=""><option value="" disabled>Selecione um comando</option>
                  {status.outboxes.items.filter(row => action === 'process_one' ? row.state === 'pending' : action === 'retry_same_command'
                    ? row.state === 'uncertain' && row.lastError === 'receipt_not_found' && row.receipt.kind === 'not_observed' : true)
                    .map(row => <option key={row.id} value={row.id}>{deliveryLabels[row.state]} · {row.commandId}</option>)}</select>
              </label>
              <p>{action === 'retry_same_command' ? 'A consulta anterior não encontrou o recibo. Esta ação recoloca somente o mesmo comando na fila após nova validação; preserva sua identidade e seus dados.'
                : action === 'reconcile_receipt' ? 'Consulta o recibo do comando selecionado. Um recibo ausente ainda permite que uma tentativa anterior esteja em trânsito.'
                : 'Envia somente o comando pendente selecionado. Resultado incerto exige consulta do recibo antes de decidir outra tentativa.'}</p>
            </> : null}
            {needsReference ? <label htmlFor="atende-c04-reference">Referência do documento aprovado
              <input id="atende-c04-reference" name="sourceRef" minLength={4} maxLength={128} required />
              <small>Use uma referência documental rastreável. O registro conserva essa origem.</small>
            </label> : null}
            <label htmlFor="atende-c04-password">Senha administrativa para esta operação
              <input id="atende-c04-password" name="password" type="password" autoComplete="current-password" value={password} onChange={event => setPassword(event.target.value)} required />
            </label>
            <button className="button" type="submit" disabled={unavailable || !password.trim()}>{busy ? 'Aguardando confirmação…' : 'Executar operação selecionada'}</button>
          </fieldset>
          {needsDelivery && !status.availability.deliveryEnabled ? <p>A comunicação de licenças está indisponível neste ambiente.</p> : null}
          {action === 'observe_payment' && !status.availability.paymentReadbackEnabled ? <p>A consulta de liquidação está indisponível neste ambiente.</p> : null}
        </form>
      </div>

      <div className="panel">
        <h3>Última observação financeira por contrato</h3>
        {status.evidence.items.length === 0 ? <p>Nenhuma observação financeira foi localizada nesta consulta.</p> : <div className="foundation-grid">
          {status.evidence.items.map(row => <article key={row.id}><strong>{row.state === 'observing' ? 'Consulta em andamento' : evidenceLabels[row.outcome]}</strong>
            <span>Contrato {row.contractId}</span><span>Observada em {date(row.observedAt)}</span>
            <span>{row.state === 'observing' ? 'Sem resultado registrado.' : row.freshAtSnapshot ? `Observação dentro do prazo até ${date(row.expiresAt)}.` : 'Observação fora do prazo desta consulta.'}</span>
          </article>)}
        </div>}
        <p>A observação financeira e o estado de entrega são informações distintas. Cada preparação e envio revalida a evidência atual.</p>
      </div>
      <div className="panel">
        <h3>Entrega e recibo histórico</h3>
        {status.outboxes.items.length === 0 ? <p>Nenhum comando de entrega foi localizado nesta consulta.</p> : <div className="foundation-grid">
          {status.outboxes.items.map(row => <article key={row.id}><strong>{deliveryLabels[row.state]}</strong><span>Comando {row.commandId}</span>
            <span>Contrato {row.contractId}</span><span>{row.attempts} tentativa(s) · atualização {date(row.updatedAt)}</span>
            <span>{row.receipt.kind === 'historical_ack' ? `Aplicação histórica reconhecida em ${date(row.receipt.appliedAt)}.`
              : row.receipt.kind === 'invalid' ? 'O recibo registrado exige revisão de integridade.' : 'Recibo de aplicação ainda não comprovado.'}</span>
            {row.lastError ? <span>{row.lastError === 'receipt_not_found' ? 'A consulta ainda não encontrou o recibo.' : 'Há uma condição registrada que exige acompanhamento.'}</span> : null}
          </article>)}
        </div>}
        <p>A vigência atual do direito não é comprovada por esta consulta local. O recibo preserva a aplicação histórica; mudanças financeiras, expiração e alterações posteriores precisam de sua verificação própria.</p>
      </div>
    </> : null}
  </section>;
}
