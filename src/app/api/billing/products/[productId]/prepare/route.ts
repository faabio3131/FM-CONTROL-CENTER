import { headers } from "next/headers";
import { AtendeLicenseDenied, deny, nativeUuid, requireAtendeLicenseAuthority } from "@/domain/billing/atende-native-license";
import { licenseExact } from "@/domain/integration/atendevendeia-license-contract";
import { NextResponse } from "next/server";
import { recordAuditEvent } from "@/application/audit/record-audit-event";
import { BillingProductInputError, ProductBillingAuthorityService } from "@/application/billing/product-billing-authority-service";
import { resolveTenantContext } from "@/application/security/resolve-tenant-context";
import { StepUpRequiredError, verifyPasswordStepUp } from "@/application/security/password-step-up";
import { AuthenticationRequiredError, PermissionDeniedError, TenantScopeRequiredError } from "@/domain/security/tenant-context";
import { PostgresProductBillingAuthorityRepository } from "@/infrastructure/billing/postgres-product-billing-authority-repository";

function securityResponse(error: unknown) {
  if (error instanceof AuthenticationRequiredError) return NextResponse.json({ error: error.message }, { status: 401 });
  if (error instanceof TenantScopeRequiredError || error instanceof PermissionDeniedError || error instanceof StepUpRequiredError)
    return NextResponse.json({ error: error.message }, { status: 403 });
  return null;
}

export async function POST(request: Request, { params }: { params: Promise<{ productId: string }> }) {
  let context: Awaited<ReturnType<typeof resolveTenantContext>> | undefined;
  let renewal = false;
  const noStore = { "Cache-Control": "private, no-store, max-age=0", Vary: "Cookie" };
  try {
    const requestHeaders = await headers();
    context = await resolveTenantContext(requestHeaders);
    if (context.role !== "owner" && context.role !== "admin")
      return NextResponse.json({ error: "billing.admin_required" }, { status: 403 });

    const idempotencyKey = requestHeaders.get("x-idempotency-key")?.trim() ?? "";
    const body: unknown = await request.json();
    if (!body || typeof body !== "object" || Array.isArray(body))
      return NextResponse.json({ error: "billing.product_input_invalid" }, { status: 400 });
    const input = body as Record<string, unknown>;
    renewal = Object.hasOwn(input, "renewal");
    if (renewal) {
      requireAtendeLicenseAuthority(context, false);
      let expectedOrigin: string;
      try { expectedOrigin = new URL(process.env.BETTER_AUTH_URL ?? "").origin; }
      catch { return deny("origin_denied", 403); }
      if (request.headers.get("origin") !== expectedOrigin) deny("origin_denied", 403);
      if (!licenseExact(input, ["password", "externalTenantId", "planCode", "renewal"]) ||
        !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(request.headers.get("content-type") ?? ""))
        deny("payload_invalid", 400);
    }
    if (typeof input.password !== "string" || typeof input.externalTenantId !== "string" || typeof input.planCode !== "string")
      return NextResponse.json({ error: "billing.product_input_invalid" }, { status: 400 });

    const proof = await verifyPasswordStepUp(requestHeaders, input.password);
    if (proof.userId !== context.userId)
      return NextResponse.json({ error: "security.step_up_required" }, { status: 403 });

    const { productId } = await params;
    if (renewal) {
      nativeUuid(productId);
      requireAtendeLicenseAuthority(context, true, proof);
    }
    const prepared = await new ProductBillingAuthorityService(new PostgresProductBillingAuthorityRepository()).prepareSubscriptionInvoice(
      context,
      productId,
      { externalTenantId: input.externalTenantId, planCode: input.planCode, idempotencyKey, ...(Object.hasOwn(input,"renewal")?{renewal:input.renewal}:{}) },
    );
    await recordAuditEvent(context, {
      action: "billing.subscription_invoice.prepare",
      resourceType: "billing_invoice",
      resourceId: prepared.invoiceId,
      result: "success",
      metadata: {
        productId,
        customerId: prepared.customerId,
        subscriptionId: prepared.subscriptionId,
        planCode: prepared.planCode,
        amountMinor: prepared.amountMinor,
        gatewayAccountId: prepared.gatewayAccountId,
        idempotentReplay: prepared.idempotentReplay,
        ...(Object.hasOwn(input,"renewal")?{renewal:input.renewal}:{}),
      },
    });
    return NextResponse.json(prepared, { status: prepared.idempotentReplay ? 200 : 201, headers: noStore });
  } catch (error) {
    const response = securityResponse(error);
    if (response) return response;
    if (error instanceof AtendeLicenseDenied)
      return NextResponse.json({ error: error.message }, { status: error.status, headers: noStore });
    if (renewal) {
      const code = error instanceof Error && /^billing\.[a-z0-9_]+$/.test(error.message)
        ? error.message : "billing.prepare_failed";
      return NextResponse.json({ error: code }, { status: error instanceof BillingProductInputError ? 400 : 409, headers: noStore });
    }
    if (error instanceof BillingProductInputError)
      return NextResponse.json({ error: error.message }, { status: 400 });
    return NextResponse.json({ error: error instanceof Error ? error.message : "billing.prepare_failed" }, { status: 409 });
  }
}
