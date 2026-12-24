import { monthKey, monthLabel, monthRange, toFiniteNumber, type ChartSeries } from "./chart-model";

/** Subconjunto de MetricView usado pelos gráficos (sem acoplar a camada de aplicação). */
export interface MetricHistoryPoint {
  readonly value: string | null;
  readonly currency?: string;
  readonly periodStart?: Date;
  readonly periodEnd?: Date;
  readonly asOf?: Date;
  readonly computedAt: Date;
}

export interface ProductHistory {
  readonly productId: string;
  readonly productName: string;
  readonly values: readonly MetricHistoryPoint[];
}

export interface CurrencySeriesResult {
  readonly currency: string | null;
  readonly labels: readonly string[];
  readonly series: readonly ChartSeries[];
  /** Moedas presentes que NÃO entram no gráfico (sem câmbio implícito). */
  readonly excludedCurrencies: readonly string[];
}

function referenceDate(value: MetricHistoryPoint): Date {
  return value.periodStart ?? value.asOf ?? value.periodEnd ?? value.computedAt;
}

/**
 * Monta séries mensais por produto para UMA moeda.
 * - Escolhe a moeda com mais pontos reais; outras moedas ficam listadas à parte, nunca somadas.
 * - Recomputações do mesmo mês: vale a de `computedAt` mais recente.
 * - Mês sem valor governado = `null` (lacuna), nunca zero.
 */
export function buildMonthlyCurrencySeries(
  histories: readonly ProductHistory[],
  colors: readonly string[],
  limit = 12,
): CurrencySeriesResult {
  const counts = new Map<string, number>();
  for (const history of histories) {
    for (const value of history.values) {
      if (!value.currency || toFiniteNumber(value.value) === null) continue;
      counts.set(value.currency, (counts.get(value.currency) ?? 0) + 1);
    }
  }
  const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const currency = ranked[0]?.[0] ?? null;
  const excludedCurrencies = ranked.slice(1).map(([code]) => code);
  if (!currency) return { currency: null, labels: [], series: [], excludedCurrencies: [] };

  const perProduct = histories.map((history) => {
    const byMonth = new Map<string, MetricHistoryPoint>();
    for (const value of history.values) {
      if (value.currency !== currency) continue;
      const key = monthKey(referenceDate(value));
      const previous = byMonth.get(key);
      if (!previous || previous.computedAt < value.computedAt) byMonth.set(key, value);
    }
    return { history, byMonth };
  });

  const keys = monthRange(perProduct.flatMap(({ byMonth }) => [...byMonth.keys()]), limit);
  const series: ChartSeries[] = perProduct
    .filter(({ byMonth }) => [...byMonth.values()].some((value) => toFiniteNumber(value.value) !== null))
    .map(({ history, byMonth }, index) => ({
      id: history.productId,
      name: history.productName,
      color: colors[index % colors.length],
      points: keys.map((key) => ({ key, label: monthLabel(key), value: toFiniteNumber(byMonth.get(key)?.value) })),
    }));

  return { currency, labels: keys.map(monthLabel), series, excludedCurrencies };
}
