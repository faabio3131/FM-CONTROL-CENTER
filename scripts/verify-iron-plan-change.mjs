import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { ironUpgradeAtRenewal } from '../src/domain/billing/iron-upgrade-at-renewal.ts';

function requireEvidence(condition, field) {
  if (!condition) throw new Error('Evidência ausente ou divergente: ' + field);
}
function instant(raw) {
  requireEvidence(typeof raw === 'string' && /(?:Z|[+-]\d\d:\d\d)$/.test(raw) &&
    Number.isFinite(Date.parse(raw)), 'data com fuso horário');
  return Date.parse(raw);
}
function cycleEnd(start) {
  const date = new Date(start);
  const day = date.getUTCDate();
  date.setUTCDate(1);
  date.setUTCMonth(date.getUTCMonth()+1);
  const next = new Date(date);
  next.setUTCMonth(next.getUTCMonth()+1);
  next.setUTCDate(0);
  date.setUTCDate(Math.min(day,next.getUTCDate()));
  return date.getTime();
}

/** Verify normalized evidence, NOT authenticity of its source. Rule #317 only.
 * Operator must independently obtain complete authenticated exports. */
export function verifyStartGrowth(e) {
  requireEvidence(e && typeof e === 'object' && e.rule === 317, 'regra comercial #317');
  const { invoice, authorization, license, source, target, ledger, cancellation } = e;
  const id = v => typeof v === 'string' && v.trim().length > 0;
  requireEvidence(id(e.gymId) && [invoice, authorization, license, source, target, ledger, cancellation]
    .every(record => record?.gymId === e.gymId), 'academia');
  requireEvidence([source.id,target.id,invoice.id].every(id) && source.id !== target.id &&
    source.plan === 'START' && target.plan === 'GROWTH' &&
    source.amountMinor === 14700 && target.amountMinor === 29700 &&
    source.interval === 'monthly' && target.interval === 'monthly', 'planos e assinatura');
  const renewal = instant(source.originalRenewalAt);
  const issued = instant(invoice.issuedAt);
  const paidAt = instant(invoice.paidAt);
  const authorized = instant(authorization.acceptedAt);
  const check = ironUpgradeAtRenewal(
    { amountMinor: source.amountMinor, interval: source.interval, paidThrough: new Date(renewal) },
    { amountMinor: target.amountMinor, interval: target.interval }, new Date(issued));
  requireEvidence(check.allowed && authorized <= issued && authorized >= renewal-5*86400000 &&
    issued <= paidAt && paidAt < renewal, 'janela de cinco dias e ordem da cobrança');
  requireEvidence(authorization.subscriptionId === target.id && authorization.amountMinor === 29700 &&
    authorization.currency === 'BRL' && authorization.interval === 'monthly' &&
    instant(authorization.firstChargeAt) === issued && id(authorization.providerReference),
    'checkout integral');
  requireEvidence(invoice.currency === 'BRL' && invoice.amountMinor === 29700 &&
    invoice.kind === 'upgrade_full' && invoice.status === 'paid' && invoice.providerVerified === true &&
    invoice.fromSubscriptionId === source.id && invoice.toSubscriptionId === target.id,
    'fatura integral com liquidação verificada');
  const end = cycleEnd(renewal);
  requireEvidence(instant(target.firstCycleStart) === renewal && instant(target.firstCycleEnd) === end,
    'competência financeira preservada');
  requireEvidence(source.renewalEnabled === false && cancellation.sourceSubscriptionId === source.id &&
    cancellation.status === 'confirmed' && cancellation.providerVerified === true &&
    id(cancellation.providerReference) && instant(cancellation.confirmedAt) >= paidAt &&
    instant(cancellation.confirmedAt) < renewal, 'cancelamento comprovado da recorrência anterior');
  requireEvidence(ledger.complete === true && instant(ledger.from) <= authorized &&
    instant(ledger.through) >= end && Array.isArray(ledger.payments), 'extrato integral');
  const paid = ledger.payments.filter(p => p.status === 'paid' && instant(p.at) >= authorized && instant(p.at) < end);
  requireEvidence(paid.length === 1 && id(paid[0].providerPaymentId) &&
    paid[0].providerPaymentId === invoice.providerPaymentId && paid[0].invoiceId === invoice.id &&
    paid[0].subscriptionId === target.id && paid[0].kind === 'upgrade_full' &&
    paid[0].amountMinor === 29700 && paid[0].currency === 'BRL' && instant(paid[0].at) === paidAt,
    'uma única cobrança integral, sem diferencial ou dupla renovação');
  requireEvidence(license.plan === 'GROWTH' && license.invoiceId === invoice.id &&
    license.paymentId === invoice.providerPaymentId && instant(license.activatedAt) >= paidAt &&
    instant(license.activatedAt) < renewal, 'entitlement após pagamento verificado');
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  verifyStartGrowth(JSON.parse(await readFile(process.argv[2], 'utf8')));
  console.log('Regra #317 consistente nos extratos fornecidos; origem e autenticidade exigem comprovação independente.');
}
