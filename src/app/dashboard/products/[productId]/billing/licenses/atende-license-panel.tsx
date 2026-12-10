"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import type { AtendePrepareInput } from "@/domain/billing/atende-native-license";
import type { CommandLicensePlanCode } from "@/domain/integration/atendevendeia-license-contract";
import {
  canVerify, commandActions, dateLabel, deliveryLabels, failureMessage, integrityLabels, licenseOrigin, moneyLabel,
  proofLabels, proofOutcomeLabels, readActionResult, readAtendeLicenseView, utcInput, type AtendeLicenseView, type LicenseAction,
} from "./license-view";
import styles from "./licenses.module.css";
import { RenewalInvoicePanel } from "./renewal-invoice-panel";
import { CancellationPanel } from "./cancellation-panel";
import { SuspensionPanel } from "./suspension-panel";
import { MigrationPanel } from "./migration-panel";
import { RestorationPanel } from "./restoration-panel";
import { LifecycleJobsPanel } from "./lifecycle-jobs-panel";

type SourceAction = { action: "register_source"; name: string; origin: string };
type Review = { request: LicenseAction | SourceAction; title: string; details: { label: string; value: string }[]; attempted: boolean };
type Feedback = { tone: "success" | "error" | "info"; text: string };
export interface AtendeLicensePanelProps {
  productId: string; canWrite: boolean; initialView: AtendeLicenseView | null;
  catalog: { version: string; sha256: string; plans: readonly CommandLicensePlanCode[] };
  sourceContract: { sourceType: string; authoritativeDomain: string; syncMode: "push"; secretRef: string; mappingVersion: string };
}
const asRecord = (value: unknown): Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value)
  ? value as Record<string, unknown> : {};
const actionLabels = { register_source: "Cadastrar fonte de licença", publish_mapping: "Publicar vínculo", prepare: "Aprovar preparação",
  verify_and_queue: "Verificar pagamento e admitir entrega", dispatch: "Entregar licença", reconcile: "Consultar recibo", retry_exact: "Confirmar recuperação da mesma entrega", fence_suspension:"Confirmar retirada remota definitiva",fence_migration:"Confirmar retirada remota da migração",fence_restoration:"Confirmar retirada remota da transição financeira" };

export function AtendeLicensePanel({ productId, canWrite, initialView, catalog, sourceContract }: AtendeLicensePanelProps) {
  const [view, setView] = useState(initialView), [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<Feedback | null>(null), [review, setReview] = useState<Review | null>(null);
  const [password, setPassword] = useState(""), [recoveryInput, setRecoveryInput] = useState<AtendePrepareInput | null>(null);
  const [sourceName, setSourceName] = useState(""), [sourceOrigin, setSourceOrigin] = useState("");
  const [plan, setPlan] = useState(""), [localPlan, setLocalPlan] = useState<CommandLicensePlanCode | "">("");
  const [mappingApproval, setMappingApproval] = useState("");
  const [invoiceId, setInvoiceId] = useState(""), [mappingId, setMappingId] = useState(""), [sourceId, setSourceId] = useState("");
  const [periodStart, setPeriodStart] = useState(""), [periodEnd, setPeriodEnd] = useState("");
  const [termsApproval, setTermsApproval] = useState("");
  const [renew, setRenew] = useState(false);
  const [adopt, setAdopt] = useState(false), [adoptionId, setAdoptionId] = useState("");
  const [adoptionVersion, setAdoptionVersion] = useState(""), [projectionHash, setProjectionHash] = useState("");
  const reviewHeading = useRef<HTMLHeadingElement>(null), inFlight = useRef(false);
  const endpoint = `/api/billing/products/${encodeURIComponent(productId)}/atende-licenses`;
  const locked = busy || review !== null;
  const invoice = view?.options.invoices.find(i => i.id === invoiceId);
  const payer = invoice?.providerCustomerRef ?? "";
  const invoiceMappings = view?.mappings.filter(m => m.plan_code === invoice?.planCode &&
    m.amount_minor === invoice.amountMinor && m.currency === invoice.currency) ?? [];
  const unboundPlans = view?.options.plans.filter(p => p.status === "active" && !view.mappings.some(m => m.plan_code === p.planCode)) ?? [];

  useEffect(() => { if (review) reviewHeading.current?.focus(); }, [review]);

  async function load(): Promise<AtendeLicenseView> {
    const response = await fetch(endpoint, { cache: "no-store", credentials: "same-origin", signal: AbortSignal.timeout(10_000) });
    if (!response.ok) throw new Error("unavailable");
    const next = readAtendeLicenseView(await response.json());
    setView(next);
    return next;
  }
  async function refresh() {
    if (inFlight.current) return;
    inFlight.current = true; setBusy(true); setPassword("");
    try {
      const next = await load();
      const recovered = recoveryInput && next.decisions.some(d => d.terms.operationId === recoveryInput.operationId);
      if (recovered) { setRecoveryInput(null); setReview(null); }
      setFeedback({ tone: "info", text: recovered ? "Preparação localizada no histórico. Prossiga pela decisão registrada."
        : "Consulta atualizada com os registros do Command." });
    } catch { setView(null); setFeedback({ tone: "error", text: "A consulta está indisponível. Atualize novamente para conferir os registros antes de operar." }); }
    finally { setBusy(false); inFlight.current = false; }
  }
  function openReview(request: LicenseAction | SourceAction, title: string, details: Review["details"]) {
    if (locked || !canWrite || !view) return;
    setReview({ request, title, details, attempted: false }); setPassword(""); setFeedback(null);
  }
  function reviewSource(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const origin = licenseOrigin(sourceOrigin), name = sourceName.trim();
    if (!origin || name.length < 2) { setFeedback({ tone: "error", text: "Informe o nome e uma origem HTTPS sem caminho, usuário, senha ou parâmetros." }); return; }
    const existing = view?.options.sources.find(s => s.name === name && s.origin === origin);
    if (existing) { setSourceId(existing.id); setFeedback({ tone: "info", text: "Esta fonte já está cadastrada e foi selecionada para a preparação." }); return; }
    openReview({ action: "register_source", name, origin }, "Revisar cadastro da fonte de licença", [
      { label: "Nome da fonte", value: name }, { label: "Origem HTTPS", value: origin },
      { label: "Finalidade", value: "Entrega de licença nativa do AtendeVendeIA" },
    ]);
  }
  async function copyReceiverHandoff(handoff: AtendeLicenseView["commands"][number]["receiverHandoff"]) {
    try {
      await navigator.clipboard.writeText(JSON.stringify(handoff, null, 2));
      setFeedback({ tone: "success", text: "Referências do vínculo copiadas para o procedimento administrativo do AtendeVendeIA." });
    } catch { setFeedback({ tone: "error", text: "Não foi possível copiar automaticamente. As referências continuam disponíveis nos campos de consulta." }); }
  }
  function reviewMapping(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const chosen = unboundPlans.find(p => p.planCode === plan);
    if (!chosen || !localPlan || !catalog.plans.includes(localPlan)) return;
    openReview({ action: "publish_mapping", input: { planCode: chosen.planCode, localPlanCode: localPlan, sourceRef: mappingApproval } },
      "Revisar vínculo imutável da oferta", [
        { label: "Oferta FM", value: `${chosen.name} · ${chosen.planCode}` },
        { label: "Preço cadastrado", value: `${moneyLabel(chosen.amountMinor, chosen.currency)} · ${chosen.interval === "monthly" ? "mensal" : "anual"}` },
        { label: "Direitos no AtendeVendeIA", value: `${localPlan} · ${catalog.version}` },
        { label: "Referência da aprovação", value: mappingApproval },
      ]);
  }
  function prepareDetails(input: AtendePrepareInput): Review["details"] {
    const chosen = view?.options.invoices.find(i => i.id === input.invoiceId);
    const mapping = view?.mappings.find(m => m.id === input.mappingId);
    return [
      { label: "Fatura", value: input.invoiceId },
      { label: "Cliente", value: chosen?.customerReference ?? "Consulte a fatura registrada" },
      { label: "Valor da fatura", value: chosen ? moneyLabel(chosen.amountMinor, chosen.currency) : "Consulte o histórico" },
      { label: "Plano contratado", value: mapping ? `${mapping.plan_code} → ${mapping.local_plan_code}` : input.mappingId },
      { label: "Período pago aprovado", value: `${dateLabel(input.periodStart)} até ${dateLabel(input.periodEnd)} (fim exclusivo)` },
      { label: "Pagador Asaas aprovado", value: input.providerCustomerRef },
      { label: "Referência da aprovação", value: input.sourceRef },
      { label: "Operação contratual", value: input.lifecycleOperation==="RENEW"?"Renovação paga C06 do mesmo vínculo":"Concessão/extensão C04" },
      { label: "Assinatura local", value: input.adoptionReference ? `Adoção ${input.adoptionReference.adoption_id} · versão ${input.adoptionReference.version}` : "Nova concessão ou extensão de vínculo Command existente" },
      { label: "Operação", value: input.operationId },
    ];
  }
  function reviewPreparation(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const start = utcInput(periodStart), end = invoice?.periodEnd ?? utcInput(periodEnd);
    const mapping = invoiceMappings.find(m => m.id === mappingId), source = view?.options.sources.find(s => s.id === sourceId);
    if (!invoice || invoice.decisionId || !payer || !mapping || !source || !start || !end || start >= end || (renew&&(adopt||!invoice.periodEnd))) {
      setFeedback({ tone: "error", text: "Selecione fatura, vínculo e fonte válidos. Confira o início e o fim exclusivo do período em UTC." }); return;
    }
    const input: AtendePrepareInput = { operationId: crypto.randomUUID(), invoiceId: invoice.id, sourceId: source.id,
      mappingId: mapping.id, periodStart: start, periodEnd: end, providerCustomerRef: payer, sourceRef: termsApproval,
      ...(renew?{lifecycleOperation:"RENEW" as const}:{}),
      expectedProjectionSha256: adopt ? projectionHash : null,
      adoptionReference: adopt ? { adoption_id: adoptionId, version: Number(adoptionVersion) } : null };
    openReview({ action: "prepare", input }, "Revisar preparação da licença", prepareDetails(input));
  }
  async function confirm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (inFlight.current || !review || review.attempted || !canWrite || !view || !password.trim()) return;
    const current = review, request = current.request;
    const body = JSON.stringify(request.action === "register_source" ? { ...sourceContract, productId,
      name: request.name, config: { baseUrl: request.origin }, password } : { ...request, password });
    inFlight.current = true; setBusy(true); setPassword(""); setFeedback(null);
    setReview({ ...current, attempted: true });
    let succeeded = false;
    try {
      const response = await fetch(request.action === "register_source" ? "/api/sources" : endpoint, { method: "POST", cache: "no-store", credentials: "same-origin", signal: AbortSignal.timeout(30_000),
        headers: { "Content-Type": "application/json" }, body });
      const payload = asRecord(await response.json());
      if (!response.ok) {
        setFeedback({ tone: "error", text: failureMessage(response.status, payload.error) });
        if ([400, 401, 403].includes(response.status)) setReview({ ...current, attempted: false });
        else if (current.request.action === "prepare") setRecoveryInput(current.request.input);
      } else {
        const result = request.action === "register_source" ? payload : readActionResult(request, payload.result);
        if (request.action === "register_source" && (typeof result.id !== "string" || result.productId !== productId ||
          result.name !== request.name || result.sourceType !== sourceContract.sourceType || asRecord(result.config).baseUrl !== request.origin)) throw new Error("source_unconfirmed");
        succeeded = true; setReview(null);
        if (request.action === "register_source") {
          setSourceId(String(result.id)); setSourceName(""); setSourceOrigin("");
          setFeedback({ tone: "success", text: "Fonte de licença cadastrada. A entrega depende do vínculo privado autorizado e da configuração operacional da FM." });
        } else if (current.request.action === "publish_mapping") {
          setPlan(""); setLocalPlan(""); setMappingApproval("");
          setFeedback({ tone: "success", text: "Vínculo de oferta publicado. Os direitos ficam associados à versão aprovada do catálogo." });
        } else if (current.request.action === "prepare") {
          setRecoveryInput(null); setInvoiceId(""); setMappingId(""); setTermsApproval("");
          setPeriodStart(""); setPeriodEnd(""); setRenew(false); setAdopt(false); setAdoptionId(""); setAdoptionVersion(""); setProjectionHash("");
          setFeedback({ tone: "success", text: "Termos preparados. A decisão aguarda verificação do pagamento antes da entrega." });
        } else if (current.request.action === "verify_and_queue") {
          setFeedback(result.state === "pending" ? { tone: "success", text: "Pagamento verificado e entrega admitida. Acompanhe o comando na fila de licenças." }
            : { tone: "info", text: "Verificação registrada. Confira o estado da decisão e da entrega antes de prosseguir." });
        } else {
          setFeedback(result.state==="superseded"&&request.action==="fence_restoration"?{tone:"success",text:"Retirada remota confirmada. Nova decisão exige nova prova da mesma fatura."}:result.state==="superseded"&&request.action==="fence_migration"?{tone:"success",text:"Retirada remota da migração confirmada. Reutilize a fatura original com nova decisão e prova financeira."}:result.state==="superseded"&&request.action==="fence_suspension"?{tone:"success",text:"Retirada remota confirmada. Uma nova suspensão exige nova decisão e nova prova financeira."}:result.state === "delivered"
            ? { tone: result.reviewRequired ? "info" : "success", text: result.reviewRequired
              ? "Recibo registrado com divergência que exige revisão. Confira a projeção corrente no histórico."
              : "Recibo de entrega registrado. Confira a projeção corrente e a vigência da assinatura no AtendeVendeIA." }
            : { tone: "info", text: "O resultado permanece sem confirmação. Use a consulta do recibo para acompanhar esta operação." });
        }
      }
    } catch {
      if (current.request.action === "prepare") setRecoveryInput(current.request.input);
      setFeedback({ tone: "error", text: "Não foi possível confirmar o resultado. Consulte o histórico antes de prosseguir; o identificador da operação foi preservado." });
    } finally {
      try {
        const next = await load();
        const operationId = current.request.action === "prepare" ? current.request.input.operationId : null;
        if (operationId && next.decisions.some(d => d.terms.operationId === operationId)) {
          setRecoveryInput(null); setReview(null);
          if (!succeeded) setFeedback({ tone: "info", text: "A preparação foi localizada no histórico após a atualização. Prossiga pela decisão registrada." });
        }
        if (request.action === "register_source") {
          const registered = next.options.sources.find(s => s.name === request.name && s.origin === request.origin);
          if (registered) { setSourceId(registered.id); setReview(null);
            if (!succeeded) setFeedback({ tone: "info", text: "A fonte foi localizada após a atualização. Confira o cadastro antes de preparar a licença." }); }
        }
      } catch {
        setView(null); setFeedback({ tone: "error", text: succeeded
          ? "Operação registrada, mas a consulta não pôde ser atualizada. Atualize o histórico para continuar."
          : "Confirmação e consulta indisponíveis. Atualize o histórico; a tentativa não será repetida automaticamente." });
      }
      setPassword(""); setBusy(false); inFlight.current = false;
    }
  }

  return <div className={styles.workspace} aria-busy={busy}>
    <section className="panel" aria-labelledby="license-overview-title">
      <div className={styles.heading}>
        <div><h2 id="license-overview-title">Operação de licenças</h2><p>Vincule ofertas, aprove os períodos pagos e acompanhe a entrega ao AtendeVendeIA.</p></div>
        <button className="button" type="button" disabled={busy} onClick={() => void refresh()}>Atualizar consulta</button>
      </div>
      <div aria-live="polite" aria-atomic="true" className={styles.feedback}>
        {busy ? <p role="status">Processando solicitação…</p> : null}
        {feedback ? <p role={feedback.tone === "error" ? "alert" : "status"} data-tone={feedback.tone}>{feedback.text}</p> : null}
      </div>
      {!view ? <p role="status">Dados de licenças indisponíveis. Atualize a consulta para conferir as opções e os registros.</p> : <>
        <p>Consulta registrada em {dateLabel(view.asOf)}.</p>
        <ul className={styles.statusList}>
          <li>Verificação do pagamento: <strong>{view.capabilities.verificationEnabled ? "habilitada pela FM" : "desativada"}</strong></li>
          <li>Entrega e consulta do recibo: <strong>{view.capabilities.deliveryEnabled ? "habilitadas pela FM" : "desativadas"}</strong></li>
          <li>Processamento agendado: <strong>{view.capabilities.workerEnabled ? "habilitado pela FM" : "desativado"}</strong></li>
        </ul>
        <p>A disponibilidade depende da configuração e da validação de cada operação no servidor.</p>
      </>}
      {!canWrite ? <p role="status">Sua sessão permite consulta. As ações exigem administração comercial autorizada da FM.</p> : null}
    </section>

    {view ? <RenewalInvoicePanel productId={productId} view={view} canWrite={canWrite} locked={locked} onRefresh={refresh} /> : null}
    {view ? <CancellationPanel productId={productId} view={view} canWrite={canWrite} locked={locked} onRefresh={refresh} /> : null}
     {view ? <SuspensionPanel productId={productId} view={view} canWrite={canWrite} locked={locked} onRefresh={refresh} /> : null}
     {view ? <MigrationPanel productId={productId} view={view} canWrite={canWrite} locked={locked} onRefresh={refresh} /> : null}
     {view ? <RestorationPanel productId={productId} view={view} canWrite={canWrite} locked={locked} onRefresh={refresh} /> : null}
     {view ? <LifecycleJobsPanel productId={productId} view={view} canWrite={canWrite} locked={locked} onRefresh={refresh} /> : null}
    {review ? <section className="panel" aria-labelledby="license-review-title">
      <h2 id="license-review-title" tabIndex={-1} ref={reviewHeading}>{review.title}</h2>
      <dl className={styles.details}>{review.details.map(detail => <div key={detail.label}><dt>{detail.label}</dt><dd>{detail.value}</dd></div>)}</dl>
      <p id="license-review-effect">{review.request.action === "register_source" ? "Este cadastro registra a origem e a finalidade da integração. O vínculo privado e a autorização de entrega são conferidos separadamente pelo servidor."
        : review.request.action === "publish_mapping" ? "O vínculo publicado é imutável para este código de oferta."
        : review.request.action === "prepare" ? "A preparação registra o período e o pagador aprovados. A entrega depende da verificação financeira."
          : review.request.action === "verify_and_queue" ? "O servidor consultará o pagamento e revalidará a oferta e a fatura antes de admitir a entrega."
            : review.request.action === "dispatch" ? "Esta ação solicita a aplicação da revisão aprovada no AtendeVendeIA. Uma resposta incerta será acompanhada por consulta do recibo."
              : review.request.action === "fence_restoration" ? "O receptor confirmará o recibo existente ou bloqueará definitivamente o comando expirado. Nenhum pagamento ou reembolso é emitido." : review.request.action === "fence_migration" ? "O receptor bloqueará definitivamente o comando de migração expirado se ainda não aplicado. A nova decisão reutilizará a mesma fatura e exigirá nova prova." : review.request.action === "fence_suspension" ? "O receptor registrará um bloqueio permanente do comando expirado se ele ainda não tiver sido aplicado. Se já houver recibo, ele prevalecerá. Uma nova suspensão exigirá nova prova financeira." : review.request.action === "retry_exact" ? "Esta recuperação mantém o mesmo comando, revisão e conteúdo. O servidor exigirá consulta recente sem recibo, nova prova financeira e autorização atual antes da tentativa limitada."
              : "Esta ação consulta o recibo da tentativa e a projeção corrente. O resultado será registrado no histórico."}</p>
      <form onSubmit={event => void confirm(event)} aria-describedby="license-review-effect" className={styles.reviewForm}>
        <label>Senha da conta corporativa FM
          <input type="password" autoComplete="current-password" maxLength={128} value={password}
            onChange={event => setPassword(event.target.value)} disabled={busy || review.attempted || !view} required />
        </label>
        <div className="alert-actions">
          <button className="button" type="submit" disabled={busy || review.attempted || !view || !password.trim()}>{actionLabels[review.request.action]}</button>
          <button className="button" type="button" disabled={busy} onClick={() => { setReview(null); setPassword(""); }}>
            {review.attempted ? "Fechar prévia e consultar histórico" : "Voltar à edição"}
          </button>
        </div>
        <small>A senha é usada apenas nesta confirmação e será limpa após a tentativa.</small>
      </form>
    </section> : null}

    {view ? <>
      <section className="panel" aria-labelledby="license-source-title">
        <h2 id="license-source-title">Fonte de entrega</h2>
        <p>Cadastre a origem do AtendeVendeIA que receberá as licenças. O acesso usa o vínculo privado provisionado pela FM.</p>
        {view.options.sources.length ? <ul className={styles.records}>{view.options.sources.map(s => <li key={s.id}><strong>{s.name}</strong><p>{s.origin}</p></li>)}</ul> : <p>Nenhuma fonte de licença cadastrada.</p>}
        {canWrite ? <details><summary>Cadastrar fonte de licença</summary><form onSubmit={reviewSource}>
          <fieldset className={styles.fields} disabled={locked}><legend className={styles.legend}>Cadastro da integração</legend>
            <label>Nome da fonte de licença<input required minLength={2} maxLength={120} value={sourceName} onChange={e => setSourceName(e.target.value)} /></label>
            <label>Origem HTTPS do AtendeVendeIA<input type="url" required maxLength={512} placeholder="https://atende.suaempresa.com" value={sourceOrigin} onChange={e => setSourceOrigin(e.target.value)} /></label>
            <button className="button" type="submit" disabled={!sourceName || !sourceOrigin}>Revisar cadastro da fonte</button>
          </fieldset>
        </form></details> : null}
      </section>
      <section className="panel" aria-labelledby="license-mapping-title">
        <span className="eyebrow">Oferta e direitos</span><h2 id="license-mapping-title">1. Vincular oferta ao catálogo</h2>
        <p>Selecione um preço cadastrado pela FM e o plano correspondente do catálogo T12. Cada vínculo conserva sua versão aprovada.</p>
        {canWrite && unboundPlans.length ? <form onSubmit={reviewMapping}>
          <fieldset disabled={locked} className={styles.fields}><legend className={styles.legend}>Novo vínculo de oferta</legend>
            <label>Oferta comercial cadastrada<select required value={plan} onChange={e => setPlan(e.target.value)}>
              <option value="">Selecione a oferta</option>{unboundPlans.map(p => <option key={p.id} value={p.planCode}>{p.name} · {p.planCode} · {moneyLabel(p.amountMinor, p.currency)}</option>)}
            </select></label>
            <label>Plano no AtendeVendeIA<select required value={localPlan} onChange={e => setLocalPlan(e.target.value as CommandLicensePlanCode | "")}>
              <option value="">Selecione o plano T12</option>{catalog.plans.map(code => <option key={code} value={code}>{code}</option>)}
            </select></label>
            <label>Referência da aprovação do vínculo<input required value={mappingApproval} minLength={3} maxLength={256}
              pattern="[A-Za-z0-9][A-Za-z0-9._:#\x2f\x2d]{2,255}" placeholder="Ata, chamado ou documento aprovado" onChange={e => setMappingApproval(e.target.value)} /></label>
            <button className="button" type="submit" disabled={!plan || !localPlan || !mappingApproval}>Revisar vínculo da oferta</button>
          </fieldset>
        </form> : <p>{unboundPlans.length ? "A publicação de vínculos exige permissão comercial." : "Não há ofertas ativas sem vínculo nesta consulta. Confira os planos no cadastro de billing."}</p>}
        {view.mappings.length ? <ul className={styles.records}>{view.mappings.map(m => <li key={m.id}>
          <strong>{m.plan_code} → {m.local_plan_code}</strong><p>{moneyLabel(m.amount_minor, m.currency)} · {m.interval === "monthly" ? "mensal" : m.interval === "yearly" ? "anual" : "Ciclo indisponível"} · revisão {m.mapping_revision}</p>
          <details><summary>Referência do vínculo</summary><p>Catálogo: {m.catalog_version}</p><p>Aprovação: {m.source_ref}</p><p>Identificador: <code>{m.id}</code></p></details>
        </li>)}</ul> : <p>Nenhum vínculo de oferta publicado.</p>}
        {view.options.truncated.plans ? <p>Exibindo até 100 planos. Consulte o cadastro de billing para localizar as demais ofertas.</p> : null}
        {view.truncated.mappings ? <p role="status">Exibindo os 100 vínculos de oferta mais recentes. Há outros vínculos no histórico.</p> : null}
      </section>

      <section className="panel" aria-labelledby="license-prepare-title">
        <span className="eyebrow">Fatura e vigência</span><h2 id="license-prepare-title">2. Preparar licença paga</h2>
        <p>Revise o pagador e o período coberto pela fatura. Os horários abaixo usam UTC e o fim do período é exclusivo.</p>
        {recoveryInput ? <div className={styles.notice} role="status"><p>Existe uma preparação com confirmação pendente: <code>{recoveryInput.operationId}</code>.</p>
          <p>Atualize o histórico ou revise a mesma preparação, preservando seus dados e identificador.</p>
          <button className="button" type="button" disabled={locked} onClick={() => openReview({ action: "prepare", input: recoveryInput }, "Revisar a mesma preparação", prepareDetails(recoveryInput))}>Revisar a mesma preparação</button>
        </div> : null}
        {!view.options.sources.length ? <p role="status">Nenhuma fonte de licença do AtendeVendeIA está disponível. Cadastre uma fonte de entrega autorizada para este produto.</p> : null}
        {!view.options.invoices.length ? <p>Nenhuma fatura disponível nesta consulta.</p> : null}
        {canWrite ? <form onSubmit={reviewPreparation}>
          <fieldset className={styles.fields} disabled={locked || !!recoveryInput || !view.options.sources.length || !view.options.invoices.length}>
            <legend className={styles.legend}>Dados da preparação</legend>
            <label className={styles.check}><input type="checkbox" checked={renew} onChange={e=>{setRenew(e.target.checked);if(e.target.checked)setAdopt(false);}} />Renovação paga do mesmo vínculo (C06)</label>
            {renew?<p>Exige fatura com fim de período cadastrado, período contíguo e licença anterior comprovada. Não reativa assinatura suspensa ou cancelada.</p>:null}
            <label>Fatura cadastrada<select required value={invoiceId} onChange={e => {
              const next = view.options.invoices.find(i => i.id === e.target.value);
              setInvoiceId(e.target.value); setMappingId("");
              setPeriodStart(""); setPeriodEnd(next?.periodEnd?.slice(0, -1) ?? "");
            }}><option value="">Selecione a fatura</option>{view.options.invoices.filter(i => !i.decisionId).map(i =>
              <option key={i.id} value={i.id}>{i.customerReference} · {i.planCode} · {moneyLabel(i.amountMinor, i.currency)} · {i.id}</option>)}</select></label>
            <label>Vínculo aprovado do plano<select required value={mappingId} onChange={e => setMappingId(e.target.value)}>
              <option value="">Selecione o vínculo</option>{invoiceMappings.map(m => <option key={m.id} value={m.id}>{m.plan_code} → {m.local_plan_code} · revisão {m.mapping_revision}</option>)}
            </select></label>
            <label>Fonte de entrega de licença<select required value={sourceId} onChange={e => setSourceId(e.target.value)}>
              <option value="">Selecione a fonte</option>{view.options.sources.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select></label>
            <label>Início do período pago (UTC)<input type="datetime-local" step="0.001" required value={periodStart} onChange={e => setPeriodStart(e.target.value)} /></label>
            <div className={styles.field}><label htmlFor="license-period-end">Fim exclusivo do período pago (UTC)</label>
              <input id="license-period-end" type="datetime-local" step="0.001" required value={periodEnd}
                readOnly={!!invoice?.periodEnd} aria-describedby={invoice?.periodEnd ? "license-period-end-help" : undefined}
                onChange={e => setPeriodEnd(e.target.value)} />{invoice?.periodEnd ? <small id="license-period-end-help">Fim obtido da fatura cadastrada.</small> : null}</div>
            <div className={styles.field}><label htmlFor="license-payer">Pagador Asaas aprovado para esta fatura</label>
              <input id="license-payer" required value={payer} pattern="cus_[A-Za-z0-9_\-]{1,128}" maxLength={132}
                placeholder="Não cadastrado" aria-describedby="license-payer-help" readOnly />
              <small id="license-payer-help">Referência canônica do cliente financeiro. Se ausente, regularize o cadastro antes de preparar a licença.</small></div>
            <label>Referência da aprovação do período e pagador<input required value={termsApproval} minLength={3} maxLength={256}
              pattern="[A-Za-z0-9][A-Za-z0-9._:#\x2f\x2d]{2,255}" placeholder="Ata, chamado ou documento aprovado" onChange={e => setTermsApproval(e.target.value)} /></label>
          </fieldset>
          {invoice ? <div className={styles.notice}><p>Fatura: <strong>{moneyLabel(invoice.amountMinor, invoice.currency)}</strong> · {invoice.status === "paid" ? "registrada como paga" : "aguardando confirmação financeira"}.</p>
            <p>Gateway cadastrado: {invoice.provider} · conta <code>{invoice.gatewayAccountId}</code>.</p>
            <p>Assinatura comercial: <code>{invoice.subscriptionId}</code>.</p>
            {!invoiceMappings.length ? <p role="status">Esta fatura ainda não possui vínculo de plano compatível com o preço e a moeda registrados.</p> : null}
          </div> : null}
          <fieldset className={styles.adoption} disabled={locked || !!recoveryInput}>
            <legend>Assinatura local existente</legend>
            <label className={styles.check}><input type="checkbox" checked={adopt} disabled={renew} onChange={e => setAdopt(e.target.checked)} />Usar adoção específica já aprovada no AtendeVendeIA</label>
            {adopt ? <div className={styles.fields}>
              <label>Identificador da adoção aprovada<input required value={adoptionId} pattern="[A-Za-z0-9][A-Za-z0-9_\-]{0,127}" maxLength={128} onChange={e => setAdoptionId(e.target.value)} /></label>
              <label>Versão da aprovação de adoção<input type="number" min="1" step="1" required value={adoptionVersion} onChange={e => setAdoptionVersion(e.target.value)} /></label>
              <label>SHA-256 esperado da assinatura local<input required value={projectionHash} pattern="[a-f0-9]{64}" minLength={64} maxLength={64} onChange={e => setProjectionHash(e.target.value)} /></label>
              <p>A aprovação, a versão e a assinatura serão conferidas pelo AtendeVendeIA na aplicação.</p>
            </div> : null}
          </fieldset>
          <button className="button" type="submit" disabled={locked || !!recoveryInput || !invoice || !!invoice.decisionId || !mappingId || !sourceId || !payer || !termsApproval}>Revisar preparação da licença</button>
        </form> : null}
        {view.options.truncated.invoices || view.options.truncated.sources ? <p>Esta consulta exibe até 100 faturas e 100 fontes. Os cadastros podem conter outros registros.</p> : null}
      </section>

      <section className="panel" aria-labelledby="license-decisions-title">
        <h2 id="license-decisions-title">3. Verificar pagamento</h2>
        <p>O servidor consulta o gateway autorizado e confere a fatura e a oferta antes de admitir uma entrega.</p>
        {view.decisions.length ? <ul className={styles.records}>{view.decisions.map(d => <li key={d.id}>
          <strong>{proofLabels[d.proof_state] ?? "Estado indisponível"}</strong>
          {d.proof_outcome !== null ? <p>Resultado financeiro: {proofOutcomeLabels[d.proof_outcome] ?? "Verificação inconclusiva"}.</p> : null}
          <p>Fatura <code>{d.invoice_id}</code> · pagador aprovado <code>{d.terms.providerCustomerRef}</code>.</p>
          <p>Período pago: {dateLabel(d.terms.periodStart)} até {dateLabel(d.terms.periodEnd)}.</p>
          {d.verified_at ? <p>Verificado em {dateLabel(d.verified_at)}.</p> : null}
          {d.proof_state === "needs_attention" ? <p>A verificação requer revisão financeira. Confira a fatura e o vínculo do pagador.</p> : null}
          {d.proof_state === "checking" ? <p>Aguarde o processamento. Após seu prazo, atualize a consulta para verificar a recuperação disponível.</p> : null}
          {canVerify(view, d, canWrite) ? <button className="button" type="button" disabled={locked}
            onClick={() => openReview({ action: "verify_and_queue", decisionId: d.id }, "Revisar verificação do pagamento", [
              { label: "Fatura", value: d.invoice_id }, { label: "Pagador aprovado", value: d.terms.providerCustomerRef },
              { label: "Período pago", value: `${dateLabel(d.terms.periodStart)} até ${dateLabel(d.terms.periodEnd)}` },
              { label: "Decisão", value: d.id },
            ])}>Revisar verificação do pagamento</button> : null}
          <details><summary>Referências da decisão</summary><p>Operação: <code>{d.terms.operationId}</code></p><p>Decisão: <code>{d.id}</code></p><p>Aprovação: {d.terms.sourceRef}</p></details>
        </li>)}</ul> : <p>Nenhuma preparação registrada.</p>}
        {view.truncated.decisions ? <p role="status">Exibindo as 100 decisões mais recentes. Há outras decisões no histórico.</p> : null}
      </section>

      <section className="panel" aria-labelledby="license-delivery-title">
        <h2 id="license-delivery-title">4. Acompanhar entregas e recibos</h2>
        <p>O recibo comprova a aplicação histórica da revisão. A projeção corrente é apresentada separadamente.</p>
        <div className="foundation-grid" aria-label="Totais da fila de entrega">
          {(Object.keys(view.deliveryTotals) as (keyof AtendeLicenseView["deliveryTotals"])[]).map(state => <article key={state}>
            <strong>{deliveryLabels[state]}</strong><span>{view.deliveryTotals[state]}</span>
          </article>)}
        </div>
        <p>Os totais abrangem a fila deste produto na mesma consulta dos registros abaixo.</p>
        {view.commands.length ? <ul className={styles.records}>{view.commands.map(c => <li key={c.id}>
          <strong>{deliveryLabels[c.state] ?? "Estado indisponível"} · revisão {c.revision}</strong>
          <p>{c.lifecycleAction==="CANCEL" ? <>Cancelamento contratual · vigência {dateLabel(c.effectiveAt??null)}</> : c.lifecycleAction==="REACTIVATE"||c.lifecycleAction==="REFUND_REVOKE" ? <>{c.lifecycleAction==="REACTIVATE"?"Reativação contratual":"Revogação por reembolso"} · fatura <code>{c.invoice_id}</code> · prova {dateLabel(c.financialObservedAt??null)}</> : c.lifecycleAction==="MIGRATE_PLAN" ? <>Migração de plano · fatura <code>{c.invoice_id}</code> · início {dateLabel(c.effectiveAt??null)}</> : c.lifecycleAction==="SUSPEND" ? <>Suspensão por inadimplência · fatura <code>{c.invoice_id}</code> · prova {dateLabel(c.effectiveAt??null)}</> : <>Fatura <code>{c.invoice_id}</code></>} · tentativas de entrega: {c.apply_attempts}/{view.capabilities.maxApplyAttempts} · consultas: {c.readback_attempts}/{view.capabilities.maxReceiptAttempts}.</p>
          {c.state === "unknown" ? <p>O resultado é incerto. Consulte o recibo. {(c.lifecycleAction==="REACTIVATE"||c.lifecycleAction==="REFUND_REVOKE")?"A transição financeira exige recibo ou retirada confirmada; não há reenvio cego.":c.lifecycleAction==="MIGRATE_PLAN"?"A migração exige confirmação remota; não há reenvio cego.":c.lifecycleAction==="SUSPEND"?"A suspensão exige consulta de recibo; não há reenvio cego.":c.lifecycleAction==="CANCEL"?"A recuperação exata exige autorização FM e política contratual atual.":"Se a consulta autenticada não localizar a tentativa, uma nova verificação financeira poderá habilitar a recuperação do mesmo comando."}</p> : null}
          {c.last_not_found_at ? <p>Última consulta sem recibo: {dateLabel(c.last_not_found_at)}. {(c.lifecycleAction==="REACTIVATE"||c.lifecycleAction==="REFUND_REVOKE")?"A transição financeira exige recibo ou retirada confirmada; não há reenvio cego.":c.lifecycleAction==="MIGRATE_PLAN"?"A migração exige confirmação remota; não há reenvio cego.":c.lifecycleAction==="SUSPEND"?"A suspensão exige consulta de recibo; não há reenvio cego.":c.lifecycleAction==="CANCEL"?"A recuperação exige confirmação contratual atual e reautenticação.":"A recuperação exige prova financeira posterior e validação do servidor."}</p> : null}
          {c.apply_attempts >= view.capabilities.maxApplyAttempts || c.readback_attempts >= view.capabilities.maxReceiptAttempts ? <p role="status">O limite de tentativas de uma das ações foi atingido. Encaminhe o histórico para revisão operacional.</p> : null}
          {c.next_apply_at && Date.parse(c.next_apply_at) > view.observedAt ? <p>Próxima tentativa de entrega a partir de {dateLabel(c.next_apply_at)}.</p> : null}
          {c.next_receipt_at && Date.parse(c.next_receipt_at) > view.observedAt ? <p>Próxima consulta de recibo a partir de {dateLabel(c.next_receipt_at)}.</p> : null}
          {c.state === "processing" ? <p>Processamento até {dateLabel(c.lease_until)}. Atualize a consulta após esse prazo.</p> : null}
          {c.fence ? <p>Retirada remota confirmada em {dateLabel(c.fence.fenced_at)}. Digest: <code>{c.fence.body_sha256}</code>.</p> : null}
          {c.receipt ? <p>Recibo da revisão {c.receipt.revision}: aplicado em {dateLabel(c.receipt.applied_at)}.</p> : <p>Recibo ainda não confirmado.</p>}
          <p>Estado observado no AtendeVendeIA: {c.current_projection ? integrityLabels[c.current_projection.integrity] ?? "Estado indisponível" : "Ainda não consultado"}
            {c.current_projection?.revision !== null && c.current_projection?.revision !== undefined ? ` · revisão ${c.current_projection.revision}` : ""}.</p>
          {c.review_required ? <p role="status">Esta entrega exige revisão por divergência financeira, contratual ou da projeção.</p> : null}
          <div className="alert-actions">{commandActions(view, c, canWrite).map(action => <button key={action} className="button" type="button" disabled={locked}
            onClick={() => openReview({ action, commandId: c.id }, action === "dispatch" ? "Revisar entrega da licença" : action === "fence_restoration" ? "Revisar retirada remota da transição financeira" : action === "fence_migration" ? "Revisar retirada remota da migração" : action === "fence_suspension" ? "Revisar retirada remota definitiva" : action === "retry_exact" ? "Revisar recuperação da mesma entrega" : "Revisar consulta do recibo", [
              { label: "Comando", value: c.id }, { label: "Fatura", value: c.invoice_id??"Não se aplica — cancelamento contratual" },
              { label: "Revisão", value: String(c.revision) }, { label: "Estado", value: deliveryLabels[c.state] ?? "Indisponível" },
            ])}>{action === "dispatch" ? "Revisar entrega" : action === "fence_restoration" ? "Revisar retirada remota da transição financeira" : action === "fence_migration" ? "Revisar retirada remota da migração" : action === "fence_suspension" ? "Revisar retirada remota definitiva" : action === "retry_exact" ? "Revisar recuperação da mesma entrega" : "Revisar consulta do recibo"}</button>)}</div>
          <details><summary>Identificadores e evidências</summary><p>Comando: <code>{c.id}</code></p><p>Licença: <code>{c.license_id}</code></p>
            <p>Digest do comando: <code>{c.body_sha256}</code></p>{c.receipt ? <p>Digest no recibo: <code>{c.receipt.projection_sha256}</code></p> : null}
            {c.current_projection?.projection_sha256 ? <p>Digest da projeção consultada: <code>{c.current_projection.projection_sha256}</code></p> : null}
          </details>
          <details><summary>Dados para configurar o vínculo no AtendeVendeIA</summary>
            <p>Referências do comando aprovado para o procedimento administrativo. A autorização do vínculo e das chaves é configurada no ambiente privado.</p>
            {c.lifecycleAction==="MIGRATE_PLAN"?<p role="note">O vínculo informado é o destino autorizado da migração. Preserve o vínculo de origem até a aplicação assinada pelo receptor; não substitua manualmente o vínculo atual.</p>:null}
            <dl className={styles.details}>
              <div><dt>Organização Command</dt><dd>{c.receiverHandoff.scope.command_tenant_id}</dd></div>
              <div><dt>Produto Command</dt><dd>{c.receiverHandoff.scope.command_product_id}</dd></div>
              <div><dt>Fonte de licença</dt><dd>{c.receiverHandoff.scope.command_source_id}</dd></div>
              <div><dt>Cliente Command</dt><dd>{c.receiverHandoff.scope.command_customer_id}</dd></div>
              <div><dt>Vínculo comercial do cliente</dt><dd>{c.receiverHandoff.scope.customer_binding_id}</dd></div>
              <div><dt>Assinatura comercial</dt><dd>{c.receiverHandoff.scope.command_subscription_id}</dd></div>
              <div><dt>Tenant no AtendeVendeIA</dt><dd>{c.receiverHandoff.scope.local_tenant_id}</dd></div>
              <div><dt>Licença</dt><dd>{c.receiverHandoff.licenseId}</dd></div>
              <div><dt>Vínculo de oferta</dt><dd>{c.receiverHandoff.planBinding.mapping_id} · revisão {c.receiverHandoff.planBinding.mapping_revision}</dd></div>
              <div><dt>Oferta comercial</dt><dd>{c.receiverHandoff.planBinding.commercial_plan_code} · revisão {c.receiverHandoff.planBinding.commercial_plan_revision}</dd></div>
              <div><dt>Plano AtendeVendeIA</dt><dd>{c.receiverHandoff.planBinding.local_plan_code}</dd></div>
              <div><dt>Catálogo</dt><dd>{c.receiverHandoff.planBinding.catalog_version}</dd></div>
              <div><dt>SHA-256 do catálogo</dt><dd>{c.receiverHandoff.planBinding.catalog_sha256}</dd></div>
              <div><dt>Projeção esperada</dt><dd>{c.receiverHandoff.expectedProjectionSha256 ?? "Ausência comprovada na primeira concessão"}</dd></div>
              <div><dt>Adoção aprovada</dt><dd>{c.receiverHandoff.adoptionReference
                ? `${c.receiverHandoff.adoptionReference.adoption_id} · versão ${c.receiverHandoff.adoptionReference.version}` : "Não se aplica"}</dd></div>
            </dl>
            <button className="button" type="button" disabled={busy} onClick={() => void copyReceiverHandoff(c.receiverHandoff)}>Copiar referências do vínculo</button>
          </details>
        </li>)}</ul> : <p>Nenhuma entrega admitida.</p>}
        {view.truncated.commands ? <p role="status">Exibindo os 100 comandos mais recentes. Os totais também incluem os comandos fora desta lista.</p> : null}
      </section>
    </> : null}
  </div>;
}
