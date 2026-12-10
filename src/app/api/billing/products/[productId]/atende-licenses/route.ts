import { headers } from "next/headers";
import { NextResponse } from "next/server";
import { resolveTenantContext } from "@/application/security/resolve-tenant-context";
import { verifyPasswordStepUp, StepUpRequiredError } from "@/application/security/password-step-up";
import { AtendeLicenseDenied, deny, nativeUuid, requireAtendeLicenseAuthority } from "@/domain/billing/atende-native-license";
import { CommandLicenseError, licenseExact, licenseObject, parseCommandLicenseJson } from "@/domain/integration/atendevendeia-license-contract";
import { AuthenticationRequiredError, PermissionDeniedError, TenantScopeRequiredError } from "@/domain/security/tenant-context";
import { atendeNativeLicenseService as service } from "@/infrastructure/billing/atende-native-license-composition";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
type Context = { params: Promise<{ productId: string }> };
const noStore = { "Cache-Control": "private, no-store, max-age=0", Vary: "Cookie" };
function failure(error: unknown) {
  if (error instanceof AuthenticationRequiredError) return NextResponse.json({ error: "security.authentication_required" }, { status: 401, headers: noStore });
  if (error instanceof PermissionDeniedError || error instanceof TenantScopeRequiredError || error instanceof StepUpRequiredError)
    return NextResponse.json({ error: "atende.license.fm_authority_required" }, { status: 403, headers: noStore });
  if (error instanceof AtendeLicenseDenied) return NextResponse.json({ error: error.message }, { status: error.status, headers: noStore });
  if (error instanceof CommandLicenseError) return NextResponse.json({ error: "atende.license.payload_invalid" }, { status: 400, headers: noStore });
  return NextResponse.json({ error: "atende.license.unavailable" }, { status: 503, headers: noStore });
}
async function boundedBody(request: Request): Promise<Record<string, unknown>> {
  if (request.headers.has("content-encoding") || new URL(request.url).search || !request.body ||
    !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(request.headers.get("content-type") ?? "")) deny("payload_invalid", 400);
  const reader = request.body.getReader(); const chunks: Uint8Array[] = []; let size = 0;
  try {
    for (;;) { const part = await reader.read(); if (part.done) break; size += part.value.byteLength;
      if (size > 16_384) deny("payload_too_large", 413); chunks.push(part.value); }
  } finally { void reader.cancel().catch(() => undefined); reader.releaseLock(); }
  const body = parseCommandLicenseJson(Buffer.concat(chunks, size));
  if (!licenseObject(body)) deny("payload_invalid", 400); return body;
}
export async function GET(request: Request, { params }: Context) {
  try {
    const context = await resolveTenantContext(await headers());
    requireAtendeLicenseAuthority(context, false);
    if (new URL(request.url).search) deny("payload_invalid", 400);
    const productId = (await params).productId; nativeUuid(productId);
    return NextResponse.json(await service.inspect(context, productId), { headers: noStore });
  } catch (error) { return failure(error); }
}
export async function POST(request: Request, { params }: Context) {
  try {
    const requestHeaders = await headers(), context = await resolveTenantContext(requestHeaders);
    requireAtendeLicenseAuthority(context, false);
    let expectedOrigin: string;
    try { expectedOrigin = new URL(process.env.BETTER_AUTH_URL ?? "").origin; }
    catch { return deny("origin_denied", 403); }
    if (request.headers.get("origin") !== expectedOrigin) deny("origin_denied", 403);
    const productId = (await params).productId; nativeUuid(productId);
    const body = await boundedBody(request);
    const action = body.action;
    const field = action === "publish_mapping" || action === "prepare" || action === "publish_cancellation_policy" || action === "schedule_cancellation" || action === "publish_suspend_policy" || action === "publish_suspend_due" || action === "request_suspension" || action === "retire_suspension" || action === "publish_migration_policy" || action === "prepare_migration" || action === "retire_migration" || action === "replace_migration" || action === "publish_restoration_policy" || action === "request_restoration" || action === "retire_restoration" || action === "schedule_lifecycle_job" || action === "cancel_lifecycle_job" || action === "disable_lifecycle_recovery" ? "input" :
      action === "verify_and_queue" || action === "verify_migration" ? "decisionId" : action === "dispatch" || action === "reconcile" || action === "retry_exact" || action === "fence_suspension" || action === "fence_migration" || action === "fence_restoration" ? "commandId" : null;
    if (!field || !licenseExact(body, ["action", "password", field]) || typeof body.password !== "string" || body.password.length > 128)
      deny("payload_invalid", 400);
    const proof = await verifyPasswordStepUp(requestHeaders, body.password);
    if (proof.userId !== context.userId) throw new StepUpRequiredError();
    const result = action === "publish_mapping" ? await service.publishMapping(context, proof, productId, body.input) :
      action === "prepare" ? await service.prepare(context, proof, productId, body.input) :
      action === "publish_cancellation_policy" ? await service.publishCancellationPolicy(context,proof,productId,body.input) :
      action === "schedule_cancellation" ? await service.scheduleCancellation(context,proof,productId,body.input) :
      action === "publish_suspend_policy" ? await service.publishSuspendPolicy(context,proof,productId,body.input) :
      action === "publish_suspend_due" ? await service.publishSuspendDue(context,proof,productId,body.input) :
      action === "request_suspension" ? await service.requestSuspension(context,proof,productId,body.input) :
      action === "retire_suspension" ? await service.retireSuspension(context,proof,productId,body.input) :
      action === "publish_migration_policy" ? await service.publishMigrationPolicy(context,proof,productId,body.input) :
      action === "prepare_migration" ? await service.prepareMigration(context,proof,productId,body.input) :
      action === "retire_migration" ? await service.retireMigration(context,proof,productId,body.input) :
      action === "replace_migration" ? await service.replaceMigration(context,proof,productId,body.input) :
      action === "verify_migration" ? await service.verifyMigration(context,proof,productId,body.decisionId as string) :
      action === "fence_migration" ? await service.fenceMigration(context,proof,productId,body.commandId as string) :
      action === "publish_restoration_policy" ? await service.publishRestorationPolicy(context,proof,productId,body.input) :
      action === "request_restoration" ? await service.requestRestoration(context,proof,productId,body.input) :
      action === "retire_restoration" ? await service.retireRestoration(context,proof,productId,body.input) :
      action === "fence_restoration" ? await service.fenceRestoration(context,proof,productId,body.commandId as string) :
      action === "schedule_lifecycle_job" ? await service.scheduleLifecycleJob(context,proof,productId,body.input) :
      action === "cancel_lifecycle_job" ? await service.cancelLifecycleJob(context,proof,productId,body.input) :
      action === "disable_lifecycle_recovery" ? await service.disableLifecycleRecovery(context,proof,productId,body.input) :
      action === "verify_and_queue" ? await service.verifyAndQueue(context, proof, productId, body.decisionId as string) :
      action === "dispatch" ? await service.dispatch(context, proof, productId, body.commandId as string) :
      action === "fence_suspension" ? await service.fenceSuspension(context,proof,productId,body.commandId as string) :
      action === "retry_exact" ? await service.retryExact(context, proof, productId, body.commandId as string) :
      await service.reconcile(context, proof, productId, body.commandId as string);
    return NextResponse.json({ result }, { headers: noStore });
  } catch (error) { return failure(error); }
}
