import { headers } from 'next/headers';
import { NextResponse } from 'next/server';
import { resolveTenantContext } from '@/application/security/resolve-tenant-context';
import { AuthenticationRequiredError, PermissionDeniedError, TenantScopeRequiredError } from '@/domain/security/tenant-context';
import { AtendeLicenseConsoleService, AtendeLicenseConsoleDenied, AtendeLicenseConsoleInputError } from '@/application/billing/atende-license-console-service';
import { PostgresAtendeLicenseConsoleRepository } from '@/infrastructure/billing/postgres-atende-license-console';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
const privateHeaders = { 'Cache-Control': 'private, no-store, max-age=0', Vary: 'Cookie' };

/** The status route never runs an operation, refreshes payment evidence or
 * contacts a remote tenant. Selection and tenant authority are server-owned. */
export async function GET(request: Request, { params }: { params: Promise<{ productId: string }> }) {
  try {
    const context = await resolveTenantContext(await headers());
    if (new URL(request.url).search) throw new AtendeLicenseConsoleInputError();
    const { productId } = await params;
    const result = await new AtendeLicenseConsoleService(new PostgresAtendeLicenseConsoleRepository()).list(context, productId);
    return NextResponse.json(result, { headers: privateHeaders });
  } catch (error) {
    const status = error instanceof AuthenticationRequiredError ? 401
      : error instanceof PermissionDeniedError || error instanceof TenantScopeRequiredError || error instanceof AtendeLicenseConsoleDenied ? 403
      : error instanceof AtendeLicenseConsoleInputError ? 400 : 503;
    const code = status === 401 ? 'billing.authentication_required' : status === 403 ? 'billing.atende_license_console_denied'
      : status === 400 ? 'billing.atende_license_console_input_invalid' : 'billing.atende_license_console_unavailable';
    return NextResponse.json({ error: code }, { status, headers: privateHeaders });
  }
}
