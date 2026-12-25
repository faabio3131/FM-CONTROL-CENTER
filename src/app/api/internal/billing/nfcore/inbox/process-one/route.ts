import { NextResponse } from "next/server";
import { verifyScheduledWorkerBearer } from "@/application/security/verify-scheduled-worker-bearer";
import { NfcoreCommandCommerce } from "@/application/billing/nfcore-command-commerce";

export const dynamic = "force-dynamic";

/** Machine-only: authenticated Cakto readback of one observation. OFF unless FM enables it. */
export async function POST(request: Request) {
  if (process.env.FMCC_NFCORE_COMMERCE_WORKER_ENABLED !== "YES")
    return NextResponse.json({ error: "billing.nfcore_worker_disabled" }, { status: 503 });
  const workerSecret = process.env.FMCC_NFCORE_COMMERCE_WORKER_SECRET;
  if (workerSecret && [
    process.env.FMCC_NFCORE_CAKTO_WEBHOOK_SECRET, process.env.FMCC_CAKTO_WEBHOOK_SECRET,
    process.env.FMCC_CAKTO_READ_CLIENT_SECRET, process.env.FMCC_IRON_OUTBOX_WORKER_SECRET,
    process.env.FMCC_NFCORE_CHECKOUT_SECRET_BASE64, process.env.FMCC_NFCORE_EVENTS_SECRET_BASE64,
  ].some(other => Boolean(other) && other === workerSecret))
    return NextResponse.json({ error: "billing.nfcore_worker_secret_not_segregated" }, { status: 503 });
  if (!verifyScheduledWorkerBearer(request.headers.get("authorization"), workerSecret))
    return NextResponse.json({ error: "billing.nfcore_worker_unauthorized" }, { status: 401 });
  try {
    const result = await new NfcoreCommandCommerce().processInboxOne();
    return NextResponse.json({ result }, { headers: { "cache-control": "no-store" } });
  } catch {
    return NextResponse.json({ error: "billing.nfcore_worker_unavailable" }, { status: 503 });
  }
}
