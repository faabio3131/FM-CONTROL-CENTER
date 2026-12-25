import { NextResponse } from "next/server";
import { NfcoreCommandCommerce } from "@/application/billing/nfcore-command-commerce";
import { NfcoreCommerceError } from "@/domain/billing/nfcore-command-commerce";

export const dynamic = "force-dynamic";
const headers = { "cache-control": "no-store", "referrer-policy": "no-referrer" };

/** Public hand-off from the NFCore purchase button. Only an NFCore-signed,
 * unexpired (acquisition, plan, price) tuple reaches the Cakto checkout. */
export async function GET(request: Request) {
  const query = new URL(request.url).searchParams;
  try {
    const checkoutUrl = await new NfcoreCommandCommerce().startCheckout(query);
    return NextResponse.redirect(checkoutUrl, { status: 303, headers });
  } catch (error) {
    const code = error instanceof NfcoreCommerceError &&
      ["nfcore.handoff_invalid", "nfcore.handoff_expired"].includes(error.code)
      ? error.code : "nfcore.checkout_unavailable";
    // Never reveal acquisition existence, configuration or provider state.
    return NextResponse.json({ error: code }, { status: code === "nfcore.checkout_unavailable" ? 409 : 400, headers });
  }
}
