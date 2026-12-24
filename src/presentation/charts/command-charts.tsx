import {
  contiguousRuns,
  formatCompact,
  gapBands,
  hasPlottableTrend,
  niceMax,
  realValues,
  ringArcs,
  type ChartSeries,
  type RingSegment,
} from "./chart-model";

/* Gráficos SVG nativos do Visual Premium. Sem biblioteca, sem dado inventado:
   valor ausente interrompe a linha e vira faixa hachurada; nunca é desenhado no zero. */

export const CHART_COLORS = ["#22D3EE", "#3B82F6", "#A78BFA", "#10B981", "#F59E0B", "#F472B6"] as const;

function ChartUnavailable({ title, reason }: { title: string; reason: string }) {
  return (
    <div className="fm-chart-unavailable" role="img" aria-label={`${title}: indisponível. ${reason}`}>
      <svg viewBox="0 0 320 90" aria-hidden="true" focusable="false">
        <defs>
          <pattern id="fm-chart-empty-hatch" width="8" height="8" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
            <line x1="0" y1="0" x2="0" y2="8" stroke="#334155" strokeWidth="2" />
          </pattern>
        </defs>
        <rect x="0" y="10" width="320" height="70" rx="10" fill="url(#fm-chart-empty-hatch)" opacity=".55" />
      </svg>
      <strong>Indisponível</strong>
      <small>{reason}</small>
    </div>
  );
}

export function TimeSeriesChart({
  title,
  series,
  labels,
  currency,
  emptyReason = "Ainda não há ao menos dois períodos governados para desenhar tendência.",
}: {
  title: string;
  series: readonly ChartSeries[];
  labels: readonly string[];
  currency?: string;
  emptyReason?: string;
}) {
  if (!labels.length || !hasPlottableTrend(series)) return <ChartUnavailable title={title} reason={emptyReason} />;

  const width = 960;
  const height = 280;
  const left = 64;
  const right = 12;
  const top = 18;
  const bottom = 240;
  const max = niceMax(realValues(series));
  const step = labels.length > 1 ? (width - left - right) / (labels.length - 1) : 0;
  const x = (index: number) => left + index * step;
  const y = (value: number) => bottom - (value / max) * (bottom - top);
  const bands = gapBands(series, labels.length);
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((fraction) => max * fraction);
  const gradientBase = `fm-ts-${title.replace(/[^a-z0-9]/gi, "").slice(0, 16)}`;

  return (
    <figure className="fm-chart">
      <ul className="fm-chart-legend">
        {series.map((item) => (
          <li key={item.id}><i style={{ background: item.color }} aria-hidden="true" />{item.name}</li>
        ))}
      </ul>
      <div className="fm-chart-scroll" tabIndex={0} aria-label={`${title}: área do gráfico`}>
      <svg viewBox={`0 0 ${width} ${height}`} role="img" aria-label={`${title}. ${series.map((item) => item.name).join(", ")}.`}>
        <defs>
          <pattern id={`${gradientBase}-hatch`} width="8" height="8" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
            <line x1="0" y1="0" x2="0" y2="8" stroke="#334155" strokeWidth="2" />
          </pattern>
          {series.map((item) => (
            <linearGradient key={item.id} id={`${gradientBase}-${item.id}`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0" stopColor={item.color} stopOpacity=".32" />
              <stop offset="1" stopColor={item.color} stopOpacity="0" />
            </linearGradient>
          ))}
        </defs>
        {ticks.map((tick) => (
          <g key={tick}>
            <line x1={left} x2={width - right} y1={y(tick)} y2={y(tick)} className="fm-chart-grid" />
            <text x={left - 8} y={y(tick) + 4} textAnchor="end" className="fm-chart-axis">{formatCompact(tick, currency)}</text>
          </g>
        ))}
        {bands.map((band) => {
          const start = Math.max(left, x(band.fromIndex) - step / 2);
          const end = Math.min(width - right, x(band.toIndex) + step / 2);
          return (
            <g key={`${band.fromIndex}-${band.toIndex}`}>
              <rect x={start} y={top} width={Math.max(6, end - start)} height={bottom - top} fill={`url(#${gradientBase}-hatch)`} opacity=".7" />
              <title>{`Sem dado governado: ${band.seriesNames.join(", ")}`}</title>
            </g>
          );
        })}
        {series.map((item) =>
          contiguousRuns(item.points).map((run) => {
            const coords = run.map((index) => ({ x: x(index), y: y(item.points[index].value as number) }));
            const line = coords.map((point) => `${point.x},${point.y}`).join(" ");
            const area = coords.length > 1
              ? `M${coords[0].x},${bottom} L${coords.map((point) => `${point.x},${point.y}`).join(" L")} L${coords[coords.length - 1].x},${bottom}Z`
              : null;
            return (
              <g key={`${item.id}-${run[0]}`}>
                {area ? <path d={area} fill={`url(#${gradientBase}-${item.id})`} /> : null}
                {coords.length > 1 ? <polyline points={line} fill="none" stroke={item.color} strokeWidth="2.5" strokeLinejoin="round" /> : null}
                {coords.map((point, index) => (
                  <circle key={index} cx={point.x} cy={point.y} r="3.5" fill={item.color} stroke="#070B14" strokeWidth="1.5" />
                ))}
              </g>
            );
          }),
        )}
        {labels.map((label, index) => (
          <text key={label + index} x={x(index)} y={height - 14} textAnchor="middle" className="fm-chart-axis">{label}</text>
        ))}
      </svg>
      </div>
      {bands.length ? (
        <figcaption>Lacuna não vira zero: o período sem dado aparece hachurado, nunca como queda.</figcaption>
      ) : null}
    </figure>
  );
}

export interface BarGroup {
  readonly label: string;
  readonly bars: readonly { readonly name: string; readonly color: string; readonly value: number | null; readonly note?: string }[];
}

export function GroupedBarChart({
  title,
  groups,
  currency,
  emptyReason = "Nenhum valor governado disponível para comparar.",
}: {
  title: string;
  groups: readonly BarGroup[];
  currency?: string;
  emptyReason?: string;
}) {
  const values = groups.flatMap((group) => group.bars.flatMap((bar) => (bar.value === null ? [] : [bar.value])));
  if (!groups.length || !values.length) return <ChartUnavailable title={title} reason={emptyReason} />;

  const barsPerGroup = Math.max(...groups.map((group) => group.bars.length));
  const barWidth = 76;
  const gap = 12;
  const groupWidth = barsPerGroup * barWidth + (barsPerGroup - 1) * gap;
  const groupGap = 56;
  const left = 64;
  const top = 26;
  const bottom = 196;
  const contentWidth = groups.length * (groupWidth + groupGap);
  const width = Math.max(900, left + contentWidth + 8);
  const offset = (width - left - 8 - contentWidth) / 2;
  const height = 236;
  const max = niceMax(values);
  const y = (value: number) => bottom - (value / max) * (bottom - top);
  const legend = groups[0]?.bars ?? [];

  return (
    <figure className="fm-chart">
      <ul className="fm-chart-legend">
        {legend.map((bar) => (
          <li key={bar.name}><i style={{ background: bar.color }} aria-hidden="true" />{bar.name}</li>
        ))}
      </ul>
      <div className="fm-chart-scroll" tabIndex={0} aria-label={`${title}: área do gráfico`}>
      <svg viewBox={`0 0 ${width} ${height}`} role="img" aria-label={`${title}. ${groups.length} grupos comparados.`}>
        <defs>
          <pattern id="fm-bar-hatch" width="8" height="8" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
            <line x1="0" y1="0" x2="0" y2="8" stroke="#334155" strokeWidth="2" />
          </pattern>
        </defs>
        {[0, 0.5, 1].map((fraction) => (
          <g key={fraction}>
            <line x1={left} x2={width - 8} y1={y(max * fraction)} y2={y(max * fraction)} className="fm-chart-grid" />
            <text x={left - 8} y={y(max * fraction) + 4} textAnchor="end" className="fm-chart-axis">{formatCompact(max * fraction, currency)}</text>
          </g>
        ))}
        {groups.map((group, groupIndex) => {
          const groupX = left + offset + groupGap / 2 + groupIndex * (groupWidth + groupGap);
          return (
            <g key={group.label}>
              {group.bars.map((bar, barIndex) => {
                const barX = groupX + barIndex * (barWidth + gap);
                if (bar.value === null) {
                  return (
                    <g key={bar.name}>
                      <rect x={barX} y={top} width={barWidth} height={bottom - top} rx="6" fill="url(#fm-bar-hatch)" opacity=".6" />
                      <title>{`${bar.name}: ${bar.note ?? "sem dado governado"}`}</title>
                    </g>
                  );
                }
                return (
                  <g key={bar.name}>
                    <rect x={barX} y={y(bar.value)} width={barWidth} height={Math.max(2, bottom - y(bar.value))} rx="6" fill={bar.color} />
                    <text x={barX + barWidth / 2} y={y(bar.value) - 6} textAnchor="middle" className="fm-chart-value">{formatCompact(bar.value, currency)}</text>
                  </g>
                );
              })}
              <text x={groupX + groupWidth / 2} y={height - 16} textAnchor="middle" className="fm-chart-axis">{group.label}</text>
            </g>
          );
        })}
      </svg>
      </div>
      {groups.some((group) => group.bars.some((bar) => bar.value === null)) ? (
        <figcaption>Barra hachurada = sem dado governado ou período incompatível; nunca equivale a zero.</figcaption>
      ) : null}
    </figure>
  );
}

export function RingChart({
  title,
  segments,
  centerLabel,
  centerValue,
  size = 140,
  showLegend = true,
  emptyReason = "Sem registros governados para distribuir.",
}: {
  title: string;
  segments: readonly RingSegment[];
  centerLabel: string;
  centerValue?: string;
  size?: number;
  showLegend?: boolean;
  emptyReason?: string;
}) {
  const { total, arcs } = ringArcs(segments);
  if (total <= 0) return <ChartUnavailable title={title} reason={emptyReason} />;
  const radius = 54;
  const circumference = 2 * Math.PI * radius;
  return (
    <figure className="fm-ring">
      <svg width={size} height={size} viewBox="0 0 140 140" role="img"
        aria-label={`${title}: ${segments.map((segment) => `${segment.label} ${segment.value}`).join(", ")}`}>
        <circle cx="70" cy="70" r={radius} fill="none" stroke="#1E293B" strokeWidth="16" />
        {arcs.map((arc) => (
          <circle key={arc.label} cx="70" cy="70" r={radius} fill="none" stroke={arc.color} strokeWidth="16"
            strokeDasharray={`${arc.fraction * circumference} ${circumference}`}
            strokeDashoffset={-arc.start * circumference} transform="rotate(-90 70 70)" />
        ))}
        <text x="70" y="68" textAnchor="middle" className="fm-ring-value">{centerValue ?? String(total)}</text>
        <text x="70" y="88" textAnchor="middle" className="fm-chart-axis">{centerLabel}</text>
      </svg>
      {showLegend ? <ul className="fm-chart-legend fm-ring-legend">
        {segments.map((segment) => (
          <li key={segment.label}><i style={{ background: segment.color }} aria-hidden="true" />{segment.label} <b>{segment.value}</b></li>
        ))}
      </ul> : null}
    </figure>
  );
}
