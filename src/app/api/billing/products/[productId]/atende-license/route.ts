import { headers } from "next/headers";
import { NextResponse } from "next/server";
import { resolveTenantContext } from "@/application/security/resolve-tenant-context";
import { verifyPasswordStepUp, StepUpRequiredError } from "@/application/security/password-step-up";
import { AuthenticationRequiredError, PermissionDeniedError, TenantScopeRequiredError, requirePermission } from "@/domain/security/tenant-context";
import { isAtendeLicenseUuid } from "@/domain/billing/atende-license-contract";
import { AtendeLicenseSourceConflict, AtendeLicenseSourceDenied, type AtendeLicenseSourceService } from "@/application/billing/atende-license-source-service";
import { AtendeLicenseDispatchDenied } from "@/application/billing/atende-license-dispatcher";
import { composeAtendeLicenseOperations } from "@/infrastructure/billing/atende-license-composition";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
const noStore = { "Cache-Control": "private, no-store, max-age=0", Vary: "Cookie" };
const reply = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: noStore });
const actions = ["register_binding", "revoke_binding", "register_mapping", "register_contract", "observe_payment", "prepare_first_grant", "retry_same_command", "process_one", "reconcile_receipt"] as const;
type SourceInput<K extends keyof AtendeLicenseSourceService> = AtendeLicenseSourceService[K] extends (...args: infer A) => unknown ? A[2] : never;

/** Restricted operator ingress. No scheduler is installed by this feature.
 * Mutations require a current session, corporate scope and fresh password proof. */
export async function POST(request: Request, { params }: { params: Promise<{ productId: string }> }) {
  if (process.env.FMCC_ATENDE_LICENSE_OPERATIONS_ENABLED !== "true") return reply({ error: "billing.atende_license_operations_disabled" }, 503);
  try {
    const requestHeaders = await headers(), context = await resolveTenantContext(requestHeaders);
    requirePermission(context, "billing:write");
    if (!process.env.FM_COMMAND_PLATFORM_ORGANIZATION_ID || context.tenantId !== process.env.FM_COMMAND_PLATFORM_ORGANIZATION_ID ||
      !["owner", "admin"].includes(context.role)) return reply({ error: "billing.atende_license_scope_denied" }, 403);
    const expectedOrigin = new URL(process.env.BETTER_AUTH_URL ?? "").origin;
    if (request.headers.get("origin") !== expectedOrigin) return reply({ error: "billing.atende_license_origin_denied" }, 403);
    if (request.headers.has("content-encoding") || !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(request.headers.get("content-type") ?? "") ||
      new URL(request.url).search || !request.body) return reply({ error: "billing.atende_license_input_invalid" }, 400);
    const reader = request.body.getReader();
    let size = 0; const chunks: Uint8Array[] = [];
    try {
      for (;;) {
        const next = await reader.read(); if (next.done) break;
        size += next.value.byteLength;
        if (size > 16_384) { await reader.cancel(); return reply({ error: "billing.atende_license_input_invalid" }, 413); }
        chunks.push(next.value);
      }
    } finally { reader.releaseLock(); }
    let body: unknown;
    try { body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))); }
    catch { return reply({ error: "billing.atende_license_input_invalid" }, 400); }
    if (!body || typeof body !== "object" || Array.isArray(body)) return reply({ error: "billing.atende_license_input_invalid" }, 400);
    const b = body as Record<string, unknown>;
    if (Object.keys(b).sort().join("|") !== "action|input|password" || typeof b.password !== "string" ||
      typeof b.action !== "string" || !(actions as readonly string[]).includes(b.action) ||
      !b.input || typeof b.input !== "object" || Array.isArray(b.input) || Object.hasOwn(b.input, "productId")) {
      return reply({ error: "billing.atende_license_input_invalid" }, 400);
    }
    const { productId } = await params;
    if (!isAtendeLicenseUuid(productId)) return reply({ error: "billing.atende_license_input_invalid" }, 400);
    const proof = await verifyPasswordStepUp(requestHeaders, b.password);
    if (proof.userId !== context.userId) throw new StepUpRequiredError();
    const input = { ...b.input, productId }, { source, dispatcher } = composeAtendeLicenseOperations();
    let result: unknown;
    switch (b.action) {
      case "register_binding": result = await source.registerWriteBinding(context, proof, input as SourceInput<"registerWriteBinding">); break;
      case "revoke_binding": result = await source.revokeWriteBinding(context, proof, input as SourceInput<"revokeWriteBinding">); break;
      case "register_mapping": result = await source.registerPlanMapping(context, proof, input as SourceInput<"registerPlanMapping">); break;
      case "register_contract": result = await source.registerContract(context, proof, input as SourceInput<"registerContract">); break;
      case "observe_payment": result = await source.observePayment(context, proof, input as SourceInput<"observePayment">); break;
      case "prepare_first_grant": result = await source.prepareFirstGrant(context, proof, input as SourceInput<"prepareFirstGrant">); break;
      case "retry_same_command": result = await source.retrySameCommand(context, proof, input as SourceInput<"retrySameCommand">); break;
      default: {
        if (Object.keys(input).sort().join("|") !== "outboxId|productId" || !("outboxId" in input) || !isAtendeLicenseUuid(input.outboxId)) return reply({ error: "billing.atende_license_input_invalid" }, 400);
        const selected = { productId, outboxId: input.outboxId };
        result = b.action === "process_one" ? await dispatcher.processOne(context, proof, selected) : await dispatcher.reconcile(context, proof, selected);
      }
    }
    return reply({ result });
  } catch (error) {
    if (error instanceof AuthenticationRequiredError || error instanceof TenantScopeRequiredError) return reply({ error: "security.authentication_required" }, 401);
    if (error instanceof AtendeLicenseSourceConflict) return reply({ error: "billing.atende_license_conflict" }, 409);
    if (error instanceof PermissionDeniedError || error instanceof StepUpRequiredError || error instanceof AtendeLicenseSourceDenied ||
      error instanceof AtendeLicenseDispatchDenied) return reply({ error: "billing.atende_license_operation_denied" }, 403);
    // Persistence can fail after the consumer has committed. An unexpected
    // infrastructure error must never be presented as proof of non-application.
    return reply({ error: "billing.atende_license_operation_unconfirmed" }, 503);
  }
}
