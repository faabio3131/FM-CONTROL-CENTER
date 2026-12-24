import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  contiguousRuns,
  gapBands,
  hasPlottableTrend,
  monthRange,
  niceMax,
  ringArcs,
  toFiniteNumber,
  type ChartSeries,
} from "../src/presentation/charts/chart-model";
import { buildMonthlyCurrencySeries } from "../src/presentation/charts/metric-series";

function source(path: string) {
  return readFileSync(resolve(process.cwd(), path), "utf8");
}

const point = (key: string, value: number | null) => ({ key, label: key, value });

describe("Visual Premium Obsidian — modelo de gráficos fail-closed", () => {
  it("ausência nunca vira zero", () => {
    expect(toFiniteNumber(null)).toBeNull();
    expect(toFiniteNumber(undefined)).toBeNull();
    expect(toFiniteNumber("")).toBeNull();
    expect(toFiniteNumber("abc")).toBeNull();
    expect(toFiniteNumber("Infinity")).toBeNull();
    expect(toFiniteNumber("0")).toBe(0);
    expect(toFiniteNumber("1250.50")).toBe(1250.5);
  });

  it("valor nulo interrompe a linha e gera faixa de lacuna com o nome da série", () => {
    const series: ChartSeries[] = [
      { id: "a", name: "Kordena", color: "#22D3EE", points: [point("1", 10), point("2", 12), point("3", 13), point("4", 15)] },
      { id: "b", name: "IRON", color: "#3B82F6", points: [point("1", 5), point("2", null), point("3", null), point("4", 7)] },
    ];
    expect(contiguousRuns(series[1].points)).toEqual([[0], [3]]);
    expect(gapBands(series, 4)).toEqual([{ fromIndex: 1, toIndex: 2, seriesNames: ["IRON"] }]);
  });

  it("sem dois pontos reais não há tendência (estado Indisponível)", () => {
    expect(hasPlottableTrend([{ id: "a", name: "A", color: "#000", points: [point("1", null), point("2", 3)] }])).toBe(false);
    expect(hasPlottableTrend([])).toBe(false);
  });

  it("eixo e anel derivam só de valores reais", () => {
    expect(niceMax([])).toBe(1);
    expect(niceMax([34_500])).toBe(50_000);
    expect(ringArcs([{ label: "x", value: 0, color: "#000" }]).arcs).toEqual([]);
    const { total, arcs } = ringArcs([{ label: "a", value: 3, color: "#000" }, { label: "b", value: 1, color: "#111" }]);
    expect(total).toBe(4);
    expect(arcs.map((arc) => arc.fraction)).toEqual([0.75, 0.25]);
  });

  it("meses ausentes ficam no eixo como lacuna", () => {
    expect(monthRange(["2026-08", "2026-11"])).toEqual(["2026-08", "2026-09", "2026-10", "2026-11"]);
  });

  it("série mensal separa moedas, nunca soma BRL com USD e usa a recomputação mais recente", () => {
    const at = (iso: string) => new Date(iso);
    const result = buildMonthlyCurrencySeries([
      { productId: "k", productName: "Kordena", values: [
        { value: "100", currency: "BRL", periodStart: at("2026-09-05T12:00:00Z"), computedAt: at("2026-09-30T12:00:00Z") },
        { value: "120", currency: "BRL", periodStart: at("2026-09-05T12:00:00Z"), computedAt: at("2026-10-01T12:00:00Z") },
        { value: "150", currency: "BRL", periodStart: at("2026-11-05T12:00:00Z"), computedAt: at("2026-11-30T12:00:00Z") },
      ] },
      { productId: "v", productName: "Vende", values: [
        { value: "40", currency: "USD", periodStart: at("2026-10-05T12:00:00Z"), computedAt: at("2026-10-30T12:00:00Z") },
      ] },
    ], ["#22D3EE", "#3B82F6"]);
    expect(result.currency).toBe("BRL");
    expect(result.excludedCurrencies).toEqual(["USD"]);
    expect(result.series).toHaveLength(1);
    expect(result.series[0].points.map((item) => item.value)).toEqual([120, null, 150]);
  });

  it("sem dado governado não monta série", () => {
    const result = buildMonthlyCurrencySeries([{ productId: "x", productName: "X", values: [] }], ["#22D3EE"]);
    expect(result).toEqual({ currency: null, labels: [], series: [], excludedCurrencies: [] });
  });
});

describe("Visual Premium Obsidian — camada visual e telas", () => {
  it("camada aprovada é carregada por último e define a paleta", () => {
    const layout = source("src/app/layout.tsx");
    expect(layout.indexOf('import "./fm-command-obsidian.css"')).toBeGreaterThan(layout.indexOf('import "./fm-identity.css"'));
    const css = source("src/app/fm-command-obsidian.css");
    for (const token of ["--bg:#070B14", "--surface:#0E1525", "--surface-strong:#131C31", "--a:#22D3EE", "--royal:#3B82F6",
      "--success:#10B981", "--warning:#F59E0B", "--danger:#F43F5E", "--unavailable:#64748B", "tabular-nums",
      ":focus-visible", "@media(prefers-reduced-motion:reduce)"]) expect(css).toContain(token);
  });

  it("gráficos não usam dados fixos nem aleatórios", () => {
    for (const file of ["src/presentation/charts/command-charts.tsx", "src/app/dashboard/page.tsx", "src/app/dashboard/finance/page.tsx", "src/app/dashboard/subscriptions/page.tsx"]) {
      const text = source(file);
      expect(text).not.toContain("Math.random");
      expect(text).not.toMatch(/R\$\s?\d/);
    }
    const charts = source("src/presentation/charts/command-charts.tsx");
    expect(charts).toContain("Lacuna não vira zero");
    expect(charts).toContain("Indisponível");
  });

  it("financeiro não exibe valor quando a semântica está pendente e não soma moedas", () => {
    const finance = source("src/app/dashboard/finance/page.tsx");
    expect(finance).toContain('status === "pending_semantics" ? "Semântica pendente"');
    expect(finance).toContain("moedas diferentes não são somadas nem convertidas");
    expect(finance).toContain("rotuloAutoridadeFonte(value.sourceAuthority)");
  });

  it("cobertura factual deriva do registro oficial", () => {
    const home = source("src/app/dashboard/page.tsx");
    expect(home).toContain("EXECUTIVE_METRIC_TARGETS.filter((target) => target.definitionStatus === \"implemented\")");
    expect(home).toContain('metricService.history(context, "revenue.cash_collected", product.id, 24)');
  });

  it("assinaturas só mostram distribuição com a base completa", () => {
    const subscriptions = source("src/app/dashboard/subscriptions/page.tsx");
    expect(subscriptions).toContain("!subscriptionRegister.truncated ? (");
    expect(subscriptions).toContain("Distribuição por situação indisponível");
  });
});
