import { ColumnarTable, memberAt } from "./table.js";
import type { PivotResult, PivotSpec, Scalar } from "./types.js";
import { evalExpression } from "./expr.js";
import type { PivotOptions } from "./pivot.js";
import {
  allocateResultCells,
  allocateResultExactText,
  copyResultCells,
  type ResultBudgetOptions,
} from "./budget.js";

/** Post-aggregation transforms: grouping dims, calculated fields,
 *  custom summaries, measure-in-rows. */
export function materializeGroups(
  table: ColumnarTable,
  spec: PivotSpec,
): ColumnarTable {
  const columns = new Map(table.columns);
  for (const group of spec.groups ?? []) {
    const source = table.column(group.field);
    // budget-exempt: per-source-row grouping labels, not a result matrix.
    const labels = new Array<string | null>(table.rowCount);
    for (let i = 0; i < table.rowCount; i++) {
      const member = memberAt(source, i);
      labels[i] = groupLabel(member, group);
    }
    // Encode via a one-column table to reuse dictionary encoding.
    const encoded = ColumnarTable.fromColumns({ [group.as]: labels });
    columns.set(group.as, encoded.column(group.as));
  }
  return ColumnarTable.fromEncodedColumns(table.rowCount, columns);
}

function groupLabel(
  member: Scalar,
  group: NonNullable<PivotSpec["groups"]>[number],
): string | null {
  if (member === null) return null;
  if (group.kind === "number-bin") {
    const value = Number(member);
    if (Number.isNaN(value)) return String(member);
    const size = group.binSize ?? 100;
    const start = Math.floor(value / size) * size;
    return `${start}–${start + size - 1}`;
  }
  const text = String(member);
  // Accept ISO dates (2026-01-15) and Oracle month keys (202601).
  const iso = text.match(/^(\d{4})-(\d{2})-(\d{2})/);
  const compact = text.match(/^(\d{4})(\d{2})(\d{2})?/);
  const match = iso ?? compact;
  if (!match) return text;
  const [, year, month, day] = match;
  switch (group.kind) {
    case "date-year": return year!;
    case "date-quarter": return `${year}-Q${Math.floor((Number(month) - 1) / 3) + 1}`;
    case "date-day": return day ? `${year}-${month}-${day}` : `${year}-${month}`;
    case "date-week": {
      if (!day) return `${year}-${month}`;
      const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
      const thursday = new Date(date);
      thursday.setUTCDate(date.getUTCDate() + 4 - (date.getUTCDay() || 7));
      const yearStart = new Date(Date.UTC(thursday.getUTCFullYear(), 0, 1));
      const week = Math.ceil(((thursday.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
      return `${thursday.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
    }
    default: return `${year}-${month}`;
  }
}

/** Evaluate "Profit / Sales" style expressions over measure values. */
export function applyCalculatedFields(
  result: PivotResult,
  spec: PivotSpec,
  options: ResultBudgetOptions = {},
): PivotResult {
  const calc = spec.calculatedFields!;
  const M = result.measureNames.length;
  const rows = result.rowCount;
  const outer = result.valuesPosition === "outer";
  const groups = outer
    ? result.columnCount / M
    : result.columnCount / M;
  const newCols = outer
    ? result.columnCount + calc.length * groups
    : groups * (M + calc.length);
  const cells = allocateResultCells(rows, newCols, {
    ...options,
    exactText: result.exactText !== undefined,
  }).fill(Number.NaN);
  const exactText = result.exactText
    ? allocateResultExactText(rows, newCols, options)
    : undefined;

  const measureValue = (r: number, g: number, m: number): number =>
    outer
      ? result.cells[r * result.columnCount + m * groups + g]!
      : result.cells[r * result.columnCount + g * M + m]!;

  for (let r = 0; r < rows; r++) {
    for (let g = 0; g < groups; g++) {
      const values = new Map<string, number>();
      result.measureNames.forEach((name, m) =>
        values.set(name, measureValue(r, g, m)),
      );
      for (let m = 0; m < M; m++) {
        const dst = outer
          ? m * groups + g
          : g * (M + calc.length) + m;
        cells[r * newCols + dst] = measureValue(r, g, m);
        if (exactText && result.exactText) {
          const src = outer ? m * groups + g : g * M + m;
          exactText[r * newCols + dst] =
            result.exactText[r * result.columnCount + src] ?? null;
        }
      }
      calc.forEach((field, ci) => {
        const dst = outer
          ? (M + ci) * groups + g
          : g * (M + calc.length) + M + ci;
        cells[r * newCols + dst] = evalExpression(field.expression, values);
      });
    }
  }

  const columnKeys = outer
    ? [
        ...result.columnKeys,
        ...calc.flatMap((field) => {
          const perMeasure = result.columnKeys.length / M;
          return Array.from({ length: perMeasure }, (_, i) => [
            field.name,
            ...result.columnKeys[i]!.slice(1),
          ]);
        }),
      ]
    : result.columnKeys;

  return {
    ...result,
    cells,
    ...(exactText ? { exactText } : {}),
    columnCount: newCols,
    columnKeys,
    measureNames: [...result.measureNames, ...calc.map((c) => c.name)],
    stats: { ...result.stats, resultBytes: cells.byteLength },
  };
}

export function applyCustomAggregators(
  table: ColumnarTable,
  spec: PivotSpec,
  result: PivotResult,
  options: PivotOptions,
): PivotResult {
  const cells = copyResultCells(result.cells, result.rowCount, result.columnCount, {
    ...options,
    exactText: result.exactText !== undefined,
  });
  const rowIndex = new Map(result.rowKeys.map((k, i) => [k.map(String).join("\u0001"), i]));
  const colIndex = new Map(result.columnKeys.map((k, i) => [k.map(String).join("\u0001"), i]));
  spec.values.forEach((measure, m) => {
    if (!measure.customAgg) return;
    const fn = options.customAggregators?.[measure.customAgg];
    if (!fn) throw new Error(`Custom aggregator "${measure.customAgg}" is not registered. Pass pivot options.customAggregators.`);
    const buckets = new Map<string, number[]>();
    const rowCols = spec.rows.map((f) => table.column(f));
    const colCols = spec.columns.map((f) => table.column(f));
    const valueCol = table.column(measure.field);
    for (let i = 0; i < table.rowCount; i++) {
      const rk = rowCols.map((c) => String(memberAt(c, i) ?? "")).join("\u0001");
      const ck = colCols.map((c) => String(memberAt(c, i) ?? "")).join("\u0001");
      const key = `${rk}\u0002${ck}`;
      const bucket = buckets.get(key) ?? [];
      const v = memberAt(valueCol, i);
      if (typeof v === "number") bucket.push(v);
      buckets.set(key, bucket);
    }
    for (const [key, values] of buckets) {
      const [rk, ck] = key.split("\u0002");
      const r = rowIndex.get(rk!);
      const c = colIndex.get(ck!);
      if (r === undefined || c === undefined) continue;
      cells[r * result.columnCount + c * spec.values.length + m] = fn(values);
    }
  });
  return { ...result, cells };
}

/** Measure-in-rows: measures become the innermost row dimension. */
export function transposeMeasuresToRows(
  result: PivotResult,
  spec: PivotSpec,
  options: ResultBudgetOptions = {},
): PivotResult {
  const measures = spec.values.length;
  const colGroups = result.columnCount / measures;
  const dataRows = result.hasColumnGrandTotal ? result.rowCount - 1 : result.rowCount;
  const outRows = dataRows * measures + (result.hasColumnGrandTotal ? measures : 0);
  // exactText is dropped by the transpose, so only cells count.
  const cells = allocateResultCells(outRows, colGroups, options);
  const rowKeys: Scalar[][] = [];
  const rowKinds: PivotResult["rowKinds"] = [];
  let dst = 0;
  for (let r = 0; r < result.rowCount; r++) {
    for (let m = 0; m < measures; m++) {
      for (let c = 0; c < colGroups; c++) {
        cells[dst * colGroups + c] = result.cells[r * result.columnCount + c * measures + m]!;
      }
      rowKeys.push([...(result.rowKeys[r] ?? []), result.measureNames[m]!]);
      rowKinds.push(result.rowKinds[r] ?? "data");
      dst++;
    }
  }
  const { exactText: _dropped, ...rest } = result;
  return {
    ...rest,
    cells,
    rowKeys,
    rowKinds,
    rowCount: outRows,
    columnCount: colGroups,
    columnKeys: result.columnKeys.filter((_, i) => i % measures === 0),
    stats: { ...result.stats, resultBytes: cells.byteLength },
  };
}

/**
 * Which subtotal prefix levels a merge actually reads, given the
 * base result's row keys. Lazy principle: never compute a level
 * nobody reads (a 6-dimension spec without subtotals must cost
 * one aggregation, not six; collapsed-to-level-1 specs cost two).
 * Shared by pivot() and PivotEngine so both paths do — and budget
 * — exactly the same work.
 */
export function neededSubtotalLevels(spec: PivotSpec, base: PivotResult): number[] {
  const all = Array.from({ length: spec.rows.length - 1 }, (_, i) => i + 1);
  const collapsed = new Set(spec.collapsedGroups ?? []);
  if (collapsed.size === 0) return all;
  if (spec.subtotals === "top") return all; // top subtotals show every level
  const dataRows = base.hasColumnGrandTotal ? base.rowCount - 1 : base.rowCount;
  for (let r = 0; r < dataRows; r++) {
    if (!collapsed.has(String(base.rowKeys[r]![0] ?? ""))) return all;
  }
  return [1]; // every top-level group collapsed: only level 1 is read
}
