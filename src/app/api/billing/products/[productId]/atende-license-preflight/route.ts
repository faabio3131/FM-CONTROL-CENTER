import { headers } from "next/headers";
import { NextResponse } from "next/server";
import {
  AtendeLicensePreflightDenied,
  AtendeLicensePreflightInputError,
  AtendeLicensePreflightService,
} from "@/application/billing/atende-license-preflight-service";
import { resolveTenantContext } from "@/application/security/resolve-tenant-context";
import {
  AuthenticationRequiredError,
  PermissionDeniedError,
  TenantScopeRequiredError,
  requirePermission,
} from "@/domain/security/tenant-context";
import { PostgresAtendeLicensePreflightRepository } from "@/infrastructure/billing/postgres-atende-license-preflight-repository";

export const dynamic = "force-dynamic";
const privateHeaders = { "Cache-Control": "private, no-store, max-age=0", Vary: "Cookie" };

/** Reads canonical FM billing only. Never contacts a SaaS/PSP or queues a license. */
export async function GET(request: Request, { params }: { params: Promise<{ productId: string }> }) {
  try {
    const context = await resolveTenantContext(await headers());
    requirePermission(context, "billing:read");
    const query = new URL(request.url).searchParams;
    const allowed = new Set(["subscriptionId", "invoiceId"]);
    if ([...query.keys()].some(key => !allowed.has(key)) ||
        [...allowed].some(key => query.getAll(key).length !== 1)) {
      throw new AtendeLicensePreflightInputError();
    }
    const { productId } = await params;
    const data = await new AtendeLicensePreflightService(
      new PostgresAtendeLicensePreflightRepository(),
    ).inspect(context, {
      productId,
      subscriptionId: query.get("subscriptionId")!,
      invoiceId: query.get("invoiceId")!,
    });
    return NextResponse.json(data, { headers: privateHeaders });
  } catch (error) {
    const status = error instanceof AuthenticationRequiredError ? 401
      : error instanceof PermissionDeniedError || error instanceof TenantScopeRequiredError ||
        error instanceof AtendeLicensePreflightDenied ? 403
      : error instanceof AtendeLicensePreflightInputError ? 400 : 503;
    const code = status === 401 ? "billing.authentication_required"
      : status === 403 ? "billing.atende_preflight_denied"
      : status === 400 ? "billing.atende_preflight_input_invalid"
      : "billing.atende_preflight_unavailable";
    return NextResponse.json({ error: code }, { status, headers: privateHeaders });
  }
}
