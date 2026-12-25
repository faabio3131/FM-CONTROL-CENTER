import { headers } from "next/headers";
import { nfcoreAdminMutation } from "@/application/billing/nfcore-admin-route";

export const dynamic = "force-dynamic";

/** Publishes the configured NFCore Cakto offers as canonical FM plans (no price rewrite). */
export async function POST(request: Request, { params }: { params: Promise<{ productId: string }> }) {
  const { productId } = await params;
  return nfcoreAdminMutation(request, await headers(), productId, "PUBLICAR_PLANOS_NFCORE", [],
    (commerce, context) => commerce.publishPlans(context));
}
