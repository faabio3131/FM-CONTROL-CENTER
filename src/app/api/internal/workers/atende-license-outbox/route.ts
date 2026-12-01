import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { atendeNativeLicenseService } from "@/infrastructure/billing/atende-native-license-composition";

export const runtime = "nodejs";
const noStore = { "Cache-Control": "no-store" };
export async function POST(request: Request) {
  const expected = process.env.FMCC_ATENDEVENDEIA_LICENSE_WORKER_TOKEN;
  if (process.env.FMCC_ATENDEVENDEIA_LICENSE_WORKER_ENABLED !== "true" ||
    process.env.FMCC_ATENDEVENDEIA_LICENSE_ENABLED !== "true" || !expected || !/^[\x21-\x7e]{40,512}$/.test(expected))
    return NextResponse.json({ error: "atende.license.worker_disabled" }, { status: 503, headers: noStore });
  const supplied = request.headers.get("authorization") ?? "", wanted = `Bearer ${expected}`;
  if (Buffer.byteLength(supplied) !== Buffer.byteLength(wanted) || !timingSafeEqual(Buffer.from(supplied), Buffer.from(wanted)))
    return NextResponse.json({ error: "security.authentication_required" }, { status: 401, headers: noStore });
  // Internal authority is server-owned. A body cannot select another tenant/command/provider.
  if (request.body) { void request.body.cancel().catch(() => undefined);
    return NextResponse.json({ error: "atende.license.worker_body_forbidden" }, { status: 400, headers: noStore }); }
  try { return NextResponse.json(await atendeNativeLicenseService.runWorker(), { headers: noStore }); }
  catch { return NextResponse.json({ error: "atende.license.worker_unavailable" }, { status: 503, headers: noStore }); }
}
