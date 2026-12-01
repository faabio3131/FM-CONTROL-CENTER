import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AtendeLicenseOperationsPanel, buildAtendeLicenseConsoleInput } from '@/app/dashboard/products/[productId]/billing/atende-license-operations-panel';
import { ATENDE_LICENSE_CATALOG_SHA256, ATENDE_LICENSE_CATALOG_VERSION } from '@/domain/billing/atende-license-catalog-reference';
import { atendeConsoleStatusFixture, consoleIds } from './fixtures/atende-license-console.fixture';
const form = (values: Record<string, string>) => { const result = new FormData(); for (const [key, value] of Object.entries(values)) result.set(key, value); return result; };
describe('native license operator UI', () => {
  it('explains unavailable data without reporting empty successful delivery', () => {
    const html = renderToStaticMarkup(React.createElement(AtendeLicenseOperationsPanel, { productId: consoleIds.product }));
    expect(html).toContain('consulta de licenças está indisponível'); expect(html).not.toContain('Nenhum comando de entrega');
    expect(html).not.toContain('method="post"');
  });
  it('shows explicit refresh, bound selectors, step-up and separate financial/receipt states', () => {
    const html = renderToStaticMarkup(React.createElement(AtendeLicenseOperationsPanel, { productId: consoleIds.product, initialStatus: atendeConsoleStatusFixture() }));
    for (const text of ['Atualizar consulta de licenças', 'Fonte comercial cadastrada', 'Assinatura comercial', 'Referência do documento aprovado',
      'Senha administrativa para esta operação', 'Última observação financeira por contrato', 'Entrega e recibo histórico',
      'vigência atual do direito não é comprovada', 'Resultado incerto']) expect(html).toContain(text);
    expect(html).toContain('type="password"'); expect(html).toContain(`action="/api/billing/products/${consoleIds.product}/atende-license"`);
    expect(html).not.toMatch(/secretRef|providerPayment|rawBody|Ativar licença/);
  });
  it('makes disabled operations and truncated selections visible', () => {
    const status = atendeConsoleStatusFixture();
    const html = renderToStaticMarkup(React.createElement(AtendeLicenseOperationsPanel, { productId: consoleIds.product,
      initialStatus: { ...status, availability: { ...status.availability, operationsEnabled: false }, invoices: { ...status.invoices, truncated: true } } }));
    expect(html).toContain('Operações indisponíveis neste ambiente'); expect(html).toContain('lista de faturas foi limitada aos 50');
    expect(html).toContain('<fieldset disabled=""');
  });
  it('pins offer catalog constants and excludes caller-supplied authorization or secrets', () => {
    const input = buildAtendeLicenseConsoleInput('register_mapping', form({ sourceId: consoleIds.source, commercialPlanCode: 'NATIVE_BASIC_MONTHLY',
      mappingRevision: '2', offerRevision: '3', planCode: 'BASIC', sourceRef: 'synthetic:approved:offer',
      catalogVersion: 'untrusted', catalogSha256: 'untrusted', origin: 'https://foreign.invalid', password: 'synthetic' }), atendeConsoleStatusFixture());
    expect(input).toEqual({ sourceId: consoleIds.source, commercialPlanCode: 'NATIVE_BASIC_MONTHLY', mappingRevision: 2, offerRevision: 3,
      planCode: 'BASIC', catalogVersion: ATENDE_LICENSE_CATALOG_VERSION, catalogSha256: ATENDE_LICENSE_CATALOG_SHA256, sourceRef: 'synthetic:approved:offer' });
  });
  it('takes contract end from the selected invoice and requires an explicit documented UTC start', () => {
    const status = atendeConsoleStatusFixture(), values = { invoiceId: consoleIds.invoice, writeBindingId: consoleIds.binding,
      mappingId: consoleIds.mapping, periodStart: '2026-12-01T06:30', periodEnd: '2099-01-01T00:00:00.000Z', sourceRef: 'synthetic:contract:approved' };
    expect(buildAtendeLicenseConsoleInput('register_contract', form(values), status)).toEqual({ invoiceId: consoleIds.invoice,
      writeBindingId: consoleIds.binding, mappingId: consoleIds.mapping, periodStart: '2026-12-01T06:30:00.000Z',
      periodEnd: status.invoices.items[0].periodEnd, sourceRef: 'synthetic:contract:approved' });
    expect(() => buildAtendeLicenseConsoleInput('register_contract', form({ ...values, periodStart: '' }), status)).toThrow();
    expect(() => buildAtendeLicenseConsoleInput('register_contract', form({ ...values, invoiceId: consoleIds.customer }), status)).toThrow();
    expect(() => buildAtendeLicenseConsoleInput('register_contract', form(values), { ...status,
      bindings: { ...status.bindings, items: [{ ...status.bindings.items[0], subscriptionId: consoleIds.customer }] } })).toThrow();
  });
  it('uses a fresh observation identity and preserves exact command identity on manual recovery', () => {
    const status = atendeConsoleStatusFixture();
    expect(buildAtendeLicenseConsoleInput('observe_payment', form({ contractId: consoleIds.contract }), status, consoleIds.observation))
      .toEqual({ contractId: consoleIds.contract, observationId: consoleIds.observation });
    expect(buildAtendeLicenseConsoleInput('prepare_first_grant', form({ contractId: consoleIds.contract }), status)).toEqual({ contractId: consoleIds.contract });
    expect(buildAtendeLicenseConsoleInput('retry_same_command', form({ outboxId: consoleIds.outbox }), status)).toEqual({ outboxId: consoleIds.outbox });
    expect(buildAtendeLicenseConsoleInput('reconcile_receipt', form({ outboxId: consoleIds.outbox }), status)).toEqual({ outboxId: consoleIds.outbox });
    expect(() => buildAtendeLicenseConsoleInput('process_one', form({ outboxId: consoleIds.outbox }), status)).toThrow();
    expect(() => buildAtendeLicenseConsoleInput('retry_same_command', form({ outboxId: consoleIds.outbox }), { ...status,
      outboxes: { ...status.outboxes, items: [{ ...status.outboxes.items[0], lastError: 'delivery_unconfirmed' }] } })).toThrow();
  });
  it('uses server-listed subscriptions and an exact binding generation for register/revoke', () => {
    const status = atendeConsoleStatusFixture();
    expect(buildAtendeLicenseConsoleInput('register_binding', form({ sourceId: consoleIds.source, subscriptionId: consoleIds.subscription,
      generation: '2', sourceRef: 'synthetic:binding:approved' }), status)).toEqual({ sourceId: consoleIds.source, subscriptionId: consoleIds.subscription,
      generation: 2, sourceRef: 'synthetic:binding:approved' });
    expect(buildAtendeLicenseConsoleInput('revoke_binding', form({ bindingSelection: `${consoleIds.binding}:1`, sourceRef: 'synthetic:revoke:approved' }), status))
      .toEqual({ writeBindingId: consoleIds.binding, expectedGeneration: 1, sourceRef: 'synthetic:revoke:approved' });
    expect(() => buildAtendeLicenseConsoleInput('revoke_binding', form({ bindingSelection: `${consoleIds.binding}:2`, sourceRef: 'synthetic:revoke:approved' }), status)).toThrow();
  });
});
