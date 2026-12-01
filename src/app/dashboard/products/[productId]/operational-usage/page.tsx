import Link from "next/link";
import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { and, desc, eq, inArray } from "drizzle-orm";
import { projectOperationalUsage, quotaView } from "@/application/integration/universal-usage-projection";
import { universalSaasProfileForProduct, sourceMatchesAdapter, profileForSourceType } from "@/application/integration/saas-adapter-profiles";
import { projectOperationalUsageCoverage } from "@/application/integration/operational-usage-coverage";
import { ATENDEVENDEIA_USAGE_SOURCE_TYPE } from "@/domain/integration/atendevendeia-read-contract";
import { AtendeVendeiaOperationalUsageConnector } from "@/infrastructure/integration/atendevendeia-read-connectors";
import type { AtendeVendeiaQuotaSnapshot } from "@/domain/integration/atendevendeia-read-contract";
import { parseAtendeVendeiaUsage } from "@/infrastructure/integration/atendevendeia-read-parsers";
import { SourceRegistryService } from "@/application/integration/source-registry-service";
import { ProductNotFoundError, ProductRegistryService } from "@/application/products/product-registry-service";
import { resolveTenantContext } from "@/application/security/resolve-tenant-context";
import { roleHasPermission } from "@/domain/security/permissions";
import { AuthenticationRequiredError, TenantScopeRequiredError } from "@/domain/security/tenant-context";
import { db } from "@/infrastructure/db/client";
import { canonicalFacts } from "@/infrastructure/db/platform-schema";
import { PostgresSourceRepository } from "@/infrastructure/integration/postgres-repositories";
import { PostgresProductRepository } from "@/infrastructure/products/postgres-product-repository";

export const dynamic = "force-dynamic";
const MAX_ROWS = 80;

function when(value: Date) {
  return new Intl.DateTimeFormat("pt-BR", {
    dateStyle: "short", timeStyle: "short", timeZone: "America/Sao_Paulo",
  }).format(value);
}

export default async function OperationalUsagePage({
  params,
}: { params: Promise<{ productId: string }> }) {
  let context;
  try { context = await resolveTenantContext(await headers()); }
  catch (error) {
    if (error instanceof AuthenticationRequiredError) redirect("/sign-in");
    if (error instanceof TenantScopeRequiredError) redirect("/onboarding");
    throw error;
  }

  if ((context.role !== "owner" && context.role !== "admin") ||
    !roleHasPermission(context.role, "product:read") ||
    !roleHasPermission(context.role, "source:read") ||
    !roleHasPermission(context.role, "metric:read")) {
    redirect("/dashboard");
  }

  const { productId } = await params;
  const products = new PostgresProductRepository();
  let product;
  try { product = await new ProductRegistryService(products).get(context, productId); }
  catch (error) {
    if (error instanceof ProductNotFoundError) notFound();
    throw error;
  }
  // Defensive scope check even if the product repository is compromised.
  if (product.tenantId !== context.tenantId || product.status !== "active") notFound();
  const profile = universalSaasProfileForProduct(product.slug);
  const allSources = await new SourceRegistryService(new PostgresSourceRepository(), products).list(context);
  const bound = profile ? allSources.filter(source =>
    source.tenantId === context.tenantId && source.productId === product.id &&
    sourceMatchesAdapter(source, profile)
  ) : [];
  const observations = bound.length ? await db.select({
    id: canonicalFacts.id,
    sourceId: canonicalFacts.sourceId,
    payload: canonicalFacts.payload,
    sourceTimestamp: canonicalFacts.sourceTimestamp,
    ingestedAt: canonicalFacts.ingestedAt,
  }).from(canonicalFacts).where(and(
    eq(canonicalFacts.tenantId, context.tenantId),
    eq(canonicalFacts.productId, product.id),
    eq(canonicalFacts.factType, "saas.usage.snapshot.v1"),
    inArray(canonicalFacts.sourceId, bound.map(source => source.id)),
  )).orderBy(desc(canonicalFacts.ingestedAt), desc(canonicalFacts.id)).limit(MAX_ROWS + 1) : [];

  const rows = observations.slice(0, MAX_ROWS).map(item => ({
    ...item,
    data: projectOperationalUsage(item.payload),
  })).filter(item => item.data !== null);
  const nativeProfile = product.slug === "atendevendeia" ? profileForSourceType(ATENDEVENDEIA_USAGE_SOURCE_TYPE) : undefined;
  const nativeSources = nativeProfile ? allSources.filter(source => source.tenantId === context.tenantId &&
    source.productId === product.id && sourceMatchesAdapter(source, nativeProfile)) : [];
  const quotaSources=nativeSources.filter(source=>source.config.quotaEnabled===true);
  let quotaSnapshot:AtendeVendeiaQuotaSnapshot|null=null;
  if(quotaSources.length===1&&roleHasPermission(context.role,"integration:read")){
    try{quotaSnapshot=await new AtendeVendeiaOperationalUsageConnector().quotaSnapshot({tenantId:context.tenantId,correlationId:context.correlationId,timeoutMs:8000},quotaSources[0]);}catch{/* Unavailable is not zero. */}
  }
  const nativeObservations = nativeSources.length ? await db.select({
    id: canonicalFacts.id, payload: canonicalFacts.payload, sourceTimestamp: canonicalFacts.sourceTimestamp,
    ingestedAt: canonicalFacts.ingestedAt,
  }).from(canonicalFacts).where(and(
    eq(canonicalFacts.tenantId, context.tenantId), eq(canonicalFacts.productId, product.id),
    eq(canonicalFacts.mappingVersion, ATENDEVENDEIA_USAGE_SOURCE_TYPE),
    eq(canonicalFacts.factType, "atendevendeia.operational_usage.snapshot"),
    inArray(canonicalFacts.sourceId, nativeSources.map(source => source.id)),
  )).orderBy(desc(canonicalFacts.ingestedAt), desc(canonicalFacts.id)).limit(21) : [];
  const nativeRows = nativeObservations.slice(0, 20).flatMap(item => {
    try {
      const snapshot = parseAtendeVendeiaUsage(item.payload, item.sourceTimestamp.toISOString(), Number(item.payload.window_days));
      return [{ ...item, coverage: projectOperationalUsageCoverage(ATENDEVENDEIA_USAGE_SOURCE_TYPE, snapshot) }];
    } catch { return []; }
  });

  return <main className="dashboard-shell">
    <header className="dashboard-header">
      <div>
        <span className="eyebrow">FM Command · Consumo operacional por SaaS</span>
        <h1>{product.name}</h1>
        <p>Leitura dos fatos de uso recebidos pelo contrato de cada fonte.
          Esta tela não calcula faturas, não autoriza emissão e não altera contratos.</p>
      </div>
      <div>
        <Link className="button" href="/dashboard/sources">Gerenciar fontes</Link>
        <Link className="button" href={`/dashboard/products/${product.id}`}>Voltar ao produto</Link>
      </div>
    </header>
    <section className="foundation-grid" aria-label="Estado da integração">
      <article><strong>Contrato</strong><span>{nativeProfile ? "AtendeVendeIA nativo assinado; universal independente" : "FMCC SaaS Usage v1"} · somente leitura</span></article>
      <article><strong>Fonte vinculada</strong><span>{bound.length + nativeSources.length
        ? `${bound.length + nativeSources.length} fonte(s) registrada(s)` : "Não configurada"}</span></article>
      <article><strong>Fatos disponíveis</strong><span>{observations.length + nativeObservations.length
        ? "Observações locais, não certificação financeira"
        : "Sem evidência registrada"}</span></article>
      <article><strong>Autoridade</strong><span>Consumo reportado pelo SaaS, não pelo gateway</span></article>
    </section>
    {nativeProfile ? <section className="executive-section" aria-label="Quotas transacionais AtendeVendeIA">
      <div className="section-heading"><div><span className="eyebrow">C05 · Autoridade local</span><h2>Quotas e consumo mensal</h2></div><p>Somente leitura; limites e reservas são aplicados no SaaS.</p></div>
      {!quotaSnapshot?<p role="status">Quotas indisponíveis. Exigem fonte única autorizada para C05; ausência de leitura não significa consumo zero.</p>:<>
        <p>Período UTC: {quotaSnapshot.period_key} · observado {when(new Date(quotaSnapshot.as_of))}</p>
        <div className="product-grid">{quotaSnapshot.tenants.map(tenant=><article className="product-card" key={tenant.tenantId}>
          <strong>Tenant externo: {tenant.tenantId}</strong><small>{tenant.active?"Assinatura ativa":"Assinatura inativa ou ausente"}</small>
          {tenant.metrics.map(m=><div key={m.metric} className="fmcc-universal-usage-metric" data-severity={m.blocked?"critical":m.thresholds.includes(90)?"warning":m.thresholds.includes(70)?"warning":"normal"}>
            <span>{({aiActions:"Ações de IA",followUps:"Follow-ups",recoveryActions:"Recuperação"})[m.metric]}</span>
            <strong>{m.used.toLocaleString("pt-BR")} / {m.limit===null?"indisponível":m.limit.toLocaleString("pt-BR")}</strong>
            <small>{m.blocked?"Bloqueado":m.thresholds.length?"Alerta "+m.thresholds.at(-1)+"%":"Dentro do limite"}</small>
            {m.limit!==null&&m.limit>0?<progress max={100} value={Math.min(100,m.used/m.limit*100)} aria-label={m.metric+" — consumo"}/>:null}
          </div>)}
        </article>)}</div>
      </>}
    </section>:null}
    {nativeProfile ? <section className="executive-section" aria-label="Consumo nativo AtendeVendeIA">
      <div className="section-heading">
        <div><span className="eyebrow">AtendeVendeIA · eventos registrados</span><h2>Retratos de consumo operacional</h2></div>
        <p>Até 20 observações recentes. Janelas podem se sobrepor e não são somadas.</p>
      </div>
      {!nativeSources.length ? <div className="panel" role="status"><p>A fonte nativa AtendeVendeIA ainda não está cadastrada.</p>
        <p>Conecte o perfil AtendeVendeIA — Consumo Operacional em Fontes e Integrações. O contrato universal usa outra autenticação e não é inferido desta conexão.</p></div>
        : !nativeRows.length ? <div className="panel" role="status"><p>Nenhuma observação nativa válida disponível. Verifique a conexão e a sincronização; ausência de evidência não significa consumo zero.</p></div>
        : <div className="product-grid">{nativeRows.map(row => <article className="product-card" key={row.id}>
          <strong>Eventos registrados · {row.coverage.windowDays} dias</strong>
          <small>Observado: {when(row.sourceTimestamp)} · Ingerido: {when(row.ingestedAt)}</small>
          <small>Contrato: {row.coverage.contract}</small>
          <ul className="fmcc-source-coverage-list">{row.coverage.summary.map(item => <li key={item.code}>
            <span>{item.label}</span><strong>{item.count.toLocaleString("pt-BR")}</strong>
          </li>)}</ul>
          {row.coverage.notes?.map(note => <small key={note}>{note}</small>)}
        </article>)}</div>}
      {nativeObservations.length > 20 ? <p role="status">Há observações anteriores fora deste recorte.</p> : null}
    </section> : null}
    {!bound.length && nativeProfile ? null : !bound.length ? <section className="panel" role="status">
      <h2>Consumo ainda não conectado</h2>
      <p>Cadastre a fonte universal deste produto em Fontes e Integrações, configure
        o token exclusivo na infraestrutura FM e valide o endpoint autenticado do SaaS.
        Nenhuma medição será inventada antes disso.</p>
    </section> : !rows.length ? <section className="panel" role="status">
      <h2>Sem observações válidas</h2>
      <p>A fonte está cadastrada, mas ainda não existem fatos de uso válidos.
        Verifique a conexão e a primeira sincronização. Desconhecido não significa consumo zero.</p>
    </section> : <>
      <section className="executive-section">
        <div className="section-heading">
          <div><span className="eyebrow">Telemetria SaaS</span><h2>Consumo informado por tenant</h2></div>
          <p>Últimos {rows.length} registros recebidos, ordenados por ingestão.
            Registros históricos podem repetir o mesmo tenant em períodos distintos; não são somados.</p>
        </div>
        <div className="product-grid">
          {rows.map(row => <article className="product-card" key={row.id}>
            <strong>Tenant externo: {row.data!.externalTenantRef}</strong>
            <small>Período: {row.data!.periodStart} → {row.data!.periodEnd}</small>
            <small>Observado: {when(row.sourceTimestamp)} · Ingerido: {when(row.ingestedAt)}</small>
            <small>Fonte interna: {row.sourceId} · Qualidade: reportado, não conciliado financeiramente</small>
            {row.data!.metrics.length ? row.data!.metrics.map(m => {
              const quota = quotaView(m);
              return <div className="fmcc-universal-usage-metric" data-severity={quota.severity} key={m.metricId}>
                <span>{m.metricId} ({m.unit === "tokens" ? "tokens" : "unidades"})</span>
                <strong>{quota.text}</strong>
                {quota.percentage !== null ? <progress
                  max={100} value={Math.min(100,quota.percentage)}
                  aria-label={`${m.metricId}: ${quota.percentage}% da quota informada`}/> : null}
              </div>;
            }) : <p>Nenhuma medição reportada para esta janela.</p>}
          </article>)}
        </div>
        {observations.length > MAX_ROWS ? <p role="status">
          Existem observações anteriores não exibidas neste recorte. Não inferir
          quantidade total, cobrança ou consumo agregado a partir desta página.
        </p> : null}
      </section>
    </>}
  </main>;
}
