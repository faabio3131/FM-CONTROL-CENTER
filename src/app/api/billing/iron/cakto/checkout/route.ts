import { NextResponse } from "next/server";
import { resolveTenantContext } from "@/application/security/resolve-tenant-context";
import { verifyPasswordStepUp } from "@/application/security/password-step-up";
import { requirePermission } from "@/domain/security/tenant-context";
import { BodyTooLargeError, readLimitedBody } from "@/infrastructure/http/read-limited-body";
import { CaktoIronProductBilling } from "@/application/billing/cakto-iron-product-billing";

export const dynamic = "force-dynamic";
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Operator-assisted first-client checkout, using an already prepared canonical invoice. */
export async function POST(request: Request) {
  try {
    const context = await resolveTenantContext(request.headers);
    if ((context.role !== "owner" && context.role !== "admin") ||
        !process.env.FMCC_IRON_BILLING_TENANT_ID ||
        context.tenantId !== process.env.FMCC_IRON_BILLING_TENANT_ID)
      return NextResponse.json({ error: "billing.admin_required" }, { status: 403 });
    requirePermission(context, "billing:write");
    let raw: unknown;
    try { raw = JSON.parse(await readLimitedBody(request, 2048)); }
    catch (error) { return NextResponse.json({ error: "billing.input_invalid" },
      { status: error instanceof BodyTooLargeError ? 413 : 400 }); }
    if (!raw || typeof raw !== "object" || Array.isArray(raw))
      return NextResponse.json({ error: "billing.input_invalid" }, { status: 400 });
    const body = raw as Record<string, unknown>;
    if (Object.keys(body).length !== 2 || typeof body.invoiceId !== "string" ||
        !ID.test(body.invoiceId) || typeof body.password !== "string")
      return NextResponse.json({ error: "billing.input_invalid" }, { status: 400 });
    const proof = await verifyPasswordStepUp(request.headers, body.password);
    if (proof.userId !== context.userId)
      return NextResponse.json({ error: "security.step_up_required" }, { status: 403 });
    const checkoutUrl = await new CaktoIronProductBilling().checkoutUrl(body.invoiceId);
    return NextResponse.json({ checkoutUrl }, { headers: { "cache-control": "no-store" } });
  } catch {
    // Never leak canonical invoice existence, tenant identity or payment secret.
    return NextResponse.json({ error: "billing.checkout_unavailable" }, { status: 409 });
  }
}
