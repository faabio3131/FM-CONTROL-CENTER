import { FMCC_IRON_PRODUCT_SLUG } from "@/domain/billing/iron-product-identity";
import Link from "next/link";
import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { SourceRegistryService } from "@/application/integration/source-registry-service";
import { ProductNotFoundError, ProductRegistryService } from "@/application/products/product-registry-service";
import { resolveTenantContext } from "@/application/security/resolve-tenant-context";
import { roleHasPermission } from "@/domain/security/permissions";
import {
  AuthenticationRequiredError,
  TenantScopeRequiredError,
} from "@/domain/security/tenant-context";
import { KORDENA_COMMERCIAL_SOURCE_TYPE } from "@/infrastructure/integration/kordena-commercial-connector";
import { PostgresSourceRepository } from "@/infrastructure/integration/postgres-repositories";
import { PostgresProductRepository } from "@/infrastructure/products/postgres-product-repository";
import { KordenaBillingControlService } from "@/application/integration/kordena-billing-control-service";
import { BillingControlPanel } from "./billing-control-panel";
import { IronCaktoRouteForm } from "./iron-cakto-route-form";
import { readIronCaktoRoute, type IronCaktoRouteState } from "@/infrastructure/billing/postgres-iron-cakto-route";
import { IronPayerEnrollmentPanel } from "./iron-payer-enrollment-panel";
import { IronCommercialPlansPanel } from "./iron-commercial-plans-panel";
import { IronEntitlementsGovernancePanel } from "./iron-entitlements-governance-panel";
import { IronLegacyLimitsPanel } from "./iron-legacy-limits-panel";
import { ProductBillingAuthorityService, type BillingProductPlanView, type BillingProductRouteView } from "@/application/billing/product-billing-authority-service";
import { PostgresProductBillingAuthorityRepository } from "@/infrastructure/billing/postgres-product-billing-authority-repository";
import { PostgresIronPlanMappingRepository } from "@/infrastructure/billing/postgres-iron-plan-mapping-repository";
import type { IronVersionedPlanMapping } from "@/domain/billing/iron-versioned-plan-mapping";
import { IronCommercialConnector, IRON_COMMERCIAL_SOURCE_TYPE, IRON_COMMERCIAL_SECRET_REF, environmentIronControlTenantId, type IronPublishedPlanVersion } from "@/infrastructure/integration/iron-commercial-connector";
import { AtendeLicensePreflightService } from "@/application/billing/atende-license-preflight-service";
import { PostgresAtendeLicensePreflightRepository } from "@/infrastructure/billing/postgres-atende-license-preflight-repository";
import { AtendeLicensePreflightPanel } from "./atende-license-preflight-panel";
import { AtendeLicenseConsoleService } from "@/application/billing/atende-license-console-service";
import { PostgresAtendeLicenseConsoleRepository } from "@/infrastructure/billing/postgres-atende-license-console";
import type { AtendeLicenseConsoleStatus } from "@/domain/billing/atende-license-console";
import { AtendeLicenseOperationsPanel } from "./atende-license-operations-panel";

export default async function ProductBillingPage({
  params,
  searchParams,
}: {
  params: Promise<{ productId: string }>;
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  let context;
  try {
    context = await resolveTenantContext(await headers());
  } catch (error) {
    if (error instanceof AuthenticationRequiredError) redirect("/sign-in");
    if (error instanceof TenantScopeRequiredError) redirect("/onboarding");
    throw error;
  }

  if (!roleHasPermission(context.role, "billing:read")) {
    redirect("/dashboard");
  }

  const { productId } = await params;
  const products = new PostgresProductRepository();
  const productService = new ProductRegistryService(products);
  let product;
  try {
    product = await productService.get(context, productId);
  } catch (error) {
    if (error instanceof ProductNotFoundError) notFound();
    throw error;
  }

  const sourceService = new SourceRegistryService(
    new PostgresSourceRepository(),
    products,
  );
  const sources = await sourceService.list(context);
  const source = sources.find(
    (item) =>
      item.productId === product.id &&
      item.sourceType === KORDENA_COMMERCIAL_SOURCE_TYPE,
  );

  const isIron = product.slug === FMCC_IRON_PRODUCT_SLUG;
  const ironSources = isIron ? sources.filter(item =>
    item.productId===product.id && item.name==="IRON FIT CORE Commercial" &&
    item.sourceType===IRON_COMMERCIAL_SOURCE_TYPE &&
    item.secretRef===IRON_COMMERCIAL_SECRET_REF &&
    item.authoritativeDomain==="commercial" &&
    context.tenantId===environmentIronControlTenantId(),
  ) : [];
  let ironAcademies: {id:string;name:string}[] = [];
  let ironUnavailable = false;
  if(isIron && ironSources.length===1){
    try{
      const snapshot=await new IronCommercialConnector().snapshot({
        tenantId:context.tenantId,correlationId:context.correlationId,timeoutMs:8000,
      },ironSources[0]);
      const idPattern=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
      ironAcademies=snapshot.customers.filter(row=>
        typeof row.tenant_id==="string" && idPattern.test(row.tenant_id) &&
        typeof row.name==="string" && row.name.length>0 && row.active===true,
      ).map(row=>({id:String(row.tenant_id),name:String(row.name)}));
      if(new Set(ironAcademies.map(gym=>gym.id)).size!==ironAcademies.length){
        ironUnavailable=true;ironAcademies=[];
      }
    }catch{ironUnavailable=true;}
  }

  let ironPlans: readonly BillingProductPlanView[] = [];
  let ironPlansAvailable = false;
  let ironMappings: readonly IronVersionedPlanMapping[] = [];
  let ironMappingsAvailable = false;
  if (isIron) {
    try {
      ironPlans = await new ProductBillingAuthorityService(
        new PostgresProductBillingAuthorityRepository(),
      ).listPlans(context, product.id);
      ironPlansAvailable = true;
    } catch {
      // Read-only panel must never present an unknown plan catalog as empty.
    }
    if (ironSources.length === 1) {
      try {
        ironMappings = await new PostgresIronPlanMappingRepository().list(
          context.tenantId, product.id, ironSources[0].id,
        );
        ironMappingsAvailable = true;
      } catch {
        // Keep the source failure explicit; no mapping is inferred.
      }
    }
  }

  let ironCaktoRoute: IronCaktoRouteState | "unavailable" = "unavailable";
  if (isIron) {
    try { ironCaktoRoute = await readIronCaktoRoute(context.tenantId, product.id); }
    catch { /* unknown route state is never shown as missing */ }
  }

  // Generic FM billing is the authority for ALL other SaaS products too.
  // Read-only introspection never derives a price from a remote connector.
  let genericPlans: readonly BillingProductPlanView[] | null = null;
  let genericRoute: BillingProductRouteView | null | undefined;
  if (!isIron) {
    const billing = new ProductBillingAuthorityService(
      new PostgresProductBillingAuthorityRepository(),
    );
    try {
      [genericPlans, genericRoute] = await Promise.all([
        billing.listPlans(context, product.id),
        billing.getRoute(context, product.id),
      ]);
    } catch {
      genericPlans = null;
      genericRoute = undefined;
    }
  }

  let publishedIronPlans: readonly IronPublishedPlanVersion[] = [];
  let publishedIronPlansAvailable = false;
  if (isIron && ironSources.length === 1) {
    try {
      const catalog = await new IronCommercialConnector().publishedPlanVersions({
        tenantId: context.tenantId, correlationId: context.correlationId, timeoutMs: 8000,
      }, ironSources[0]);
      if (!catalog.truncated) {
        publishedIronPlans = catalog.plans;
        publishedIronPlansAvailable = true;
      }
    } catch {
      // If the S2S contract is missing or invalid, writes remain unavailable.
    }
  }

  let overview = null;
  let upstreamError: string | null = null;
  if (source) {
    try {
      overview = await new KordenaBillingControlService().overview(
        context,
        source.id,
      );
    } catch {
      upstreamError =
        "A fonte comercial do produto existe, mas o control plane de billing ainda não respondeu.";
    }
  }

  // This diagnostic is limited to the FM organization and never invokes a
  // connector. The service repeats authorization and canonical scope checks.
  const showAtendePreflight = product.slug === "atendevendeia" &&
    context.tenantId === process.env.FM_COMMAND_PLATFORM_ORGANIZATION_ID &&
    (context.role === "owner" || context.role === "admin");
  let atendeCandidates: Awaited<ReturnType<AtendeLicensePreflightService["listCandidates"]>> | null = null;
  let atendeReport: Awaited<ReturnType<AtendeLicensePreflightService["inspect"]>> | null = null;
  let atendeError: string | null = null;
  let atendeSelected: string | undefined;
  let atendeConsoleStatus: AtendeLicenseConsoleStatus | null = null;
  if (showAtendePreflight) {
    const preflight = new AtendeLicensePreflightService(new PostgresAtendeLicensePreflightRepository());
    try {
      const [candidates, consoleStatus] = await Promise.allSettled([
        preflight.listCandidates(context, product.id),
        new AtendeLicenseConsoleService(new PostgresAtendeLicenseConsoleRepository()).list(context, product.id),
      ]);
      if (consoleStatus.status === "fulfilled") atendeConsoleStatus = consoleStatus.value;
      if (candidates.status !== "fulfilled") throw candidates.reason;
      atendeCandidates = candidates.value;
      const selection = (await searchParams)?.c04Selection;
      if (selection !== undefined) {
        const uuid = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
        const match = typeof selection === "string" ? new RegExp(`^(${uuid})\\.(${uuid})$`, "i").exec(selection) : null;
        if (!match) {
          atendeError = "Selecione uma fatura válida deste produto para verificar os vínculos.";
        } else {
          // A form option is only a selector. inspect() revalidates all IDs
          // from an independently authorized, consistent database snapshot.
          atendeReport = await preflight.inspect(context, {
            productId: product.id, subscriptionId: match[1], invoiceId: match[2],
          });
          if (atendeCandidates.items.some(item => `${item.subscriptionId}.${item.invoiceId}` === match[0]))
            atendeSelected = match[0];
        }
      }
    } catch {
      atendeReport = null;
      atendeError = "Não foi possível comprovar este vínculo comercial. Confira a seleção e tente novamente.";
    }
  }

  return (
    <main className="dashboard-shell">
      <header className="dashboard-header">
        <div>
          <span className="eyebrow">Command · Billing SaaS</span>
          <h1>Billing e Recebimentos · {product.name}</h1>
          <p>
            Configure a conta recebedora da FM por produto. Credenciais permanecem
            protegidas e não são exibidas nesta interface.
          </p>
        </div>
        <Link className="button" href={`/dashboard/products/${product.id}`}>
          Voltar ao produto
        </Link>
      </header>

      <section className="foundation-grid" aria-label="Princípios do billing SaaS">
        <article>
          <strong>Segregação</strong>
          <span>Recebimentos isolados por produto e cliente</span>
        </article>
        <article>
          <strong>Titular</strong>
          <span>Pessoa Física ou Pessoa Jurídica configurável</span>
        </article>
        <article>
          <strong>Segredos</strong>
          <span>Somente Vault; nunca exibidos novamente</span>
        </article>
        <article>
          <strong>Produção</strong>
          <span>Ativação somente após teste de conexão válido</span>
        </article>
      </section>

      {isIron ? <IronCaktoRouteForm productId={product.id} state={ironCaktoRoute}
        canWrite={roleHasPermission(context.role,"billing:write") && (context.role==="owner"||context.role==="admin")} /> : null}
      {!isIron ? (
        <section className="executive-section" aria-label="Planos FM por produto">
          <div className="section-heading">
            <div><span className="eyebrow">Control Plane FM · C01/C03</span><h2>Planos e cobrança central</h2></div>
            <p>Este é o cadastro financeiro canônico do Command, separado do uso e da emissão fiscal no SaaS.</p>
          </div>
          <div className="panel">
            <h3>Planos financeiros cadastrados</h3>
            {genericPlans === null ? <p role="status">Catálogo indisponível: não foi possível ler o billing canônico.</p>
              : genericPlans.length === 0 ? <p>Nenhum plano FM cadastrado para este produto. Valores não são presumidos a partir do marketing do SaaS.</p>
              : <div className="foundation-grid">{genericPlans.map(plan => <article key={plan.id}>
                  <strong>{plan.name} · {plan.planCode}</strong>
                  <span>{new Intl.NumberFormat("pt-BR", {style:"currency",currency:"BRL"}).format(plan.amountMinor / 100)}
                    {" · "}{plan.interval === "monthly" ? "Mensal" : "Anual"}</span>
                  <span>{plan.status === "active" ? "Ativo no cadastro FM" : "Inativo no cadastro FM"}</span>
                </article>)}</div>}
            <p>Plano ativo não comprova checkout, gateway, assinatura, pagamento recebido ou ativação no SaaS.</p>
          </div>
          <div className="panel">
            <h3>Roteamento de cobrança</h3>
            {genericRoute === undefined ? <p role="status">Consulta do gateway indisponível.</p>
              : genericRoute === null ? <p>Nenhuma conta de gateway vinculada neste produto.</p>
              : <>
                <p>Provider: {genericRoute.provider} · Ambiente: {genericRoute.environment}</p>
                <p>Estado: {genericRoute.status === "enabled" ? "Habilitado no cadastro FM" : "Desabilitado"}</p>
              </>}
            <p>Não há ativação automática de cobrança ou alteração de contrato neste painel.</p>
          </div>
        </section>
      ) : null}

      {showAtendePreflight ? <AtendeLicensePreflightPanel
        productId={product.id} candidates={atendeCandidates} report={atendeReport}
        error={atendeError} selected={atendeSelected}
      /> : null}
      {showAtendePreflight ? <AtendeLicenseOperationsPanel productId={product.id} initialStatus={atendeConsoleStatus} /> : null}

      {isIron ? (
        ironPlansAvailable ? (
          <IronCommercialPlansPanel
            productId={product.id}
            plans={ironPlans}
            mappings={ironMappings}
            mappingAvailable={ironMappingsAvailable}
            canWrite={roleHasPermission(context.role,"billing:write") &&
              (context.role==="owner"||context.role==="admin")}
            publishedIronPlans={publishedIronPlans}
            publishedIronPlansAvailable={publishedIronPlansAvailable}
          />
        ) : (
          <section className="panel"><h2>Planos indisponíveis</h2>
            <p>Não foi possível consultar o cadastro canônico de planos do Command.</p>
          </section>
        )
      ) : null}

      {isIron ? <IronEntitlementsGovernancePanel
        productId={product.id}
        canWrite={roleHasPermission(context.role,"billing:write") &&
          (context.role==="owner" || context.role==="admin")}
      /> : null}
      {isIron ? <IronLegacyLimitsPanel productId={product.id}
        canWrite={roleHasPermission(context.role,"billing:write") &&
          (context.role==="owner" || context.role==="admin")} /> : null}

      {isIron ? (
        ironSources.length!==1 || ironUnavailable ? (
          <section className="panel">
            <h2>Cadastro financeiro indisponível</h2>
            <p>O vínculo canônico com o IRON precisa estar disponível e ser único. Nenhum pagador será cadastrado sem essa verificação.</p>
          </section>
        ) : (
          <IronPayerEnrollmentPanel
            productId={product.id}
            academies={ironAcademies}
            canWrite={roleHasPermission(context.role,"billing:write") &&
              (context.role==="owner"||context.role==="admin")}
            enabled={process.env.FMCC_IRON_ASAAS_PAYER_ENROLLMENT_ENABLED==="YES"}
          />
        )
      ) : product.slug !== "kordena" ? (
        <section className="panel">
          <h2>Control plane do SaaS em preparação</h2>
          <p>A estrutura de planos e gateway está acima no Command. A emissão e as assinaturas externas exigem integração autenticada específica; não são presumidas pelo cadastro financeiro.</p>
          <Link className="button" href="/dashboard/sources">Gerenciar integração do SaaS</Link>
        </section>
      ) : !source ? (
        <section className="panel">
          <h2>Fonte comercial não conectada</h2>
          <p>
            Conecte primeiro a fonte comercial deste produto em Fontes e
            Integrações. Nenhuma configuração financeira será presumida.
          </p>
          <Link className="button" href="/dashboard/sources">
            Abrir Fontes e Integrações
          </Link>
        </section>
      ) : overview ? (
        <BillingControlPanel
          sourceId={source.id}
          productCode={product.slug.toUpperCase()}
          initialOverview={overview}
          canWrite={roleHasPermission(context.role, "billing:write")}
        />
      ) : (
        <section className="panel">
          <h2>Billing indisponível</h2>
          <p>{upstreamError}</p>
        </section>
      )}
    </main>
  );
}
