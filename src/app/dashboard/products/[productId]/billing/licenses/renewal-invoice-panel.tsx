"use client";

import { useRef, useState, type FormEvent } from "react";
import { dateLabel, moneyLabel, utcInput, type AtendeLicenseView } from "./license-view";
import styles from "./licenses.module.css";

type RenewalCandidate = {
  commandId: string; subscriptionId: string; externalTenantId: string;
  planCode: string; amountMinor: string; currency: string;
  expectedRevision: number; periodStart: string;
};

/** Display candidates only. Billing rechecks the canonical subscription, offer,
 * predecessor receipt, revision, period and concurrency under its own locks. */
export function renewalCandidates(view: AtendeLicenseView): RenewalCandidate[] {
  if (view.truncated.commands || view.truncated.decisions || view.truncated.mappings || view.options.truncated.plans)
    return [];
  return view.commands.flatMap(command => {
    if (command.lifecycleAction || command.state !== "delivered" || command.review_required !== null ||
      (command.receipt === null || command.receipt.revision !== command.revision) ||
      command.current_projection?.integrity !== "CONSISTENT" ||
      command.current_projection.revision !== command.revision ||
      command.current_projection.projection_sha256 !== command.receipt.projection_sha256 ||
      view.commands.some(other => other.license_id === command.license_id && other.id !== command.id &&
        other.revision >= command.revision)) return [];
    const decision = view.decisions.find(d => d.id === command.decision_id &&
      d.command_id === command.id && d.license_id === command.license_id && d.invoice_id === command.invoice_id);
    if (!decision || decision.proof_state !== "verified" || decision.proof_outcome !== "settled_verified" ||
      decision.terms.expectedRevision + 1 !== command.revision ||
      view.decisions.some(other => other.license_id === command.license_id && other.id !== decision.id &&
        other.terms.expectedRevision >= command.revision)) return [];
    const { scope, planBinding } = command.receiverHandoff;
    const mapping = view.mappings.find(m => m.id === planBinding.mapping_id && m.plan_code === planBinding.commercial_plan_code &&
      m.mapping_revision === planBinding.mapping_revision && m.commercial_plan_revision === planBinding.commercial_plan_revision &&
      m.catalog_sha256 === planBinding.catalog_sha256 && m.catalog_version === planBinding.catalog_version &&
      m.local_plan_code === planBinding.local_plan_code);
    const plan = view.options.plans.find(p => p.planCode === planBinding.commercial_plan_code && p.status === "active");
    if (command.receiverHandoff.licenseId !== command.license_id || !mapping || !plan ||
      mapping.amount_minor !== plan.amountMinor || mapping.currency !== plan.currency || mapping.interval !== plan.interval) return [];
    return [{ commandId: command.id, subscriptionId: scope.command_subscription_id,
      externalTenantId: scope.local_tenant_id, planCode: plan.planCode, amountMinor: plan.amountMinor,
      currency: plan.currency, expectedRevision: command.revision, periodStart: decision.terms.projectionEnd }];
  });
}
type RenewalOperation = { candidate: RenewalCandidate; periodEnd: string; approvalReference: string; key: string };
export function renewalRequest(operation: RenewalOperation) {
  const { candidate, periodEnd, approvalReference } = operation;
  return { externalTenantId: candidate.externalTenantId, planCode: candidate.planCode,
    renewal: { expectedRevision: candidate.expectedRevision, periodStart: candidate.periodStart, periodEnd, approvalReference } };
}
export function readRenewalInvoiceResult(value: unknown, productId: string, candidate: RenewalCandidate) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("renewal_unconfirmed");
  const row = value as Record<string, unknown>;
  if (row.productId !== productId || row.externalTenantId !== candidate.externalTenantId ||
    row.subscriptionId !== candidate.subscriptionId || row.planCode !== candidate.planCode ||
    row.currency !== candidate.currency || row.amountMinor !== Number(candidate.amountMinor) ||
    typeof row.invoiceId !== "string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(row.invoiceId) ||
    typeof row.idempotentReplay !== "boolean" || typeof row.invoiceStatus !== "string" ||
    (!row.idempotentReplay && row.invoiceStatus !== "pending")) throw new Error("renewal_unconfirmed");
  return { invoiceId: row.invoiceId, idempotentReplay: row.idempotentReplay };
}

export function RenewalInvoicePanel({ productId, view, canWrite, locked, onRefresh }: {
  productId: string; view: AtendeLicenseView; canWrite: boolean; locked: boolean; onRefresh: () => Promise<void>;
}) {
  const [selection, setSelection] = useState("");
  const [periodEnd, setPeriodEnd] = useState("");
  const [approval, setApproval] = useState("");
  const [operation, setOperation] = useState<RenewalOperation | null>(null);
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const [feedback, setFeedback] = useState<{ error: boolean; message: string } | null>(null);
  const inFlight = useRef(false);
  const candidates = renewalCandidates(view);
  const candidate = candidates.find(c => c.commandId === selection);
  const enabled = canWrite && view.capabilities.renewalInvoiceEnabled;
  function review(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const end = utcInput(periodEnd);
    if (!enabled || locked || busy || operation || !candidate || !end || end <= candidate.periodStart ||
      !/^[A-Za-z0-9][A-Za-z0-9._:/#-]{2,255}$/.test(approval)) {
      setFeedback({ error: true, message: "Confira o vínculo, o fim exclusivo em UTC e a referência da aprovação." }); return;
    }
    setOperation({ candidate, periodEnd: end, approvalReference: approval, key: crypto.randomUUID() });
    setUncertain(false); setFeedback(null); setPassword("");
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!operation || !enabled || locked || inFlight.current || !password.trim()) return;
    inFlight.current = true; setBusy(true); setPassword(""); setFeedback(null);
    try {
      const response = await fetch("/api/billing/products/" + encodeURIComponent(productId) + "/prepare", {
        method: "POST", credentials: "same-origin", cache: "no-store", signal: AbortSignal.timeout(30_000),
        headers: { "Content-Type": "application/json", "x-idempotency-key": operation.key },
        body: JSON.stringify({ ...renewalRequest(operation), password }),
      });
      if (!response.ok) {
        // A server-side failure after a commit cannot be distinguished by HTTP
        // status alone. Preserve the operation and only permit explicit replay.
        setUncertain(true);
        setFeedback({ error: true, message: "Preparação não confirmada. Consulte o histórico e, se necessário, repita exatamente esta solicitação." });
        return;
      }
      const result = readRenewalInvoiceResult(await response.json(), productId, operation.candidate);
      setOperation(null); setUncertain(false); setSelection(""); setPeriodEnd(""); setApproval("");
      setFeedback({ error: false, message: (result.idempotentReplay ? "Fatura localizada: " : "Fatura pendente preparada: ") +
        result.invoiceId + ". Nenhuma cobrança ou licença foi emitida por esta ação." });
      await onRefresh();
    } catch {
      setUncertain(true);
      setFeedback({ error: true, message: "Resultado não confirmado. A mesma operação foi preservada para consulta ou repetição explícita." });
    } finally { setPassword(""); setBusy(false); inFlight.current = false; }
  }
  return <section className="panel" aria-labelledby="renewal-invoice-title">
    <h2 id="renewal-invoice-title">Preparar fatura de renovação</h2>
    <p>Somente a fatura canônica do próximo período. A liquidação e a entrega da licença são verificadas separadamente.</p>
    {!enabled ? <p role="status">Preparação de renovação não habilitada para esta sessão.</p> :
      !operation ? <>
        {candidates.length === 0 ? <p role="status">Nenhum vínculo com revisão e recibo completos disponível nesta consulta.</p> : <form onSubmit={review} className={styles.reviewForm}>
          <label>Assinatura com licença confirmada
            <select value={selection} onChange={e => setSelection(e.target.value)} disabled={locked || busy} required>
              <option value="">Selecione</option>{candidates.map(c => <option key={c.commandId} value={c.commandId}>{c.externalTenantId} · {c.planCode} · revisão {c.expectedRevision}</option>)}
            </select>
          </label>
          {candidate ? <p>Início do novo período: {dateLabel(candidate.periodStart)}. Valor cadastrado: {moneyLabel(candidate.amountMinor, candidate.currency)}.</p> : null}
          <label>Fim exclusivo da renovação (UTC)<input type="datetime-local" step="1" value={periodEnd} onChange={e => setPeriodEnd(e.target.value)} disabled={locked || busy || !candidate} required /></label>
          <label>Referência da aprovação da renovação<input value={approval} onChange={e => setApproval(e.target.value)} maxLength={255} disabled={locked || busy || !candidate} required /></label>
          <button className="button" type="submit" disabled={locked || busy || !candidate}>Revisar fatura de renovação</button>
        </form>}
      </> : <>
        <dl className={styles.details}>
          <div><dt>Assinatura</dt><dd>{operation.candidate.subscriptionId}</dd></div>
          <div><dt>Plano e valor cadastrado</dt><dd>{operation.candidate.planCode} · {moneyLabel(operation.candidate.amountMinor, operation.candidate.currency)}</dd></div>
          <div><dt>Período exclusivo</dt><dd>{dateLabel(operation.candidate.periodStart)} até {dateLabel(operation.periodEnd)}</dd></div>
          <div><dt>Revisão esperada</dt><dd>{operation.candidate.expectedRevision}</dd></div>
          <div><dt>Aprovação</dt><dd>{operation.approvalReference}</dd></div>
          <div><dt>Operação</dt><dd>{operation.key}</dd></div>
        </dl>
        <form onSubmit={submit} className={styles.reviewForm}>
          <label>Senha FM para renovar<input type="password" autoComplete="current-password" maxLength={128} value={password} onChange={e => setPassword(e.target.value)} disabled={locked || busy} required /></label>
          <div className="alert-actions">
            <button className="button" type="submit" disabled={locked || busy || !password.trim()}>{uncertain ? "Repetir mesma preparação" : "Confirmar preparação da fatura"}</button>
            {!uncertain ? <button className="button" type="button" disabled={locked || busy} onClick={() => { setOperation(null); setPassword(""); }}>Voltar</button> : null}
          </div>
        </form>
      </>}
    <div aria-live="polite">{feedback ? <p role={feedback.error ? "alert" : "status"}>{feedback.message}</p> : null}</div>
  </section>;
}
