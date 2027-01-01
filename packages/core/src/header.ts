import type { PivotResult } from "./types.js";

/**
 * Multi-level header model shared by DOM and Canvas renderers.
 *
 * Every output column has a tuple of header labels, outermost first:
 *  - inner: [month, measure]        e.g. ["202501", "sum of PRICE"]
 *  - outer: [measure, month]        e.g. ["Price", "202501"] — the
 *    DevExpress double-header: Price spans 202501…202612 on row 1.
 * Renderers merge consecutive columns sharing a prefix into one span
 * cell per level, exactly like Excel/DevExpress merged headers.
 */
export function columnHeaderLevels(
  result: PivotResult,
  column: number,
): string[] {
  const measures = result.measureNames.length;
  if (result.valuesPosition === "outer") {
    const groupsPerMeasure = result.columnKeys.length / measures;
    const block = result.columnCount / measures;
    const measureIndex = Math.floor(column / block);
    const within = column % block;
    if (result.hasRowGrandTotal && within === groupsPerMeasure) {
      const depth = (result.columnKeys[0]?.length ?? 1) as number;
      return [
        result.measureNames[measureIndex]!,
        "Grand Total",
        ...Array.from({ length: Math.max(0, depth - 2) }, () => ""),
      ];
    }
    return (result.columnKeys[measureIndex * groupsPerMeasure + within] ?? []).map(
      (k) => String(k ?? "(blank)"),
    );
  }
  const group = Math.floor(column / measures);
  const measure = result.measureNames[column % measures]!;
  if (result.hasRowGrandTotal && group === result.columnKeys.length) {
    const depth = result.columnKeys[0]?.length ?? 0;
    return [
      "Grand Total",
      ...Array.from({ length: Math.max(0, depth - 1) }, () => ""),
      measure,
    ];
  }
  return [
    ...(result.columnKeys[group] ?? []).map((k) => String(k ?? "(blank)")),
    measure,
  ];
}

export function headerLevelCount(result: PivotResult): number {
  return result.columnCount > 0 ? columnHeaderLevels(result, 0).length : 1;
}

export interface HeaderSpan {
  level: number;
  startColumn: number;
  span: number;
  label: string;
}

/** Merged spans for one header level across all output columns. */
export function headerSpans(result: PivotResult, level: number): HeaderSpan[] {
  const spans: HeaderSpan[] = [];
  let start = 0;
  const prefix = (column: number): string =>
    columnHeaderLevels(result, column)
      .slice(0, level + 1)
      .join("");
  for (let c = 1; c <= result.columnCount; c++) {
    if (c === result.columnCount || prefix(c) !== prefix(start)) {
      spans.push({
        level,
        startColumn: start,
        span: c - start,
        label: columnHeaderLevels(result, start)[level] ?? "",
      });
      start = c;
    }
  }
  return spans;
}

export function rowHeaderLevels(result: PivotResult, row: number): string[] {
  if (result.hasColumnGrandTotal && row === result.rowCount - 1) {
    const depth = result.rowKeys[0]?.length ?? 1;
    return ["Grand Total", ...Array.from({ length: depth - 1 }, () => "")];
  }
  return (result.rowKeys[row] ?? []).map((k) => String(k ?? "(blank)"));
}

/** Back-compat alias. */
export { columnHeaderLevels as columnHeaderLevelsExport };
