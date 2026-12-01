import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AtendeLicenseConsoleService } from '@/application/billing/atende-license-console-service';
import type { TenantContext } from '@/domain/security/tenant-context';
import { atendeConsoleSnapshotFixture, atendeConsoleStatusFixture, consoleIds, consoleTime } from './fixtures/atende-license-console.fixture';

const context: TenantContext = { tenantId: consoleIds.tenant, userId: 'synthetic-console-owner', role: 'owner', correlationId: 'synthetic-console' };
beforeEach(() => {
  vi.stubEnv('FM_COMMAND_PLATFORM_ORGANIZATION_ID', consoleIds.tenant);
  vi.stubEnv('FMCC_ATENDE_LICENSE_OPERATIONS_ENABLED', 'true');
  vi.stubEnv('FMCC_ATENDEVENDEIA_PAYMENT_READBACK_ENABLED', 'true');
  vi.stubEnv('FMCC_ATENDE_LICENSE_DISPATCH_ENABLED', 'true');
});
afterEach(() => vi.unstubAllEnvs());
describe('native license operator status projection', () => {
  it('projects only the public DTO and treats a local uncertain queue separately from rights', async () => {
    const snapshot = atendeConsoleSnapshotFixture();
    const secretFields = { rawBody: 'SYNTHETIC_RAW_PRIVATE', secretRef: 'SYNTHETIC_SECRET_REF', providerCustomerRef: 'SYNTHETIC_PAYER', email: 'synthetic-person@example.invalid' };
    const read = vi.fn(async () => ({ ...snapshot,
      product: { ...snapshot.product, ...secretFields },
      outboxes: snapshot.outboxes.map(row => ({ ...row, ...secretFields })),
      invoices: snapshot.invoices.map(row => ({ ...row, ...secretFields })),
    }));
    const result = await new AtendeLicenseConsoleService({ read }).list(context, consoleIds.product);
    expect(result).toEqual(atendeConsoleStatusFixture());
    expect(read).toHaveBeenCalledExactlyOnceWith(consoleIds.tenant, consoleIds.product);
    expect(JSON.stringify(result)).not.toMatch(/SYNTHETIC_RAW_PRIVATE|SYNTHETIC_SECRET_REF|SYNTHETIC_PAYER|synthetic-person|bodySha256|receiptScope/);
    expect(result.currentEntitlement).toBe('not_observed');
  });
  it.each([{ ...context, role: 'viewer' as const }, { ...context, role: 'analyst' as const },
    { ...context, tenantId: 'foreign' }, { ...context, userId: '' }])('denies unauthorized callers before any repository read', async caller => {
    const read = vi.fn();
    await expect(new AtendeLicenseConsoleService({ read }).list(caller, consoleIds.product)).rejects.toThrow();
    expect(read).not.toHaveBeenCalled();
  });
  it('denies absent corporate configuration, noncanonical product IDs and legacy product aliases', async () => {
    const read = vi.fn(async () => atendeConsoleSnapshotFixture()), service = new AtendeLicenseConsoleService({ read });
    vi.stubEnv('FM_COMMAND_PLATFORM_ORGANIZATION_ID', '');
    await expect(service.list(context, consoleIds.product)).rejects.toThrow('denied');
    vi.stubEnv('FM_COMMAND_PLATFORM_ORGANIZATION_ID', consoleIds.tenant);
    await expect(service.list(context, '../another-product')).rejects.toThrow('input_invalid');
    expect(read).not.toHaveBeenCalled();
    read.mockResolvedValue({ ...atendeConsoleSnapshotFixture(), product: { ...atendeConsoleSnapshotFixture().product, slug: 'vendeatendeia' } });
    await expect(service.list(context, consoleIds.product)).rejects.toThrow('denied');
  });
  it('checks even a truncated sentinel row for foreign tenant/product, and never displays a partial mixed snapshot', async () => {
    const snapshot = atendeConsoleSnapshotFixture();
    for (const rows of ['sources', 'subscriptions', 'invoices', 'plans', 'bindings', 'mappings', 'contracts', 'evidence', 'outboxes', 'deliveryTotals'] as const) {
      for (const scope of [{ tenantId: 'foreign' }, { productId: consoleIds.invoice }]) {
        const bad = { ...snapshot, [rows]: [...snapshot[rows], { ...snapshot[rows][0], ...scope }] };
        await expect(new AtendeLicenseConsoleService({ read: async () => bad }).list(context, consoleIds.product)).rejects.toThrow('denied');
      }
    }
    const sources = Array.from({ length: 51 }, () => snapshot.sources[0]);
    sources[50] = { ...sources[50], tenantId: 'foreign' };
    await expect(new AtendeLicenseConsoleService({ read: async () => ({ ...snapshot, sources }) }).list(context, consoleIds.product)).rejects.toThrow('denied');
  });
  it('bounds each list at fifty while keeping totals independent of the recent items', async () => {
    const snapshot = atendeConsoleSnapshotFixture(), sources = Array.from({ length: 51 }, () => snapshot.sources[0]);
    const result = await new AtendeLicenseConsoleService({ read: async () => ({ ...snapshot, sources,
      deliveryTotals: [{ ...snapshot.deliveryTotals[0], count: '91' }] }) }).list(context, consoleIds.product);
    expect(result.sources).toMatchObject({ limit: 50, truncated: true }); expect(result.sources.items).toHaveLength(50);
    expect(result.outboxes.items).toHaveLength(1); expect(result.deliveryTotals.uncertain).toBe(91);
  });
  it('keeps expired, in-flight and negative financial observations distinct from verified settlement', async () => {
    const snapshot = atendeConsoleSnapshotFixture(), row = snapshot.evidence[0];
    for (const change of [{ expiresAt: consoleTime }, { observedAt: '2026-12-01T12:01:00.000Z' }, { state: 'observing', observedAt: null, expiresAt: null }]) {
      const result = await new AtendeLicenseConsoleService({ read: async () => ({ ...snapshot, evidence: [{ ...row, ...change }] }) }).list(context, consoleIds.product);
      expect(result.evidence.items[0].freshAtSnapshot).toBe(false);
    }
    const result = await new AtendeLicenseConsoleService({ read: async () => ({ ...snapshot, evidence: [{ ...row, outcome: 'reversed_verified' }] }) }).list(context, consoleIds.product);
    expect(result.evidence.items[0]).toMatchObject({ outcome: 'reversed_verified', freshAtSnapshot: true });
    expect(result.currentEntitlement).toBe('not_observed');
  });
  it('only recognizes an ACK with the exact stored command, hash and complete historical scope', async () => {
    const snapshot = atendeConsoleSnapshotFixture(), outbox = snapshot.outboxes[0];
    const ack = { schema_version: 'atendevendeia.command.license.response.v1', scope: outbox.receiptScope,
      command_id: consoleIds.command, body_sha256: outbox.bodySha256, license_id: consoleIds.license, revision: 1,
      applied_at: consoleTime, projection_sha256: 'b'.repeat(64) };
    const read = vi.fn(async () => ({ ...snapshot, outboxes: [{ ...outbox, receipt: ack, state: 'applied' }] }));
    const service = new AtendeLicenseConsoleService({ read }), result = await service.list(context, consoleIds.product);
    expect(result.outboxes.items[0].receipt).toEqual({ kind: 'historical_ack', appliedAt: consoleTime, revision: 1 });
    expect(result.currentEntitlement).toBe('not_observed');
    read.mockResolvedValue({ ...snapshot, outboxes: [{ ...outbox, receipt: { ...ack, command_id: consoleIds.invoice }, state: 'applied' }] });
    expect((await service.list(context, consoleIds.product)).outboxes.items[0].receipt.kind).toBe('invalid');
    read.mockResolvedValue({ ...snapshot, outboxes: [{ ...outbox, receipt: { ...ack, scope: { ...(outbox.receiptScope as object), local_tenant_id: 'foreign' } }, state: 'applied' }] });
    expect((await service.list(context, consoleIds.product)).outboxes.items[0].receipt.kind).toBe('invalid');
  });
  it('sanitizes exception-like metadata and defaults all operation flags off with exact matching', async () => {
    vi.stubEnv('FMCC_ATENDE_LICENSE_OPERATIONS_ENABLED', 'true ');
    vi.stubEnv('FMCC_ATENDEVENDEIA_PAYMENT_READBACK_ENABLED', 'YES');
    vi.stubEnv('FMCC_ATENDE_LICENSE_DISPATCH_ENABLED', '');
    const snapshot = atendeConsoleSnapshotFixture();
    const result = await new AtendeLicenseConsoleService({ read: async () => ({ ...snapshot,
      outboxes: [{ ...snapshot.outboxes[0], lastError: 'SYNTHETIC_SECRET_REF stacktrace' }] }) }).list(context, consoleIds.product);
    expect(result.availability).toEqual({ operationsEnabled: false, paymentReadbackEnabled: false, deliveryEnabled: false });
    expect(result.outboxes.items[0].lastError).toBe('operation_requires_review');
  });
});
