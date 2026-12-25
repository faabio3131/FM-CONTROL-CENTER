import { NextResponse } from "next/server";
import type { TenantContext } from "@/domain/security/tenant-context";
import { resolveTenantContext } from "@/application/security/resolve-tenant-context";
import { verifyPasswordStepUp, StepUpRequiredError } from "@/application/security/password-step-up";
import { requirePermission, AuthenticationRequiredError, PermissionDeniedError, TenantScopeRequiredError } from "@/domain/security/tenant-context";
import { BodyTooLargeError, readLimitedBody } from "@/infrastructure/http/read-limited-body";
import { NfcoreCommandCommerce } from "@/application/billing/nfcore-command-commerce";
import { NfcoreCommerceError } from "@/domain/billing/nfcore-command-commerce";

const headers = { "cache-control": "no-store" };

/** Shared guard for FM NFCore commerce admin mutations: owner/admin of the NFCore
 * billing tenant and product, billing:write, explicit approval word and password step-up. */
export async function nfcoreAdminMutation(request: Request, requestHeaders: Headers, productId: string,
  approval: string, fields: readonly string[],
  run: (commerce: NfcoreCommandCommerce, context: TenantContext, body: Record<string, unknown>) => Promise<unknown>) {
  try {
    const context = await resolveTenantContext(requestHeaders);
    requirePermission(context, "billing:write");
    if ((context.role !== "owner" && context.role !== "admin") ||
        context.tenantId !== process.env.FMCC_NFCORE_BILLING_TENANT_ID || productId !== process.env.FMCC_NFCORE_PRODUCT_ID)
      return NextResponse.json({ error: "billing.nfcore_scope_denied" }, { status: 403, headers });
    let raw: unknown;
    try { raw = JSON.parse(await readLimitedBody(request, 2048)); }
    catch (error) { return NextResponse.json({ error: "billing.nfcore_input_invalid" }, { status: error instanceof BodyTooLargeError ? 413 : 400, headers }); }
    if (!raw || typeof raw !== "object" || Array.isArray(raw))
      return NextResponse.json({ error: "billing.nfcore_input_invalid" }, { status: 400, headers });
    const body = raw as Record<string, unknown>;
    const expected = ["approval", "password", ...fields].sort();
    if (JSON.stringify(Object.keys(body).sort()) !== JSON.stringify(expected) || body.approval !== approval ||
        typeof body.password !== "string" || !body.password.trim() ||
        fields.some(field => typeof body[field] !== "string"))
      return NextResponse.json({ error: "billing.nfcore_approval_required" }, { status: 400, headers });
    const proof = await verifyPasswordStepUp(requestHeaders, body.password);
    if (proof.userId !== context.userId)
      return NextResponse.json({ error: "security.step_up_required" }, { status: 403, headers });
    const result = await run(new NfcoreCommandCommerce(), context, body);
    return NextResponse.json(result, { headers });
  } catch (error) {
    if (error instanceof AuthenticationRequiredError)
      return NextResponse.json({ error: "security.authentication_required" }, { status: 401, headers });
    if (error instanceof PermissionDeniedError || error instanceof TenantScopeRequiredError || error instanceof StepUpRequiredError)
      return NextResponse.json({ error: "security.step_up_required" }, { status: 403, headers });
    if (error instanceof NfcoreCommerceError)
      return NextResponse.json({ error: error.code }, { status: 409, headers });
    return NextResponse.json({ error: "billing.nfcore_unavailable" }, { status: 503, headers });
  }
}
