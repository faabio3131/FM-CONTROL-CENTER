/**
 * Modelo puro dos gráficos do Visual Premium.
 * Regra central: ausência de dado nunca vira zero. Um ponto `null` interrompe
 * a linha e vira lacuna hachurada; nenhuma função aqui inventa valor.
 */

export interface ChartPoint {
  readonly key: string;
  readonly label: string;
  readonly value: number | null;
}

export interface ChartSeries {
  readonly id: string;
  readonly name: string;
  readonly color: string;
  readonly points: readonly ChartPoint[];
}

export interface PlottedSegment {
  readonly seriesId: string;
  readonly coords: readonly { readonly x: number; readonly y: number }[];
}

export interface GapBand {
  readonly fromIndex: number;
  readonly toIndex: number;
  readonly seriesNames: readonly string[];
}

/** Valor numérico finito ou `null`. Texto vazio, NaN e infinito são ausência. */
export function toFiniteNumber(value: string | number | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string" && value.trim() === "") return null;
  const numeric = typeof value === "number" ? value : Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}

/** Quebra uma série em trechos contínuos: `null` encerra o trecho, nunca é desenhado. */
export function contiguousRuns(points: readonly ChartPoint[]): readonly (readonly number[])[] {
  const runs: number[][] = [];
  let current: number[] = [];
  points.forEach((point, index) => {
    if (point.value === null) {
      if (current.length) runs.push(current);
      current = [];
      return;
    }
    current.push(index);
  });
  if (current.length) runs.push(current);
  return runs;
}

/** Faixas consecutivas de índices em que pelo menos uma série não tem dado. */
export function gapBands(series: readonly ChartSeries[], length: number): readonly GapBand[] {
  const bands: GapBand[] = [];
  let open: { from: number; names: Set<string> } | null = null;
  for (let index = 0; index < length; index += 1) {
    const missing = series.filter((item) => item.points[index]?.value === null || item.points[index] === undefined);
    if (missing.length) {
      if (!open) open = { from: index, names: new Set() };
      missing.forEach((item) => open?.names.add(item.name));
    } else if (open) {
      bands.push({ fromIndex: open.from, toIndex: index - 1, seriesNames: [...open.names] });
      open = null;
    }
  }
  if (open) bands.push({ fromIndex: open.from, toIndex: length - 1, seriesNames: [...open.names] });
  return bands;
}

/** Há dado suficiente para desenhar tendência? Exige ao menos dois pontos reais em alguma série. */
export function hasPlottableTrend(series: readonly ChartSeries[]): boolean {
  return series.some((item) => item.points.filter((point) => point.value !== null).length >= 2);
}

/** Teto "redondo" do eixo, calculado só a partir de valores reais. */
export function niceMax(values: readonly number[]): number {
  const max = Math.max(0, ...values);
  if (max <= 0) return 1;
  const magnitude = 10 ** Math.floor(Math.log10(max));
  const normalized = max / magnitude;
  const step = normalized <= 1 ? 1 : normalized <= 2 ? 2 : normalized <= 5 ? 5 : 10;
  return step * magnitude;
}

export function realValues(series: readonly ChartSeries[]): number[] {
  return series.flatMap((item) => item.points.flatMap((point) => (point.value === null ? [] : [point.value])));
}

export function formatCompact(value: number, currency?: string): string {
  const options: Intl.NumberFormatOptions = { notation: "compact", maximumFractionDigits: 1 };
  if (currency) {
    try {
      return new Intl.NumberFormat("pt-BR", { ...options, style: "currency", currency }).format(value);
    } catch {
      return `${new Intl.NumberFormat("pt-BR", options).format(value)} ${currency}`;
    }
  }
  return new Intl.NumberFormat("pt-BR", options).format(value);
}

export interface RingSegment {
  readonly label: string;
  readonly value: number;
  readonly color: string;
}

/** Arcos do anel em fração do perímetro. Total zero ou negativo = sem arco algum. */
export function ringArcs(segments: readonly RingSegment[]) {
  const valid = segments.filter((segment) => Number.isFinite(segment.value) && segment.value > 0);
  const total = valid.reduce((sum, segment) => sum + segment.value, 0);
  if (total <= 0) return { total: 0, arcs: [] as { label: string; color: string; start: number; fraction: number }[] };
  let start = 0;
  const arcs = valid.map((segment) => {
    const fraction = segment.value / total;
    const arc = { label: segment.label, color: segment.color, start, fraction };
    start += fraction;
    return arc;
  });
  return { total, arcs };
}

/** Chave mensal AAAA-MM no fuso de São Paulo. */
export function monthKey(date: Date): string {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit" }).formatToParts(date);
  const year = parts.find((part) => part.type === "year")?.value ?? "0000";
  const month = parts.find((part) => part.type === "month")?.value ?? "00";
  return `${year}-${month}`;
}

export function monthLabel(key: string): string {
  const [year, month] = key.split("-").map(Number);
  if (!year || !month) return key;
  const label = new Intl.DateTimeFormat("pt-BR", { month: "short", timeZone: "UTC" }).format(new Date(Date.UTC(year, month - 1, 15)));
  return `${label.replace(".", "")}/${String(year).slice(-2)}`;
}

/** Meses consecutivos entre a primeira e a última chave (inclusive), no máximo `limit`. */
export function monthRange(keys: readonly string[], limit = 12): readonly string[] {
  const sorted = [...new Set(keys)].filter((key) => /^\d{4}-\d{2}$/.test(key)).sort();
  if (!sorted.length) return [];
  const [startYear, startMonth] = sorted[0].split("-").map(Number);
  const [endYear, endMonth] = sorted[sorted.length - 1].split("-").map(Number);
  const range: string[] = [];
  let year = startYear;
  let month = startMonth;
  while (year < endYear || (year === endYear && month <= endMonth)) {
    range.push(`${year}-${String(month).padStart(2, "0")}`);
    month += 1;
    if (month > 12) { month = 1; year += 1; }
  }
  return range.slice(-limit);
}
