import { useMemo } from "react";
import type { PivotResult } from "@cubecat/core";

export interface PivotChartProps {
  result: PivotResult;
  /** Measure index to plot (default 0). */
  measureIndex?: number;
  type?: "bar" | "line";
  height?: number;
  title?: string;
}

/**
 * Pivot-linked chart: plots one measure per data row (grand-total
 * column), updating live as the PivotSpec changes. Zero dependencies,
 * pure SVG, accessible via role="img" + aria-label summary.
 */
export function PivotChart({
  result,
  measureIndex = 0,
  type = "bar",
  height = 260,
  title,
}: PivotChartProps) {
  const { labels, values, measureName } = useMemo(() => {
    const M = result.measureNames.length;
    const outer = result.valuesPosition === "outer";
    const groups = result.columnCount / M;
    const totalGroup = groups - 1;
    const labels: string[] = [];
    const values: number[] = [];
    for (let r = 0; r < result.rowCount; r++) {
      if (result.rowKinds[r] !== "data") continue;
      const column = outer
        ? measureIndex * groups + totalGroup
        : totalGroup * M + measureIndex;
      const value = result.cells[r * result.columnCount + column]!;
      if (Number.isNaN(value)) continue;
      labels.push(
        (result.rowKeys[r] ?? []).filter(Boolean).join(" / ") || `Row ${r + 1}`,
      );
      values.push(value);
    }
    return {
      labels,
      values,
      measureName: result.measureNames[measureIndex] ?? "Value",
    };
  }, [result, measureIndex]);

  const width = 960;
  const pad = { left: 70, right: 16, top: 28, bottom: 64 };
  const plotW = width - pad.left - pad.right;
  const plotH = height - pad.top - pad.bottom;
  const max = Math.max(...values, 0);
  const min = Math.min(...values, 0);
  const range = max - min || 1;
  const y = (v: number) => pad.top + plotH - ((v - min) / range) * plotH;
  const step = plotW / Math.max(1, values.length);
  const formatter = new Intl.NumberFormat(undefined, {
    notation: "compact",
    maximumFractionDigits: 1,
  });
  const summary = `${measureName} by row: ${labels
    .map((label, i) => `${label} ${formatter.format(values[i]!)}`)
    .join(", ")}`;

  return (
    <figure style={{ margin: 0 }}>
      {title && (
        <figcaption style={{ fontWeight: 600, marginBottom: 6 }}>
          {title}
        </figcaption>
      )}
      <svg
        viewBox={`0 0 ${width} ${height}`}
        width="100%"
        height={height}
        role="img"
        aria-label={summary}
        style={{ background: "#fff", border: "1px solid #d9dee7", borderRadius: 10 }}
      >
        {[0, 0.25, 0.5, 0.75, 1].map((t) => {
          const value = min + range * t;
          return (
            <g key={t}>
              <line
                x1={pad.left}
                x2={width - pad.right}
                y1={y(value)}
                y2={y(value)}
                stroke="#e2e8f0"
              />
              <text x={pad.left - 8} y={y(value) + 4} textAnchor="end" fontSize={11} fill="#64748b">
                {formatter.format(value)}
              </text>
            </g>
          );
        })}
        {type === "bar"
          ? values.map((value, i) => (
              <rect
                key={i}
                x={pad.left + i * step + step * 0.15}
                y={y(Math.max(value, 0))}
                width={step * 0.7}
                height={Math.abs(y(value) - y(0))}
                fill="#2563eb"
                rx={3}
              >
                <title>{`${labels[i]}: ${value.toLocaleString()}`}</title>
              </rect>
            ))
          : [
              <polyline
                key="line"
                fill="none"
                stroke="#2563eb"
                strokeWidth={2.5}
                points={values
                  .map(
                    (value, i) =>
                      `${pad.left + i * step + step / 2},${y(value)}`,
                  )
                  .join(" ")}
              />,
              ...values.map((value, i) => (
                <circle
                  key={i}
                  cx={pad.left + i * step + step / 2}
                  cy={y(value)}
                  r={3.5}
                  fill="#2563eb"
                >
                  <title>{`${labels[i]}: ${value.toLocaleString()}`}</title>
                </circle>
              )),
            ]}
        {labels.map((label, i) => (
          <text
            key={i}
            x={pad.left + i * step + step / 2}
            y={height - pad.bottom + 14}
            textAnchor="end"
            fontSize={11}
            fill="#334155"
            transform={`rotate(-30 ${pad.left + i * step + step / 2} ${height - pad.bottom + 14})`}
          >
            {label.length > 22 ? `${label.slice(0, 22)}…` : label}
          </text>
        ))}
      </svg>
    </figure>
  );
}
