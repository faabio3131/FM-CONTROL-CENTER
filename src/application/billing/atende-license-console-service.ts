import { requirePermission, type TenantContext } from '@/domain/security/tenant-context';
import { isAtendeLicenseId, isAtendeLicenseIso, isAtendeLicenseSha256, isAtendeLicenseUuid,
  sameAtendeLicenseScope, validateAtendeLicenseAck, validateAtendeLicenseScope } from '@/domain/billing/atende-license-contract';
import type { AtendeLicenseConsoleStatus, AtendeLicenseConsolePage, AtendeConsoleOutbox, AtendeConsoleDeliveryState } from '@/domain/billing/atende-license-console';

export type AtendeLicenseConsoleRawRow = Readonly<Record<string, unknown>>;
export interface AtendeLicenseConsoleSnapshot {
  readonly product: AtendeLicenseConsoleRawRow | null;
  readonly asOf: unknown;
  readonly sources: readonly AtendeLicenseConsoleRawRow[];
  readonly subscriptions: readonly AtendeLicenseConsoleRawRow[];
  readonly invoices: readonly AtendeLicenseConsoleRawRow[];
  readonly plans: readonly AtendeLicenseConsoleRawRow[];
  readonly bindings: readonly AtendeLicenseConsoleRawRow[];
  readonly mappings: readonly AtendeLicenseConsoleRawRow[];
  readonly contracts: readonly AtendeLicenseConsoleRawRow[];
  readonly evidence: readonly AtendeLicenseConsoleRawRow[];
  readonly outboxes: readonly AtendeLicenseConsoleRawRow[];
  readonly deliveryTotals: readonly AtendeLicenseConsoleRawRow[];
}
export interface AtendeLicenseConsoleRepository {
  read(tenantId: string, productId: string): Promise<AtendeLicenseConsoleSnapshot>;
}
export class AtendeLicenseConsoleDenied extends Error { constructor() { super('billing.atende_license_console_denied'); } }
export class AtendeLicenseConsoleInputError extends Error { constructor() { super('billing.atende_license_console_input_invalid'); } }
export class AtendeLicenseConsoleUnavailable extends Error { constructor() { super('billing.atende_license_console_unavailable'); } }
const invalid = (): never => { throw new AtendeLicenseConsoleUnavailable(); };
const uuid = (value: unknown): string => isAtendeLicenseUuid(value) ? value : invalid();
const id = (value: unknown): string => isAtendeLicenseId(value) ? value : invalid();
const sha = (value: unknown): string => isAtendeLicenseSha256(value) ? value : invalid();
const planCode = (value: unknown): string => typeof value === 'string' && /^[A-Z0-9][A-Z0-9._-]{0,63}$/.test(value) ? value : invalid();
function iso(value: unknown): string {
  const text = value instanceof Date ? value.toISOString() : value;
  return isAtendeLicenseIso(text) ? text : invalid();
}
const maybeDate = (value: unknown): string | null => value === null ? null : iso(value);
function integer(value: unknown, minimum = 0): number {
  if (typeof value !== 'string' && typeof value !== 'number') return invalid();
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= minimum ? parsed : invalid();
}
function choice<T extends string>(value: unknown, values: readonly T[]): T {
  if (typeof value !== 'string' || !(values as readonly string[]).includes(value)) return invalid();
  return value as T;
}
function known(value: unknown, values: readonly string[]): string { return typeof value === 'string' && values.includes(value) ? value : 'unknown'; }
const deliveryStates = ['pending', 'leased', 'uncertain', 'applied', 'needs_attention'] as const;
const errorCodes = new Set(['lease_expired', 'source_revalidation_failed', 'delivery_unconfirmed', 'transport_unknown', 'transport_unavailable',
  'receipt_unconfirmed', 'receipt_invalid', 'receipt_mismatch', 'receipt_scope_unknown', 'receipt_not_found',
  'applied_source_or_projection_changed', 'same_command_retry_source_invalid', 'manual_retry_requested', 'timeout',
  'network_unavailable', 'remote_unconfirmed', 'response_unconfirmed', 'response_invalid', 'binding_changed', 'disabled',
  'address_denied', 'dns_unavailable', 'response_scope_invalid']);

function receipt(row: AtendeLicenseConsoleRawRow): AtendeConsoleOutbox['receipt'] {
  if (row.receipt === null) return { kind: 'not_observed', appliedAt: null, revision: null };
  try {
    const ack = validateAtendeLicenseAck(row.receipt), scope = validateAtendeLicenseScope(row.receiptScope);
    if (ack.command_id !== row.commandId || ack.license_id !== row.licenseId || ack.body_sha256 !== row.bodySha256 ||
        scope.command_tenant_id !== row.tenantId || scope.command_product_id !== row.productId ||
        scope.subscription_id !== row.subscriptionId || !sameAtendeLicenseScope(ack.scope, scope)) return { kind: 'invalid', appliedAt: null, revision: null };
    return { kind: 'historical_ack', appliedAt: ack.applied_at, revision: ack.revision };
  } catch { return { kind: 'invalid', appliedAt: null, revision: null }; }
}

/** Every field is projected explicitly, including results returned by injected
 * repositories. The console never contacts a provider or creates audit/outbox. */
export class AtendeLicenseConsoleService {
  constructor(private readonly repository: AtendeLicenseConsoleRepository) {}
  async list(context: TenantContext, productId: string): Promise<AtendeLicenseConsoleStatus> {
    requirePermission(context, 'billing:read');
    if (!process.env.FM_COMMAND_PLATFORM_ORGANIZATION_ID || context.tenantId !== process.env.FM_COMMAND_PLATFORM_ORGANIZATION_ID ||
        !context.userId.trim() || !['owner', 'admin'].includes(context.role)) throw new AtendeLicenseConsoleDenied();
    if (!isAtendeLicenseUuid(productId)) throw new AtendeLicenseConsoleInputError();
    const snapshot = await this.repository.read(context.tenantId, productId), product = snapshot.product;
    if (!product || product.id !== productId || product.tenantId !== context.tenantId || product.slug !== 'atendevendeia') throw new AtendeLicenseConsoleDenied();
    const asOf = iso(snapshot.asOf);
    const scoped = (row: AtendeLicenseConsoleRawRow): void => {
      if (row.tenantId !== context.tenantId || row.productId !== productId) throw new AtendeLicenseConsoleDenied();
    };
    const page = <T>(rows: readonly AtendeLicenseConsoleRawRow[], project: (row: AtendeLicenseConsoleRawRow) => T): AtendeLicenseConsolePage<T> => {
      if (!Array.isArray(rows) || rows.length > 51) return invalid();
      rows.forEach(scoped);
      return { items: rows.slice(0, 50).map(project), limit: 50, truncated: rows.length > 50 };
    };
    const totals: Record<AtendeConsoleDeliveryState, number> = { pending: 0, leased: 0, uncertain: 0, applied: 0, needs_attention: 0 };
    const seen = new Set<string>();
    for (const row of snapshot.deliveryTotals) {
      scoped(row); const state = choice(row.state, deliveryStates);
      if (seen.has(state)) return invalid(); seen.add(state); totals[state] = integer(row.count);
    }
    return {
      schema: 'fmcc.atendevendeia-license-console.v1', productId, productActive: product.status === 'active', asOf,
      availability: { operationsEnabled: process.env.FMCC_ATENDE_LICENSE_OPERATIONS_ENABLED === 'true',
        paymentReadbackEnabled: process.env.FMCC_ATENDEVENDEIA_PAYMENT_READBACK_ENABLED === 'true',
        deliveryEnabled: process.env.FMCC_ATENDE_LICENSE_DISPATCH_ENABLED === 'true' },
      sources: page(snapshot.sources, row => ({ id: uuid(row.id), status: known(row.status, ['configured', 'healthy', 'degraded', 'unavailable', 'disabled']) })),
      subscriptions: page(snapshot.subscriptions, row => ({ id: uuid(row.id), planCode: planCode(row.planCode),
        status: known(row.status, ['pending', 'active', 'past_due', 'cancelled', 'expired', 'suspended', 'trialing']),
        localTenantId: row.localTenantId === null ? null : id(row.localTenantId) })),
      invoices: page(snapshot.invoices, row => ({ id: uuid(row.id), subscriptionId: uuid(row.subscriptionId), planCode: planCode(row.planCode),
        status: known(row.status, ['pending', 'creating', 'paid', 'overdue', 'cancelled', 'refunded', 'blocked']), amountMinor: integer(row.amountMinor, 1),
        currency: choice(row.currency, ['BRL'] as const), periodEnd: maybeDate(row.periodEnd) })),
      plans: page(snapshot.plans, row => ({ id: uuid(row.id), commercialPlanCode: planCode(row.commercialPlanCode),
        billingInterval: choice(row.billingInterval, ['monthly', 'yearly'] as const), amountMinor: integer(row.amountMinor, 1),
        currency: choice(row.currency, ['BRL'] as const), status: known(row.status, ['active', 'inactive']) })),
      bindings: page(snapshot.bindings, row => ({ id: uuid(row.id), generation: integer(row.generation, 1), sourceId: uuid(row.sourceId),
        subscriptionId: uuid(row.subscriptionId), localTenantId: id(row.localTenantId), status: choice(row.status, ['active', 'revoked'] as const), createdAt: iso(row.createdAt) })),
      mappings: page(snapshot.mappings, row => ({ id: uuid(row.id), sourceId: uuid(row.sourceId), commercialPlanCode: planCode(row.commercialPlanCode),
        mappingRevision: integer(row.mappingRevision, 1), offerRevision: integer(row.offerRevision, 1),
        planCode: choice(row.planCode, ['BASIC', 'STANDARD', 'PRO', 'PREMIUM'] as const), catalogVersion: id(row.catalogVersion), catalogSha256: sha(row.catalogSha256), createdAt: iso(row.createdAt) })),
      contracts: page(snapshot.contracts, row => ({ id: uuid(row.id), sourceId: uuid(row.sourceId), subscriptionId: uuid(row.subscriptionId),
        invoiceId: uuid(row.invoiceId), writeBindingId: uuid(row.writeBindingId), bindingGeneration: integer(row.bindingGeneration, 1), mappingId: uuid(row.mappingId),
        periodStart: iso(row.periodStart), periodEnd: iso(row.periodEnd), createdAt: iso(row.createdAt) })),
      evidence: page(snapshot.evidence, row => {
        const state = choice(row.state, ['observing', 'recorded'] as const), observedAt = maybeDate(row.observedAt), expiresAt = maybeDate(row.expiresAt);
        return { id: uuid(row.id), contractId: uuid(row.contractId), invoiceId: uuid(row.invoiceId), state,
          outcome: choice(row.outcome, ['settled_verified', 'unpaid_verified', 'reversed_verified', 'needs_attention'] as const),
          startedAt: iso(row.startedAt), observedAt, expiresAt,
          freshAtSnapshot: state === 'recorded' && observedAt !== null && expiresAt !== null && observedAt <= asOf && asOf < expiresAt };
      }),
      outboxes: page(snapshot.outboxes, row => ({ id: uuid(row.id), contractId: uuid(row.contractId), subscriptionId: uuid(row.subscriptionId), invoiceId: uuid(row.invoiceId),
        commandId: uuid(row.commandId), licenseId: uuid(row.licenseId), state: choice(row.state, deliveryStates), attempts: integer(row.attempts),
        createdAt: iso(row.createdAt), updatedAt: iso(row.updatedAt), leaseUntil: maybeDate(row.leaseUntil),
        lastError: row.lastError === null ? null : typeof row.lastError === 'string' && errorCodes.has(row.lastError) ? row.lastError : 'operation_requires_review',
        receipt: receipt(row) })),
      deliveryTotals: totals, currentEntitlement: 'not_observed',
    };
  }
}
