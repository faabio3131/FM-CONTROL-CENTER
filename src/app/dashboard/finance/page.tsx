import Link from "next/link";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { FinancialIntelligenceService } from "@/application/finance/financial-intelligence-service";
import { MetricService } from "@/application/metrics/metric-service";
import { resolveTenantContext } from "@/application/security/resolve-tenant-context";
import { AuthenticationRequiredError, TenantScopeRequiredError } from "@/domain/security/tenant-context";
import { PostgresMetricStore } from "@/infrastructure/metrics/postgres-metric-store";
import { PostgresProductRepository } from "@/infrastructure/products/postgres-product-repository";
import { ProductRegistryService } from "@/application/products/product-registry-service";
import { CHART_COLORS, GroupedBarChart, type BarGroup } from "@/presentation/charts/command-charts";
import { toFiniteNumber } from "@/presentation/charts/chart-model";
import { rotuloAutoridadeFonte } from "@/presentation/pt-br";

function displayValue(value: string | null, unit: string, currency?: string) {
  if (value === null) return "Indisponível";
  if (unit === "currency" && currency) {
    const numeric = toFiniteNumber(value);
    if (numeric === null) return "Indisponível";
    try { return new Intl.NumberFormat("pt-BR", { style: "currency", currency }).format(numeric); }
    catch { return `${value} ${currency}`; }
  }
  return value;
}

type ProductMetric = Awaited<ReturnType<MetricService["query"]>>;

function samePeriod(a: NonNullable<ProductMetric>, b: NonNullable<ProductMetric>) {
  return a.periodStart?.getTime() === b.periodStart?.getTime() && a.periodEnd?.getTime() === b.periodEnd?.getTime();
}

export default async function FinancePage() {
  let context;
  try { context = await resolveTenantContext(await headers()); }
  catch (error) {
    if (error instanceof AuthenticationRequiredError) redirect("/sign-in");
    if (error instanceof TenantScopeRequiredError) redirect("/onboarding");
    throw error;
  }

  const metricService = new MetricService(new PostgresMetricStore());
  const productRepository = new PostgresProductRepository();
  const overview = await new FinancialIntelligenceService(metricService, productRepository).overview(context);

  // Comparação por produto: faturamento emitido × caixa recebido, só na mesma moeda e no mesmo período.
  const products = (await new ProductRegistryService(productRepository).list(context)).slice(0, 8);
  const productPairs = await Promise.all(products.map(async (product) => {
    const [billed, collected] = await Promise.all([
      metricService.query(context, "billing.gross_billed", product.id).catch(() => null),
      metricService.query(context, "revenue.cash_collected", product.id).catch(() => null),
    ]);
    return { product, billed, collected };
  }));
  const currencyCounts = new Map<string, number>();
  for (const { billed, collected } of productPairs) {
    for (const value of [billed, collected]) if (value?.currency && toFiniteNumber(value.value) !== null) currencyCounts.set(value.currency, (currencyCounts.get(value.currency) ?? 0) + 1);
  }
  const chartCurrency = [...currencyCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
  const otherCurrencies = [...currencyCounts.keys()].filter((code) => code !== chartCurrency);
  const comparisonGroups: BarGroup[] = productPairs.map(({ product, billed, collected }) => {
    const comparable = billed && collected && billed.currency === collected.currency && samePeriod(billed, collected);
    const bar = (name: string, color: string, value: ProductMetric) => {
      const numeric = value ? toFiniteNumber(value.value) : null;
      if (!value || numeric === null) return { name, color, value: null, note: "sem dado governado" };
      if (value.currency !== chartCurrency) return { name, color, value: null, note: `moeda ${value.currency ?? "não informada"} não é somada` };
      if (billed && collected && !comparable) return { name, color, value: null, note: "período ou moeda incompatível com a outra métrica" };
      return { name, color, value: numeric };
    };
    return {
      label: product.name,
      bars: [bar("Faturamento emitido", CHART_COLORS[0], billed), bar("Caixa recebido", CHART_COLORS[1], collected)],
    };
  });

  return (
    <main className="dashboard-shell dashboard-shell-compact">
      <header className="dashboard-header">
        <div>
          <span className="eyebrow">F12 · Financeiro e Unit Economics</span>
          <h1>Inteligência financeira governada</h1>
          <p>Ausência de fonte permanece indisponível. Nenhum valor financeiro é estimado pelo Core.</p>
        </div>
        <Link href="/dashboard">Voltar</Link>
      </header>

      <section className="metric-grid">
        {overview.metrics.map(({ target, status, value }) => (
          <article className="metric-card" key={target.metricId}>
            <span className="metric-label">{target.displayName}</span>
            <strong>{status === "pending_semantics" ? "Semântica pendente" : value ? displayValue(value.value, value.unit, value.currency) : "Indisponível"}</strong>
            <small>{status === "pending_semantics" ? "Valor não exibido até a aprovação do contrato semântico" : value ? `Fonte: ${rotuloAutoridadeFonte(value.sourceAuthority)}` : "Fonte ainda não conectada"}</small>
          </article>
        ))}
      </section>

      <section className="panel fm-chart-panel" aria-labelledby="finance-product-comparison-title">
        <div className="section-heading">
          <div>
            <span className="eyebrow">Por produto · última leitura governada</span>
            <h2 id="finance-product-comparison-title">Faturamento emitido × caixa recebido</h2>
          </div>
          <p>{chartCurrency ? `Valores em ${chartCurrency}.` : "Sem moeda governada disponível."} Métricas distintas, lado a lado, sem soma entre elas.</p>
        </div>
        <GroupedBarChart
          title="Faturamento emitido e caixa recebido por produto"
          groups={comparisonGroups}
          currency={chartCurrency}
          emptyReason={products.length ? "Nenhum produto tem faturamento ou caixa governado ainda." : "Nenhum produto configurado no escopo autorizado."}
        />
        {otherCurrencies.length ? (
          <p className="fm-chart-note">Valores em {otherCurrencies.join(", ")} ficam fora do gráfico: moedas diferentes não são somadas nem convertidas.</p>
        ) : null}
      </section>

      <section className="panel">
        <h2>Resultado operacional</h2>
        {overview.operatingResult.status === "available" ? (
          <p>
            <strong>{displayValue(overview.operatingResult.value, "currency", overview.operatingResult.currency)}</strong>
            {" · "}
            {overview.operatingResult.direction === "profit" ? "resultado positivo" : overview.operatingResult.direction === "loss" ? "resultado negativo" : "equilíbrio"}
          </p>
        ) : (
          <p>Indisponível até existirem caixa recebido e custos governados, na mesma moeda e período compatível.</p>
        )}
      </section>

      <section className="panel">
        <h2>Unit economics</h2>
        <p>CAC, LTV, payback, ARPU e margem permanecem como semântica pendente até que numerador, denominador, população, período e política de cálculo sejam aprovados.</p>
      </section>
    </main>
  );
}
