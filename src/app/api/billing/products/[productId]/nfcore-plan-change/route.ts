import { headers } from "next/headers";
import { nfcoreAdminMutation } from "@/application/billing/nfcore-admin-route";

export const dynamic = "force-dynamic";

/** FM approves an NFCore plan change; the buyer pays the target Cakto offer and only then NFCore switches plan and quotas. */
export async function POST(request: Request, { params }: { params: Promise<{ productId: string }> }) {
  const { productId } = await params;
  return nfcoreAdminMutation(request, await headers(), productId, "TROCAR_PLANO_NFCORE",
    ["subscriptionId", "targetPlanId", "targetPriceId"],
    (commerce, context, body) => commerce.requestPlanChange(context, {
      subscriptionId: String(body.subscriptionId), targetPlanId: String(body.targetPlanId),
      targetPriceId: String(body.targetPriceId) }));
}
