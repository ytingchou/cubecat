import type { PivotResult } from "@cubecat/core";

export type ConditionalFormat = "dataBar" | "colorScale" | "iconSet";

export interface ColumnRange {
  min: number;
  max: number;
  /** Tertile thresholds for iconSet (33rd / 66th percentile). */
  low: number;
  high: number;
  count: number;
}

/** Per-column value ranges over data rows, shared by DOM/Canvas grids. */
export function computeColumnRanges(
  result: PivotResult,
  format: ConditionalFormat | undefined,
): ColumnRange[] | null {
  if (!format) return null;
  const ranges: ColumnRange[] = [];
  for (let c = 0; c < result.columnCount; c++) {
    let min = Number.POSITIVE_INFINITY;
    let max = Number.NEGATIVE_INFINITY;
    const values: number[] | null = format === "iconSet" ? [] : null;
    for (let r = 0; r < result.rowCount; r++) {
      if (result.rowKinds[r] !== "data") continue;
      const v = result.cells[r * result.columnCount + c]!;
      if (!Number.isNaN(v)) {
        if (v < min) min = v;
        if (v > max) max = v;
        values?.push(v);
      }
    }
    let low = Number.NaN;
    let high = Number.NaN;
    if (values && values.length > 0) {
      values.sort((a, b) => a - b);
      const percentile = (p: number): number => {
        const idx = p * (values.length - 1);
        const lo = Math.floor(idx);
        const hi = Math.ceil(idx);
        return values[lo]! + (values[hi]! - values[lo]!) * (idx - lo);
      };
      low = percentile(1 / 3);
      high = percentile(2 / 3);
    }
    ranges.push({ min, max, low, high, count: values?.length ?? 0 });
  }
  return ranges;
}

export function kpiIcon(value: number, range: ColumnRange): string {
  if (range.count < 3 || Number.isNaN(range.low)) return "●";
  return value >= range.high ? "▲" : value >= range.low ? "●" : "▼";
}
