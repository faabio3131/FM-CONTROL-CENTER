import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ session: vi.fn(), read: vi.fn() }));
vi.mock('next/headers', () => ({ headers: async () => new Headers({ cookie: 'synthetic-session' }) }));
vi.mock('@/application/security/resolve-tenant-context', () => ({ resolveTenantContext: mocks.session }));
vi.mock('@/infrastructure/billing/postgres-atende-license-console', () => ({ PostgresAtendeLicenseConsoleRepository: class { read = mocks.read; } }));
import { GET } from '@/app/api/billing/products/[productId]/atende-license/status/route';
import { AuthenticationRequiredError } from '@/domain/security/tenant-context';
import { atendeConsoleSnapshotFixture, consoleIds } from './fixtures/atende-license-console.fixture';
const context = { tenantId: consoleIds.tenant, userId: 'synthetic-console-owner', role: 'owner', correlationId: 'synthetic-console' };
const params = { params: Promise.resolve({ productId: consoleIds.product }) };
const request = (query = '') => new Request(`https://command.example/api/billing/products/${consoleIds.product}/atende-license/status${query}`);
beforeEach(() => {
  vi.stubEnv('FM_COMMAND_PLATFORM_ORGANIZATION_ID', consoleIds.tenant);
  mocks.session.mockResolvedValue(context); mocks.read.mockResolvedValue(atendeConsoleSnapshotFixture());
});
afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks(); });
describe('native license status GET', () => {
  it('requires an authenticated session before reading', async () => {
    mocks.session.mockRejectedValue(new AuthenticationRequiredError());
    const response = await GET(request(), params);
    expect(response.status).toBe(401); expect(mocks.read).not.toHaveBeenCalled();
    expect(response.headers.get('cache-control')).toContain('no-store');
  });
  it.each([{ ...context, tenantId: 'foreign' }, { ...context, role: 'viewer' }])('enforces corporate billing authority server-side', async caller => {
    mocks.session.mockResolvedValue(caller);
    expect((await GET(request(), params)).status).toBe(403); expect(mocks.read).not.toHaveBeenCalled();
  });
  it('rejects any query override and invalid product path before querying the repository', async () => {
    expect((await GET(request('?tenantId=foreign'), params)).status).toBe(400);
    expect((await GET(request(), { params: Promise.resolve({ productId: 'not-a-uuid' }) })).status).toBe(400);
    expect(mocks.read).not.toHaveBeenCalled();
  });
  it('returns a private minimal DTO bound to the route product', async () => {
    const response = await GET(request(), params), body = await response.json();
    expect(response.status).toBe(200); expect(response.headers.get('vary')).toBe('Cookie');
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(body).toMatchObject({ productId: consoleIds.product, currentEntitlement: 'not_observed' });
    expect(mocks.read).toHaveBeenCalledExactlyOnceWith(consoleIds.tenant, consoleIds.product);
    expect(JSON.stringify(body)).not.toMatch(/bodySha256|receiptScope|secretRef|providerCustomerRef|password/);
  });
  it('rejects a mixed-tenant repository result without revealing its fields', async () => {
    const snapshot = atendeConsoleSnapshotFixture();
    mocks.read.mockResolvedValue({ ...snapshot, subscriptions: [{ ...snapshot.subscriptions[0], tenantId: 'foreign', localTenantId: 'DO_NOT_DISCLOSE' }] });
    const response = await GET(request(), params); expect(response.status).toBe(403);
    expect(await response.text()).not.toContain('DO_NOT_DISCLOSE');
  });
  it('returns unavailable instead of empty success and does not echo exception metadata', async () => {
    mocks.read.mockRejectedValue(new Error('SYNTHETIC_PASSWORD_AND_PROVIDER_REF'));
    const response = await GET(request(), params); expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'billing.atende_license_console_unavailable' });
  });
});
