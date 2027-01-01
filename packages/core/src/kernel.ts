import { decimalToNumber, formatDecimal } from "./decimal.js";
import type { Column, ColumnarTable } from "./table.js";
import type { PivotResult, PivotSpec } from "./types.js";
import { assertValidPivotSpec } from "./validate.js";
import { applyShowAs } from "./showAs.js";
import { buildFilterMask, buildGroups } from "./groups.js";

/**
 * The aggregation kernel.
 *
 * Design rules (see docs/adr/0001-columnar-kernel.md):
 *  1. No per-row object allocation in the hot loop. Rows are Int32 codes
 *     and Float64 values; group ids are Int32; state is typed arrays.
 *  2. One pass over the data computes cells + row totals + column totals +
 *     grand total together (the "+1" row/column), so percent-of-total
 *     transforms never need a second scan.
 *  3. Empty intersections stay NaN (Excel blank), never 0.
 */
export function pivotCore(table: ColumnarTable, spec: PivotSpec): PivotResult {
  assertValidPivotSpec(spec, table);
  const started = performance.now();

  const mask = buildFilterMask(table, spec.filters ?? []);
  let filteredRows = table.rowCount;
  if (mask) {
    filteredRows = 0;
    for (let i = 0; i < mask.length; i++) filteredRows += mask[i]!;
  }

  const rowGroups = buildGroups(table, spec.rows, mask);
  const colGroups = buildGroups(table, spec.columns, mask);
  const R = rowGroups.keys.length;
  const C = colGroups.keys.length;
  const M = spec.values.length;

  const showRowTotal = spec.totals?.rowGrandTotal ?? true;
  const showColTotal = spec.totals?.columnGrandTotal ?? true;
  const needTotals =
    showRowTotal ||
    showColTotal ||
    spec.values.some((m) => (m.showAs ?? "value").startsWith("percentOf"));

  // State layout: [measure][row 0..R][col 0..C], index R / C = totals.
  const stride = C + 1;
  const stateSize = M * (R + 1) * stride;
  // Allocate only the state the requested aggregators need: the
  // sum/count/avg fast path previously paid for min/max/sumSq/
  // first/last/exact arrays it never touched.
  const aggs = new Set(spec.values.map((m) => m.agg));
  const sum = new Float64Array(stateSize);
  const count = new Int32Array(stateSize);
  const min = aggs.has("min")
    ? new Float64Array(stateSize).fill(Number.POSITIVE_INFINITY)
    : null;
  const max = aggs.has("max")
    ? new Float64Array(stateSize).fill(Number.NEGATIVE_INFINITY)
    : null;
  const sumSq =
    aggs.has("variance") || aggs.has("stddev")
      ? new Float64Array(stateSize)
      : null;
  const distinct = new Map<number, Set<number>>();
  const medianBuckets = new Map<number, number[]>();
  const firstVal = aggs.has("first")
    ? new Float64Array(stateSize).fill(Number.NaN)
    : null;
  const lastVal = aggs.has("last")
    ? new Float64Array(stateSize).fill(Number.NaN)
    : null;
  const isDecimalMeasure = spec.values.map((m) =>
    m.field === "*" ? false : table.column(m.field).type === "decimal",
  );
  // Exact BigInt sums for Oracle NUMBER(p,s) measures.
  const exactSum: Array<bigint | null> = isDecimalMeasure.some(Boolean)
    ? new Array(stateSize).fill(null)
    : [];
  const wantsDistinct = aggs.has("countDistinct");
  const wantsMedian = aggs.has("median");

  const measureCols: Array<Column | null> = spec.values.map((m) =>
    m.field === "*" ? null : table.column(m.field),
  );

  const accumulate = (
    m: number,
    r: number,
    c: number,
    value: number,
    code: number,
    exact?: bigint,
  ): void => {
    if (exact !== undefined) {
      const idx0 = (m * (R + 1) + r) * stride + c;
      exactSum[idx0] = (exactSum[idx0] ?? 0n) + exact;
    }
    const idx = (m * (R + 1) + r) * stride + c;
    if (firstVal && count[idx] === 0) firstVal[idx] = value;
    if (lastVal) lastVal[idx] = value;
    count[idx] = count[idx]! + 1;
    if (!Number.isNaN(value)) {
      sum[idx] = sum[idx]! + value;
      if (sumSq) sumSq[idx] = sumSq[idx]! + value * value;
      if (min && value < min[idx]!) min[idx] = value;
      if (max && value > max[idx]!) max[idx] = value;
    }
    if (wantsDistinct && spec.values[m]!.agg === "countDistinct" && code >= 0) {
      let set = distinct.get(idx);
      if (!set) distinct.set(idx, (set = new Set()));
      set.add(code);
    }
    if (wantsMedian && spec.values[m]!.agg === "median" && !Number.isNaN(value)) {
      let bucket = medianBuckets.get(idx);
      if (!bucket) medianBuckets.set(idx, (bucket = []));
      bucket.push(value);
    }
  };

  // Fast path: sum/count/avg only — fully inlined, no per-cell function
  // calls, no min/max/distinct bookkeeping. This is the 95% case
  // (DevExpress/Excel default measures) and the 300 MB workhorse.
  const fastPath =
    spec.values.every((m) => ["sum", "count", "avg"].includes(m.agg)) &&
    !isDecimalMeasure.some(Boolean);
  if (fastPath) {
    const plane = (R + 1) * stride;
    // Hoist per-measure value arrays out of the row loop.
    const measureValues = measureCols.map((col) =>
      col === null || col.values.length === 0
        ? null
        : (col.values as Float64Array | Int32Array),
    );
    for (let i = 0; i < table.rowCount; i++) {
      if (mask && mask[i] === 0) continue;
      const r = rowGroups.ids[i]!;
      const c = colGroups.ids[i]!;
      const cellIdx = r * stride + c;
      const rowTotalIdx = r * stride + C;
      const colTotalIdx = R * stride + c;
      const grandIdx = R * stride + C;
      for (let m = 0; m < M; m++) {
        const values = measureValues[m]!;
        const raw = values === null ? 1 : values[i]!;
        const value = Number.isNaN(raw) ? 0 : raw;
        const base = m * plane;
        const a = base + cellIdx;
        count[a] = count[a]! + 1;
        sum[a] = sum[a]! + value;
        if (needTotals) {
          const b = base + rowTotalIdx;
          const d = base + colTotalIdx;
          const e = base + grandIdx;
          count[b] = count[b]! + 1;
          sum[b] = sum[b]! + value;
          count[d] = count[d]! + 1;
          sum[d] = sum[d]! + value;
          count[e] = count[e]! + 1;
          sum[e] = sum[e]! + value;
        }
      }
    }
  } else {
    for (let i = 0; i < table.rowCount; i++) {
      if (mask && mask[i] === 0) continue;
      const r = rowGroups.ids[i]!;
      const c = colGroups.ids[i]!;
      for (let m = 0; m < M; m++) {
        const col = measureCols[m]!;
        const isDecimal = isDecimalMeasure[m]!;
        const scaledRaw =
          isDecimal && col !== null
            ? col.values.length === table.rowCount
              ? (col.values as BigInt64Array)[i]!
              : (((col.values as BigInt64Array)[i * 2]! << 64n) |
                  BigInt.asUintN(64, (col.values as BigInt64Array)[i * 2 + 1]!))
            : undefined;
        const scaled =
          scaledRaw === -(1n << 127n) ? undefined : scaledRaw;
        const value =
          col === null
            ? 1
            : isDecimal
              ? scaled === undefined
                ? Number.NaN
                : decimalToNumber(scaled, col.decimalScale ?? 0)
              : col.values.length > 0
                ? Number(col.values[i]!)
                : Number.NaN;
        const code =
          col === null || col.codes.length === 0
            ? 0
            : col.codes[i] === col.nullCode
              ? -1
              : col.codes[i]!;
        const exact =
          isDecimal && spec.values[m]!.agg === "sum" ? scaled : undefined;
        accumulate(m, r, c, value, code, exact);
        if (needTotals) {
          accumulate(m, r, C, value, code, exact);
          accumulate(m, R, c, value, code, exact);
          accumulate(m, R, C, value, code, exact);
        }
      }
    }
  }

  const finalize = (m: number, r: number, c: number): number => {
    const idx = (m * (R + 1) + r) * stride + c;
    const n = count[idx]!;
    if (n === 0) return Number.NaN;
    switch (spec.values[m]!.agg) {
      case "sum":
        return sum[idx]!;
      case "count":
        return n;
      case "countDistinct":
        return distinct.get(idx)?.size ?? 0;
      case "avg":
        return sum[idx]! / n;
      case "min":
        return min![idx]!;
      case "max":
        return max![idx]!;
      case "variance":
      case "stddev": {
        const mean = sum[idx]! / n;
        const variance = Math.max(0, sumSq![idx]! / n - mean * mean);
        return spec.values[m]!.agg === "variance" ? variance : Math.sqrt(variance);
      }
      case "median": {
        const bucket = medianBuckets.get(idx);
        if (!bucket || bucket.length === 0) return Number.NaN;
        const sorted = [...bucket].sort((a, b) => a - b);
        const mid = Math.floor(sorted.length / 2);
        return sorted.length % 2 === 1
          ? sorted[mid]!
          : (sorted[mid - 1]! + sorted[mid]!) / 2;
      }
      case "first":
        return firstVal![idx]!;
      case "last":
        return lastVal![idx]!;
    }
  };

  // Materialize dense matrix including total row/column, then permute.
  const fullRows = R + 1;
  const fullCols = (C + 1) * M;
  const full = new Float64Array(fullRows * fullCols);
  for (let r = 0; r < fullRows; r++) {
    for (let c = 0; c < C + 1; c++) {
      for (let m = 0; m < M; m++) {
        full[r * fullCols + c * M + m] = finalize(m, r, c);
      }
    }
  }

  applyShowAs(full, fullRows, C + 1, M, spec.values, rowGroups.keys, colGroups.keys);

  // Row ordering: key asc by default (groups already sorted); measure sort
  // and Top-N permute data rows only, total row pinned last.
  let rowOrder = Array.from({ length: R }, (_, i) => i);
  const measureIndexByAlias = new Map(
    spec.values.map((m, i) => [m.alias ?? `${m.agg} of ${m.field}`, i]),
  );
  if (spec.rowSort && spec.rowSort.by !== "key") {
    const m = measureIndexByAlias.get(spec.rowSort.by) ?? 0;
    const dir = spec.rowSort.direction === "desc" ? -1 : 1;
    rowOrder.sort(
      (a, b) =>
        dir *
        ((full[a * fullCols + C * M + m] ?? 0) -
          (full[b * fullCols + C * M + m] ?? 0)),
    );
  } else if (spec.rowSort?.direction === "desc") {
    rowOrder.reverse();
  }
  if (spec.summaryFilter) {
    const m = measureIndexByAlias.get(spec.summaryFilter.measure) ?? 0;
    const { op, value } = spec.summaryFilter;
    rowOrder = rowOrder.filter((r) => {
      const total = full[r * fullCols + C * M + m] ?? Number.NaN;
      return op === "gt" ? total > value
        : op === "gte" ? total >= value
        : op === "lt" ? total < value
        : total <= value;
    });
  }
  let othersRows: number[] = [];
  if (spec.topN !== undefined && spec.topN > 0) {
    const byTotal = [...rowOrder].sort(
      (a, b) =>
        (full[b * fullCols + C * M] ?? 0) - (full[a * fullCols + C * M] ?? 0),
    );
    const keep = new Set(byTotal.slice(0, spec.topN));
    if (spec.topNOthers) othersRows = rowOrder.filter((r) => !keep.has(r));
    rowOrder = rowOrder.filter((r) => keep.has(r));
  }
  const hasOthers = othersRows.length > 0;

  let colOrder = Array.from({ length: C }, (_, i) => i);
  if (spec.columnSort?.direction === "desc" && spec.columnSort.by === "key") {
    colOrder.reverse();
  }

  const valuesPosition = spec.valuesPosition ?? "inner";
  const outRows = rowOrder.length + (hasOthers ? 1 : 0) + (showColTotal ? 1 : 0);
  const outCols =
    valuesPosition === "outer"
      ? M * (colOrder.length + (showRowTotal ? 1 : 0))
      : (colOrder.length + (showRowTotal ? 1 : 0)) * M;
  const cells = new Float64Array(outRows * outCols);

  const copyRow = (srcRow: number, dstRow: number): void => {
    if (valuesPosition === "outer") {
      // Measure-major layout: [Price × (months…+total)] [Cost × (…)]
      const block = colOrder.length + (showRowTotal ? 1 : 0);
      for (let m = 0; m < M; m++) {
        colOrder.forEach((srcCol, dstCol) => {
          cells[dstRow * outCols + m * block + dstCol] =
            full[srcRow * fullCols + srcCol * M + m]!;
        });
        if (showRowTotal) {
          cells[dstRow * outCols + m * block + colOrder.length] =
            full[srcRow * fullCols + C * M + m]!;
        }
      }
      return;
    }
    colOrder.forEach((srcCol, dstCol) => {
      for (let m = 0; m < M; m++) {
        cells[dstRow * outCols + dstCol * M + m] =
          full[srcRow * fullCols + srcCol * M + m]!;
      }
    });
    if (showRowTotal) {
      for (let m = 0; m < M; m++) {
        cells[dstRow * outCols + colOrder.length * M + m] =
          full[srcRow * fullCols + C * M + m]!;
      }
    }
  };
  rowOrder.forEach((srcRow, dstRow) => copyRow(srcRow, dstRow));
  if (hasOthers) {
    // Others = sum of dropped rows (additive measures; documented).
    const dstRow = rowOrder.length;
    cells.fill(Number.NaN, dstRow * outCols, (dstRow + 1) * outCols);
    for (const srcRow of othersRows) {
      for (let c = 0; c < C + 1; c++) {
        for (let m = 0; m < M; m++) {
          const v = full[srcRow * fullCols + c * M + m]!;
          if (Number.isNaN(v)) continue;
          const dstCol = valuesPosition === "outer"
            ? m * (colOrder.length + (showRowTotal ? 1 : 0)) + (c === C ? colOrder.length : colOrder.indexOf(c))
            : (c === C ? colOrder.length : colOrder.indexOf(c)) * M + m;
          if (c === C && !showRowTotal) continue;
          const idx = dstRow * outCols + dstCol;
          cells[idx] = (Number.isNaN(cells[idx]!) ? 0 : cells[idx]!) + v;
        }
      }
    }
  }
  if (showColTotal) copyRow(R, outRows - 1);

  // Exact decimal text for NUMBER(p,s) sum measures (showAs=value only).
  let exactText: Array<string | null> | undefined;
  if (isDecimalMeasure.some(Boolean)) {
    exactText = new Array<string | null>(outRows * outCols).fill(null);
    const exactAt = (m: number, r: number, c: number): string | null => {
      if (!isDecimalMeasure[m] || spec.values[m]!.agg !== "sum") return null;
      if ((spec.values[m]!.showAs ?? "value") !== "value") return null;
      const idx = (m * (R + 1) + r) * stride + c;
      const total = exactSum[idx];
      if (total === null || total === undefined) return null;
      return formatDecimal(total, measureCols[m]!.decimalScale ?? 0);
    };
    const fillRow = (srcRow: number, dstRow: number): void => {
      if (valuesPosition === "outer") {
        const block = colOrder.length + (showRowTotal ? 1 : 0);
        for (let m = 0; m < M; m++) {
          colOrder.forEach((srcCol, dstCol) => {
            exactText![dstRow * outCols + m * block + dstCol] = exactAt(m, srcRow, srcCol);
          });
          if (showRowTotal) {
            exactText![dstRow * outCols + m * block + colOrder.length] = exactAt(m, srcRow, C);
          }
        }
      } else {
        colOrder.forEach((srcCol, dstCol) => {
          for (let m = 0; m < M; m++) {
            exactText![dstRow * outCols + dstCol * M + m] = exactAt(m, srcRow, srcCol);
          }
        });
        if (showRowTotal) {
          for (let m = 0; m < M; m++) {
            exactText![dstRow * outCols + colOrder.length * M + m] = exactAt(m, srcRow, C);
          }
        }
      }
    };
    rowOrder.forEach((srcRow, dstRow) => fillRow(srcRow, dstRow));
    if (showColTotal) fillRow(R, outRows - 1);
  }

  return {
    spec,
    rowKeys: [
      ...rowOrder.map((r) => rowGroups.keys[r]!),
      ...(hasOthers ? [["Others"]] : []),
    ],
    columnKeys:
      valuesPosition === "outer"
        ? spec.values.flatMap((measure) =>
            colOrder.map((c) => [
              measure.alias ?? `${measure.agg} of ${measure.field}`,
              ...colGroups.keys[c]!,
            ]),
          )
        : colOrder.map((c) => colGroups.keys[c]!),
    measureNames: spec.values.map(
      (m) => m.alias ?? `${m.agg} of ${m.field}`,
    ),
    cells,
    ...(exactText ? { exactText } : {}),
    rowCount: outRows,
    columnCount: outCols,
    hasRowGrandTotal: showRowTotal,
    hasColumnGrandTotal: showColTotal,
    valuesPosition,
    rowKinds: Array.from({ length: outRows }, (_, r) =>
      showColTotal && r === outRows - 1 ? "grandTotal" : "data",
    ),
    stats: {
      inputRows: table.rowCount,
      filteredRows,
      computeMs: performance.now() - started,
      resultBytes: cells.byteLength,
    },
  };
}

/** Human + agent readable execution plan. No computation performed. */
