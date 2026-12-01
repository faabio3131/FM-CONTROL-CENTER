import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';
import { AtendeLicenseConsoleService } from '@/application/billing/atende-license-console-service';
import { AtendeLicenseSourceService } from '@/application/billing/atende-license-source-service';
import type { PostgresAtendeLicenseConsoleRepository } from '@/infrastructure/billing/postgres-atende-license-console';
import type { PostgresAtendeLicenseSourceRepository } from '@/infrastructure/billing/postgres-atende-license-source-repository';
import { atendeFixtureConfiguration, clearAtendeLicenseSourceFixture, registerAtendeLicenseSourceFixture,
  seedAtendeLicenseSource } from './fixtures/atende-license-source.fixture';

const url = process.env.FMCC_BILLING_INTEGRATION_DATABASE_URL ||
  (process.env.FMCC_ATENDE_SOURCE_PG_TEST === 'YES' ? process.env.DATABASE_URL : '');
const tenants = new Set<string>();
let pool: pg.Pool, SourceRepository: typeof PostgresAtendeLicenseSourceRepository, ConsoleRepository: typeof PostgresAtendeLicenseConsoleRepository;

const observedTables = ['fmcc_atende_license_outbox', 'fmcc_atende_license_payment_evidence', 'fmcc_atende_license_contract',
  'fmcc_atende_license_plan_mapping', 'fmcc_atende_license_write_binding', 'fmcc_billing_audit_event', 'fmcc_billing_provider_payment',
  'fmcc_billing_invoice', 'fmcc_billing_subscription', 'fmcc_billing_product_plan', 'fmcc_billing_customer_binding',
  'fmcc_billing_gateway_account', 'fmcc_billing_customer', 'fmcc_source_definition', 'fmcc_product_definition'] as const;
async function snapshot(tenant: string) {
  return Promise.all(observedTables.map(async table => [table, (await pool.query(
    `SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]'::jsonb) AS rows FROM ${table} t WHERE tenant_id=$1`, [tenant])).rows[0].rows]));
}
async function fixture() {
  const f = await seedAtendeLicenseSource(pool); tenants.add(f.tenantId);
  vi.stubEnv('FM_COMMAND_PLATFORM_ORGANIZATION_ID', f.tenantId);
  const read = vi.fn(async () => 'settled_verified' as const);
  const source = new AtendeLicenseSourceService(new SourceRepository(pool), { configuration: atendeFixtureConfiguration(),
    readback: { read }, readbackEnabled: () => true, clock: () => f.at });
  return { ...f, ...await registerAtendeLicenseSourceFixture(source, f), source, read };
}

describe.skipIf(!url)('native license console — disposable PostgreSQL', () => {
  beforeAll(async () => {
    const parsed = new URL(url!);
    if (!['localhost', '127.0.0.1'].includes(parsed.hostname) || !['/fmcc', '/fmcc_billing_ci', '/fmcc_c04_test'].includes(parsed.pathname) || process.env.NODE_ENV !== 'test') {
      throw new Error('isolated_postgres_required');
    }
    vi.stubEnv('DATABASE_URL', url!);
    if (!process.env.BETTER_AUTH_SECRET) vi.stubEnv('BETTER_AUTH_SECRET', 'synthetic-console-auth-not-a-real-secret');
    pool = new pg.Pool({ connectionString: url, max: 6, allowExitOnIdle: true });
    ({ PostgresAtendeLicenseSourceRepository: SourceRepository } = await import('@/infrastructure/billing/postgres-atende-license-source-repository'));
    ({ PostgresAtendeLicenseConsoleRepository: ConsoleRepository } = await import('@/infrastructure/billing/postgres-atende-license-console'));
    await pool.query('SELECT binding_id,generation FROM fmcc_atende_license_write_binding LIMIT 0');
  });
  afterEach(async () => { for (const tenant of tenants) await clearAtendeLicenseSourceFixture(pool, tenant); tenants.clear(); });
  afterAll(async () => { vi.unstubAllEnvs(); await pool?.end(); });

  it('reads bounded native-scoped records without changing any source, payment, audit or delivery state', async () => {
    const f = await fixture();
    await f.source.observePayment(f.context, f.proof, { ...f.selector, observationId: randomUUID() });
    await f.source.prepareFirstGrant(f.context, f.proof, f.selector);
    // A later negative observation must replace the old positive observation in this view.
    const negativeSource = new AtendeLicenseSourceService(new SourceRepository(pool), { configuration: atendeFixtureConfiguration(),
      readback: { read: async () => 'reversed_verified' }, readbackEnabled: () => true, clock: () => f.at });
    await negativeSource.observePayment(f.context, f.proof, { ...f.selector, observationId: randomUUID() });
    const foreign = await seedAtendeLicenseSource(pool); tenants.add(foreign.tenantId);
    const legacyProduct = randomUUID();
    await pool.query("INSERT INTO fmcc_product_definition(id,tenant_id,slug,name) VALUES($1,$2,'vendeatendeia','Synthetic legacy')", [legacyProduct, f.tenantId]);
    await pool.query(`INSERT INTO fmcc_source_definition(id,tenant_id,product_id,name,source_type,authoritative_domain,status,sync_mode,mapping_version)
      VALUES($1,$2,$3,'Synthetic wrong source type','generic-json','commercial','configured','pull','generic-v1')`, [randomUUID(), f.tenantId, f.productId]);
    await pool.query(`INSERT INTO fmcc_billing_invoice(id,tenant_id,product_id,customer_id,subscription_id,gateway_account_id,amount_minor,status,period_end)
      SELECT gen_random_uuid(),$1,$2,$3,$4,$5,1000,'paid',$6 FROM generate_series(1,50)`,
    [f.tenantId, f.productId, f.customerId, f.subscriptionId, f.gatewayId, f.periodEnd]);
    const before = await snapshot(f.tenantId);
    const txModes: string[][] = [], statements: string[] = [];
    const tracked = { connect: async () => {
      const client = await pool.connect();
      return { release: () => client.release(), query: async (text: string, values?: unknown[]) => {
        statements.push(text);
        const result = await client.query(text, values);
        if (text.startsWith('BEGIN')) txModes.push([(await client.query('SHOW transaction_isolation')).rows[0].transaction_isolation,
          (await client.query('SHOW transaction_read_only')).rows[0].transaction_read_only]);
        return result;
      } };
    } } as unknown as pg.Pool;
    const service = new AtendeLicenseConsoleService(new ConsoleRepository(tracked));
    const result = await service.list(f.context, f.productId);
    expect(txModes).toEqual([['repeatable read', 'on']]);
    expect(statements.every(sql => /^(BEGIN|SET LOCAL|SELECT|COMMIT)/.test(sql))).toBe(true);
    expect(result.sources.items.map(row => row.id)).toEqual([f.sourceId]);
    expect(result.subscriptions.items.map(row => row.id)).toEqual([f.subscriptionId]);
    expect(result.invoices.items).toHaveLength(50); expect(result.invoices.truncated).toBe(true);
    expect(result.outboxes.items).toHaveLength(1); expect(result.deliveryTotals.pending).toBe(1);
    expect(result.evidence.items).toHaveLength(1); expect(result.evidence.items[0].outcome).toBe('reversed_verified');
    expect(result.currentEntitlement).toBe('not_observed');
    const wire = JSON.stringify(result);
    for (const value of [foreign.tenantId, foreign.invoiceId, f.providerCustomerRef, f.externalPaymentRef,
      'FMCC_ASAAS_SYNTHETIC_C04_SECRET', 'file:fmcc-atendevendeia-license-write-binding', 'rawBody', 'receiptScope']) expect(wire).not.toContain(value);
    expect(await snapshot(f.tenantId)).toEqual(before); expect(f.read).toHaveBeenCalledTimes(1);
    await expect(service.list(f.context, foreign.productId)).rejects.toThrow('denied');
    await expect(service.list(f.context, legacyProduct)).rejects.toThrow('denied');
  });

  it('keeps later category reads on the original snapshot when an offer changes concurrently', async () => {
    const f = await fixture();
    let releaseRead!: () => void, signalRead!: () => void;
    const blocked = new Promise<void>(resolve => { signalRead = resolve; }), released = new Promise<void>(resolve => { releaseRead = resolve; });
    let paused = false;
    const delayed = { connect: async () => {
      const client = await pool.connect();
      return { release: () => client.release(), query: async (text: string, values?: unknown[]) => {
        if (!paused && text.includes('FROM fmcc_source_definition src')) { paused = true; signalRead(); await released; }
        return client.query(text, values);
      } };
    } } as unknown as pg.Pool;
    const reading = new AtendeLicenseConsoleService(new ConsoleRepository(delayed)).list(f.context, f.productId);
    await blocked;
    try { await pool.query("UPDATE fmcc_billing_product_plan SET status='inactive' WHERE tenant_id=$1 AND id=$2", [f.tenantId, f.planId]); }
    finally { releaseRead(); }
    const original = await reading;
    expect(original.plans.items[0].status).toBe('active');
    const current = await new AtendeLicenseConsoleService(new ConsoleRepository(pool)).list(f.context, f.productId);
    expect(current.plans.items[0].status).toBe('inactive');
  });
});
