import Link from "next/link";
import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { ProductNotFoundError, ProductRegistryService } from "@/application/products/product-registry-service";
import { resolveTenantContext } from "@/application/security/resolve-tenant-context";
import {
  ATENDE_LICENSE_PLANS, ATENDE_LICENSE_PRODUCT_SLUG, ATENDE_T12_SHA256, ATENDE_T12_VERSION, ATENDE_LICENSE_SOURCE_TYPE, ATENDE_LICENSE_SECRET_REF,
  AtendeLicenseDenied, requireAtendeLicenseAuthority,
} from "@/domain/billing/atende-native-license";
import { roleHasPermission } from "@/domain/security/permissions";
import { COMMAND_LICENSE_APPLY_SCHEMA } from "@/domain/integration/atendevendeia-license-contract";
import { AuthenticationRequiredError, PermissionDeniedError, TenantScopeRequiredError } from "@/domain/security/tenant-context";
import { atendeNativeLicenseService } from "@/infrastructure/billing/atende-native-license-composition";
import { PostgresProductRepository } from "@/infrastructure/products/postgres-product-repository";
import { AtendeLicensePanel } from "./atende-license-panel";
import { readAtendeLicenseView, type AtendeLicenseView } from "./license-view";

export default async function AtendeLicensesPage({ params }: { params: Promise<{ productId: string }> }) {
  let context;
  try {
    context = await resolveTenantContext(await headers());
    requireAtendeLicenseAuthority(context, false);
  } catch (error) {
    if (error instanceof AuthenticationRequiredError) redirect("/sign-in");
    if (error instanceof TenantScopeRequiredError) redirect("/onboarding");
    if (error instanceof PermissionDeniedError || error instanceof AtendeLicenseDenied) redirect("/dashboard");
    throw error;
  }
  const { productId } = await params;
  let product;
  try { product = await new ProductRegistryService(new PostgresProductRepository()).get(context, productId); }
  catch (error) { if (error instanceof ProductNotFoundError) notFound(); throw error; }
  if (product.slug !== ATENDE_LICENSE_PRODUCT_SLUG || product.status !== "active") notFound();

  let view: AtendeLicenseView | null = null;
  try { view = readAtendeLicenseView(await atendeNativeLicenseService.inspect(context, product.id)); }
  catch { /* Unknown data stays unavailable. No commercial record is inferred. */ }

  return <main className="dashboard-shell">
    <header className="dashboard-header">
      <div><span className="eyebrow">Command · Licenças AtendeVendeIA</span>
        <h1>Licenças · {product.name}</h1>
        <p>Aprove o vínculo comercial e acompanhe a aplicação dos direitos contratados.</p>
      </div>
      <Link className="button" href={`/dashboard/products/${product.id}/billing`}>Voltar ao billing do produto</Link>
    </header>
    <AtendeLicensePanel productId={product.id} initialView={view}
      canWrite={roleHasPermission(context.role, "commercial:write")}
      sourceContract={{ sourceType: ATENDE_LICENSE_SOURCE_TYPE, authoritativeDomain: "commercial-license", syncMode: "push",
        secretRef: ATENDE_LICENSE_SECRET_REF, mappingVersion: COMMAND_LICENSE_APPLY_SCHEMA }}
      catalog={{ version: ATENDE_T12_VERSION, sha256: ATENDE_T12_SHA256, plans: ATENDE_LICENSE_PLANS }} />
  </main>;
}
