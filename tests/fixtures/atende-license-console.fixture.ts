import type { AtendeLicenseConsoleSnapshot } from '@/application/billing/atende-license-console-service';
import type { AtendeLicenseConsoleStatus } from '@/domain/billing/atende-license-console';
import { ATENDE_LICENSE_CATALOG_SHA256, ATENDE_LICENSE_CATALOG_VERSION } from '@/domain/billing/atende-license-catalog-reference';

/** Synthetic and browser-safe. This fixture carries no live identities. */
export const consoleIds = {
  tenant: 'synthetic-console-organization', product: '11111111-1111-4111-8111-111111111111',
  source: '22222222-2222-4222-8222-222222222222', subscription: '33333333-3333-4333-8333-333333333333',
  invoice: '44444444-4444-4444-8444-444444444444', plan: '55555555-5555-4555-8555-555555555555',
  binding: '66666666-6666-4666-8666-666666666666', mapping: '77777777-7777-4777-8777-777777777777',
  contract: '88888888-8888-4888-8888-888888888888', evidence: '99999999-9999-4999-8999-999999999999',
  outbox: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', command: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  license: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', customer: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
  customerBinding: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', observation: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
};
export const consoleTime = '2026-12-01T12:00:00.000Z';
const page = <T>(items: T[]) => ({ items, limit: 50 as const, truncated: false });
export function atendeConsoleStatusFixture(): AtendeLicenseConsoleStatus {
  return {
    schema: 'fmcc.atendevendeia-license-console.v1', productId: consoleIds.product, productActive: true, asOf: consoleTime,
    availability: { operationsEnabled: true, paymentReadbackEnabled: true, deliveryEnabled: true },
    sources: page([{ id: consoleIds.source, status: 'configured' }]),
    subscriptions: page([{ id: consoleIds.subscription, planCode: 'NATIVE_BASIC_MONTHLY', status: 'active', localTenantId: 'synthetic-local-tenant' }]),
    invoices: page([{ id: consoleIds.invoice, subscriptionId: consoleIds.subscription, planCode: 'NATIVE_BASIC_MONTHLY', status: 'paid', amountMinor: 1000, currency: 'BRL' as const, periodEnd: '2027-01-01T12:00:00.000Z' }]),
    plans: page([{ id: consoleIds.plan, commercialPlanCode: 'NATIVE_BASIC_MONTHLY', billingInterval: 'monthly' as const, amountMinor: 1000, currency: 'BRL' as const, status: 'active' }]),
    bindings: page([{ id: consoleIds.binding, sourceId: consoleIds.source, subscriptionId: consoleIds.subscription, localTenantId: 'synthetic-local-tenant', generation: 1, status: 'active' as const, createdAt: consoleTime }]),
    mappings: page([{ id: consoleIds.mapping, sourceId: consoleIds.source, commercialPlanCode: 'NATIVE_BASIC_MONTHLY', mappingRevision: 1, offerRevision: 2,
      planCode: 'BASIC' as const, catalogVersion: ATENDE_LICENSE_CATALOG_VERSION, catalogSha256: ATENDE_LICENSE_CATALOG_SHA256, createdAt: consoleTime }]),
    contracts: page([{ id: consoleIds.contract, sourceId: consoleIds.source, subscriptionId: consoleIds.subscription, invoiceId: consoleIds.invoice,
      writeBindingId: consoleIds.binding, bindingGeneration: 1, mappingId: consoleIds.mapping,
      periodStart: '2026-12-01T00:00:00.000Z', periodEnd: '2027-01-01T12:00:00.000Z', createdAt: consoleTime }]),
    evidence: page([{ id: consoleIds.evidence, contractId: consoleIds.contract, invoiceId: consoleIds.invoice, state: 'recorded' as const,
      outcome: 'settled_verified' as const, startedAt: consoleTime, observedAt: consoleTime, expiresAt: '2026-12-01T12:15:00.000Z', freshAtSnapshot: true }]),
    outboxes: page([{ id: consoleIds.outbox, contractId: consoleIds.contract, subscriptionId: consoleIds.subscription, invoiceId: consoleIds.invoice,
      commandId: consoleIds.command, licenseId: consoleIds.license, state: 'uncertain' as const, attempts: 1, createdAt: consoleTime, updatedAt: consoleTime,
      leaseUntil: null, lastError: 'receipt_not_found', receipt: { kind: 'not_observed' as const, appliedAt: null, revision: null } }]),
    deliveryTotals: { pending: 0, leased: 0, uncertain: 1, applied: 0, needs_attention: 0 }, currentEntitlement: 'not_observed',
  };
}
export function atendeConsoleSnapshotFixture(): AtendeLicenseConsoleSnapshot {
  const dto = atendeConsoleStatusFixture();
  const scoped = (row: object) => ({ tenantId: consoleIds.tenant, productId: consoleIds.product, ...row });
  return {
    product: { id: consoleIds.product, tenantId: consoleIds.tenant, slug: 'atendevendeia', status: 'active' }, asOf: consoleTime,
    sources: dto.sources.items.map(scoped), subscriptions: dto.subscriptions.items.map(scoped), invoices: dto.invoices.items.map(scoped),
    plans: dto.plans.items.map(scoped), bindings: dto.bindings.items.map(scoped), mappings: dto.mappings.items.map(scoped), contracts: dto.contracts.items.map(scoped),
    evidence: dto.evidence.items.map(scoped), outboxes: dto.outboxes.items.map(row => scoped({ ...row, bodySha256: 'a'.repeat(64), receipt: null, receiptScope: {
      command_tenant_id: consoleIds.tenant, command_product_id: consoleIds.product, command_source_id: consoleIds.source,
      customer_id: consoleIds.customer, customer_binding_id: consoleIds.customerBinding, subscription_id: consoleIds.subscription,
      local_tenant_id: 'synthetic-local-tenant', write_binding_id: consoleIds.binding, binding_generation: 1,
    } })), deliveryTotals: [{ ...scoped({}), state: 'uncertain', count: '1' }],
  };
}
