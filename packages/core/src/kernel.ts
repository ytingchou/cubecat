import { decimalToNumber, formatDecimal } from "./decimal.js";
import type { Column, ColumnarTable } from "./table.js";
import type { PivotResult, PivotSpec, Scalar } from "./types.js";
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
 *  4. Memory is budgeted, not assumed. The dense state is
 *     O(measures x rowGroups x colGroups); a few hundred KB of
 *     high-cardinality data (10k x 10k groups, 0.01% density) would
 *     otherwise allocate gigabytes. When the estimated dense state
 *     exceeds `maxStateBytes`, aggregation switches to a sparse
 *     Map keyed by composite group index holding only non-empty
 *     cells (totals included). The dense *result* matrix is guarded
 *     separately by `maxResultBytes`: beyond it we throw CC033 with
 *     a repair hint instead of crashing the tab. Row-reducing specs
 *     (topN / summaryFilter) are evaluated on the sparse state
 *     before materializing, so they can rescue an otherwise
 *     oversized result.
 */
export interface KernelOptions {
  /**
   * Dense aggregation-state budget in bytes. Above it, sparse
   * aggregation is used. Default 256 MiB.
   */
  maxStateBytes?: number;
  /**
   * Dense result-matrix budget in bytes (cells + exactText slots).
   * Above it, pivot throws CC033. Default 512 MiB.
   */
  maxResultBytes?: number;
}

export const DEFAULT_MAX_STATE_BYTES = 256 * 1024 * 1024;
export const DEFAULT_MAX_RESULT_BYTES = 512 * 1024 * 1024;

interface SparseState {
  count: number;
  sum: number;
  min: number;
  max: number;
  sumSq: number;
  first: number;
  last: number;
  exact: bigint | null;
}

function resultTooLarge(
  estimatedBytes: number,
  budget: number,
  rows: number,
  cols: number,
): Error {
  const mb = (n: number) => `${(n / (1024 * 1024)).toFixed(1)} MiB`;
  return Object.assign(
    new Error(
      `[CC033] Pivot result matrix would be ~${mb(estimatedBytes)} ` +
        `(${rows.toLocaleString()} rows x ${cols.toLocaleString()} columns), ` +
        `over the ${mb(budget)} result budget. ` +
        `Hint: add a filter, Top N (topN), a summaryFilter, group the ` +
        `high-cardinality dimension into ranges, or raise ` +
        `options.maxResultBytes if the host can afford it.`,
    ),
    { code: "CC033" },
  );
}

export function pivotCore(
  table: ColumnarTable,
  spec: PivotSpec,
  options: KernelOptions = {},
): PivotResult {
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
  // Totals planes are also read by index show-as and by measure
  // row ordering / summary filter / Top N (row-total column), even
  // when grand totals are hidden. Missing this made index NaN and
  // ordering undefined with totals off (engine differential catch).
  const needTotals =
    showRowTotal ||
    showColTotal ||
    spec.topN !== undefined ||
    spec.summaryFilter !== undefined ||
    (spec.rowSort !== undefined && spec.rowSort.by !== "key") ||
    spec.values.some((m) => {
      const showAs = m.showAs ?? "value";
      return showAs.startsWith("percentOf") || showAs === "index";
    });

  // State layout: [measure][row 0..R][col 0..C], index R / C = totals.
  const stride = C + 1;
  const stateSize = M * (R + 1) * stride;
  const aggs = new Set(spec.values.map((m) => m.agg));
  const isDecimalMeasure = spec.values.map((m) =>
    m.field === "*" ? false : table.column(m.field).type === "decimal",
  );
  const hasDecimal = isDecimalMeasure.some(Boolean);
  // Estimate dense state bytes before allocating anything: sum(8) +
  // count(4) per cell, plus only the auxiliary planes the requested
  // aggregators need. This estimate is the planner: over budget ->
  // sparse aggregation instead of a multi-GB dense allocation.
  const bytesPerState =
    12 +
    (aggs.has("min") ? 8 : 0) +
    (aggs.has("max") ? 8 : 0) +
    (aggs.has("variance") || aggs.has("stddev") ? 8 : 0) +
    (aggs.has("first") ? 8 : 0) +
    (aggs.has("last") ? 8 : 0) +
    (hasDecimal ? 8 : 0);
  const estimatedStateBytes = stateSize * bytesPerState;
  const maxStateBytes = options.maxStateBytes ?? DEFAULT_MAX_STATE_BYTES;
  const maxResultBytes = options.maxResultBytes ?? DEFAULT_MAX_RESULT_BYTES;
  const sparse = estimatedStateBytes > maxStateBytes;

  // Result-matrix guard, checked before aggregation when nothing in
  // the spec can shrink the row count. topN / summaryFilter specs
  // are checked after ordering, on the actual output size.
  const valuesPosition = spec.valuesPosition ?? "inner";
  const outColsUpper =
    valuesPosition === "outer"
      ? M * (C + (showRowTotal ? 1 : 0))
      : (C + (showRowTotal ? 1 : 0)) * M;
  const bytesPerResultCell = 8 + (hasDecimal ? 8 : 0);
  const canShrinkRows =
    (spec.topN !== undefined && spec.topN > 0) || spec.summaryFilter !== undefined;
  if (!canShrinkRows) {
    const estimated = (R + 2) * outColsUpper * bytesPerResultCell;
    if (estimated > maxResultBytes) {
      throw resultTooLarge(estimated, maxResultBytes, R + 2, outColsUpper);
    }
  }

  // Dense planes (allocated only on the dense path).
  const sum = sparse ? null : new Float64Array(stateSize);
  const count = sparse ? null : new Int32Array(stateSize);
  const min =
    !sparse && aggs.has("min")
      ? new Float64Array(stateSize).fill(Number.POSITIVE_INFINITY)
      : null;
  const max =
    !sparse && aggs.has("max")
      ? new Float64Array(stateSize).fill(Number.NEGATIVE_INFINITY)
      : null;
  const sumSq =
    !sparse && (aggs.has("variance") || aggs.has("stddev"))
      ? new Float64Array(stateSize)
      : null;
  const firstVal =
    !sparse && aggs.has("first") ? new Float64Array(stateSize).fill(Number.NaN) : null;
  const lastVal =
    !sparse && aggs.has("last") ? new Float64Array(stateSize).fill(Number.NaN) : null;
  // Exact BigInt sums for Oracle NUMBER(p,s) measures.
  const exactSum: Array<bigint | null> =
    !sparse && hasDecimal ? new Array(stateSize).fill(null) : [];
  // Sparse state: only non-empty (measure,row,col) cells, totals
  // included. Key is the composite index while it stays a safe
  // integer, else a string tuple.
  const sparseState = sparse ? new Map<number | string, SparseState>() : null;
  const indexSafe = stateSize <= Number.MAX_SAFE_INTEGER;
  const keyOf = (m: number, r: number, c: number): number | string =>
    indexSafe ? (m * (R + 1) + r) * stride + c : `${m},${r},${c}`;
  const distinct = new Map<number | string, Set<number>>();
  const medianBuckets = new Map<number | string, number[]>();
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
    const key = keyOf(m, r, c);
    if (sparseState) {
      let st = sparseState.get(key);
      if (!st) {
        st = {
          count: 0,
          sum: 0,
          min: Number.POSITIVE_INFINITY,
          max: Number.NEGATIVE_INFINITY,
          sumSq: 0,
          first: Number.NaN,
          last: Number.NaN,
          exact: null,
        };
        sparseState.set(key, st);
      }
      if (exact !== undefined) st.exact = (st.exact ?? 0n) + exact;
      if (st.count === 0) st.first = value;
      st.last = value;
      st.count += 1;
      if (!Number.isNaN(value)) {
        st.sum += value;
        st.sumSq += value * value;
        if (value < st.min) st.min = value;
        if (value > st.max) st.max = value;
      }
    } else {
      const idx = key as number;
      if (exact !== undefined) {
        exactSum[idx] = (exactSum[idx] ?? 0n) + exact;
      }
      if (firstVal && count![idx] === 0) firstVal[idx] = value;
      if (lastVal) lastVal[idx] = value;
      count![idx] = count![idx]! + 1;
      if (!Number.isNaN(value)) {
        sum![idx] = sum![idx]! + value;
        if (sumSq) sumSq[idx] = sumSq[idx]! + value * value;
        if (min && value < min[idx]!) min[idx] = value;
        if (max && value > max[idx]!) max[idx] = value;
      }
    }
    if (wantsDistinct && spec.values[m]!.agg === "countDistinct" && code >= 0) {
      let set = distinct.get(key);
      if (!set) distinct.set(key, (set = new Set()));
      set.add(code);
    }
    if (wantsMedian && spec.values[m]!.agg === "median" && !Number.isNaN(value)) {
      let bucket = medianBuckets.get(key);
      if (!bucket) medianBuckets.set(key, (bucket = []));
      bucket.push(value);
    }
  };

  // Fast path: sum/count/avg only — fully inlined, no per-cell function
  // calls, no min/max/distinct bookkeeping. This is the 95% case
  // (DevExpress/Excel default measures) and the 300 MB workhorse.
  const fastPath =
    !sparse &&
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
        count![a] = count![a]! + 1;
        sum![a] = sum![a]! + value;
        if (needTotals) {
          const b = base + rowTotalIdx;
          const d = base + colTotalIdx;
          const e = base + grandIdx;
          count![b] = count![b]! + 1;
          sum![b] = sum![b]! + value;
          count![d] = count![d]! + 1;
          sum![d] = sum![d]! + value;
          count![e] = count![e]! + 1;
          sum![e] = sum![e]! + value;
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
              : ((col.values as BigInt64Array)[i * 2]! << 64n) |
                BigInt.asUintN(64, (col.values as BigInt64Array)[i * 2 + 1]!)
            : undefined;
        const scaled = scaledRaw === -(1n << 127n) ? undefined : scaledRaw;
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
        const exact = isDecimal && spec.values[m]!.agg === "sum" ? scaled : undefined;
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
    const key = keyOf(m, r, c);
    const st = sparseState?.get(key);
    const idx = key as number;
    const n = sparseState ? (st?.count ?? 0) : count![idx]!;
    if (n === 0) return Number.NaN;
    const sumV = sparseState ? st!.sum : sum![idx]!;
    switch (spec.values[m]!.agg) {
      case "sum":
        return sumV;
      case "count":
        return n;
      case "countDistinct":
        return distinct.get(key)?.size ?? 0;
      case "avg":
        return sumV / n;
      case "min":
        return sparseState ? st!.min : min![idx]!;
      case "max":
        return sparseState ? st!.max : max![idx]!;
      case "variance":
      case "stddev": {
        const mean = sumV / n;
        const sumSqV = sparseState ? st!.sumSq : sumSq![idx]!;
        const variance = Math.max(0, sumSqV / n - mean * mean);
        return spec.values[m]!.agg === "variance" ? variance : Math.sqrt(variance);
      }
      case "median": {
        const bucket = medianBuckets.get(key);
        if (!bucket || bucket.length === 0) return Number.NaN;
        const sorted = [...bucket].sort((a, b) => a - b);
        const mid = Math.floor(sorted.length / 2);
        return sorted.length % 2 === 1
          ? sorted[mid]!
          : (sorted[mid - 1]! + sorted[mid]!) / 2;
      }
      case "first":
        return sparseState ? st!.first : firstVal![idx]!;
      case "last":
        return sparseState ? st!.last : lastVal![idx]!;
    }
  };

  // Cell accessor after show-as transforms. Dense path materializes
  // the full matrix (bounded by the state budget) and transforms it
  // in place; sparse path computes transforms on demand from the
  // sparse state + small precomputed helpers, never materializing
  // R x C. Totals row/column are never transformed (dense parity).
  let getCell: (m: number, r: number, c: number) => number;
  if (!sparse) {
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
    getCell = (m, r, c) => full[r * fullCols + c * M + m]!;
  } else {
    getCell = sparseCellAccessor(
      spec,
      R,
      C,
      sparseState!,
      finalize,
      rowGroups.keys,
      colGroups.keys,
    );
  }

  // Row ordering: key asc by default (groups already sorted); measure
  // sort / summary filter / Top-N read the row-total column, which
  // show-as never transforms.
  let rowOrder = Array.from({ length: R }, (_, i) => i);
  const measureIndexByAlias = new Map(
    spec.values.map((m, i) => [m.alias ?? `${m.agg} of ${m.field}`, i]),
  );
  if (spec.rowSort && spec.rowSort.by !== "key") {
    const m = measureIndexByAlias.get(spec.rowSort.by) ?? 0;
    const dir = spec.rowSort.direction === "desc" ? -1 : 1;
    rowOrder.sort((a, b) => dir * ((getCell(m, a, C) ?? 0) - (getCell(m, b, C) ?? 0)));
  } else if (spec.rowSort?.direction === "desc") {
    rowOrder.reverse();
  }
  if (spec.summaryFilter) {
    const m = measureIndexByAlias.get(spec.summaryFilter.measure) ?? 0;
    const { op, value } = spec.summaryFilter;
    rowOrder = rowOrder.filter((r) => {
      const total = getCell(m, r, C) ?? Number.NaN;
      return op === "gt"
        ? total > value
        : op === "gte"
          ? total >= value
          : op === "lt"
            ? total < value
            : total <= value;
    });
  }
  let othersRows: number[] = [];
  if (spec.topN !== undefined && spec.topN > 0) {
    const byTotal = [...rowOrder].sort(
      (a, b) => (getCell(0, b, C) ?? 0) - (getCell(0, a, C) ?? 0),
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
  const colDst = new Map(colOrder.map((src, dst) => [src, dst]));

  const outRows = rowOrder.length + (hasOthers ? 1 : 0) + (showColTotal ? 1 : 0);
  const outCols = outColsUpper;
  // Actual-size result guard (the early check used an upper bound;
  // row-reducing specs land here with their true output size).
  const resultBytes = outRows * outCols * bytesPerResultCell;
  if (resultBytes > maxResultBytes) {
    throw resultTooLarge(resultBytes, maxResultBytes, outRows, outCols);
  }
  const cells = new Float64Array(outRows * outCols).fill(Number.NaN);

  const dstColOf = (m: number, srcCol: number): number =>
    valuesPosition === "outer"
      ? m * (colOrder.length + (showRowTotal ? 1 : 0)) +
        (srcCol === C ? colOrder.length : colDst.get(srcCol)!)
      : (srcCol === C ? colOrder.length : colDst.get(srcCol)!) * M + m;

  const copyRow = (srcRow: number, dstRow: number): void => {
    for (let m = 0; m < M; m++) {
      for (const srcCol of colOrder) {
        cells[dstRow * outCols + dstColOf(m, srcCol)] = getCell(m, srcRow, srcCol);
      }
      if (showRowTotal) {
        cells[dstRow * outCols + dstColOf(m, C)] = getCell(m, srcRow, C);
      }
    }
  };
  rowOrder.forEach((srcRow, dstRow) => copyRow(srcRow, dstRow));
  if (hasOthers) {
    // Others = sum of dropped rows (additive measures; documented).
    const dstRow = rowOrder.length;
    const addOthers = (m: number, c: number, v: number): void => {
      if (Number.isNaN(v)) return;
      if (c === C && !showRowTotal) return;
      const idx = dstRow * outCols + dstColOf(m, c);
      cells[idx] = (Number.isNaN(cells[idx]!) ? 0 : cells[idx]!) + v;
    };
    const allValue = spec.values.every((m) => (m.showAs ?? "value") === "value");
    if (sparseState && allValue) {
      // Walk sparse entries of dropped rows only: O(non-empty),
      // not O(othersRows x C).
      const othersSet = new Set(othersRows);
      for (const [key] of sparseState) {
        const [m, r, c] = decodeKey(key, R, stride);
        if (r < R && othersSet.has(r)) addOthers(m, c, finalize(m, r, c));
      }
    } else {
      for (const srcRow of othersRows) {
        for (let c = 0; c < C + 1; c++) {
          for (let m = 0; m < M; m++) addOthers(m, c, getCell(m, srcRow, c));
        }
      }
    }
  }
  if (showColTotal) copyRow(R, outRows - 1);

  // Exact decimal text for NUMBER(p,s) sum measures (showAs=value only).
  let exactText: Array<string | null> | undefined;
  if (hasDecimal) {
    exactText = new Array<string | null>(outRows * outCols).fill(null);
    const exactAt = (m: number, r: number, c: number): string | null => {
      if (!isDecimalMeasure[m] || spec.values[m]!.agg !== "sum") return null;
      if ((spec.values[m]!.showAs ?? "value") !== "value") return null;
      const total = sparseState
        ? (sparseState.get(keyOf(m, r, c))?.exact ?? null)
        : exactSum[keyOf(m, r, c) as number];
      if (total === null || total === undefined) return null;
      return formatDecimal(total, measureCols[m]!.decimalScale ?? 0);
    };
    const fillRow = (srcRow: number, dstRow: number): void => {
      for (let m = 0; m < M; m++) {
        for (const srcCol of colOrder) {
          exactText![dstRow * outCols + dstColOf(m, srcCol)] = exactAt(
            m,
            srcRow,
            srcCol,
          );
        }
        if (showRowTotal) {
          exactText![dstRow * outCols + dstColOf(m, C)] = exactAt(m, srcRow, C);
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
    measureNames: spec.values.map((m) => m.alias ?? `${m.agg} of ${m.field}`),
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
      execution: sparse ? "sparse" : "dense",
      estimatedStateBytes,
    },
  };
}

function decodeKey(
  key: number | string,
  R: number,
  stride: number,
): [number, number, number] {
  if (typeof key === "string") {
    const [m, r, c] = key.split(",").map(Number);
    return [m!, r!, c!];
  }
  const c = key % stride;
  const rest = (key - c) / stride;
  const r = rest % (R + 1);
  const m = (rest - r) / (R + 1);
  return [m, r, c];
}

const nanToZero = (v: number): number => (Number.isNaN(v) ? 0 : v);
const labelKey = (v: Scalar): string => `${typeof v}:${String(v)}`;

/**
 * Show-as transforms over sparse state, mirroring applyShowAs
 * semantics exactly (including running totals filling empty cells
 * and percent-of-parent summing raw values) without materializing
 * the R x C matrix. Helpers are built only for measures that need
 * them, from non-empty entries: O(non-empty log non-empty).
 */
function sparseCellAccessor(
  spec: PivotSpec,
  R: number,
  C: number,
  state: Map<number | string, SparseState>,
  finalize: (m: number, r: number, c: number) => number,
  rowKeys: Scalar[][],
  columnKeys: Scalar[][],
): (m: number, r: number, c: number) => number {
  const stride = C + 1;
  interface Helpers {
    // runningTotalDown: per column, sorted rows + prefix sums.
    down?: Map<number, { at: number[]; prefix: number[] }>;
    across?: Map<number, { at: number[]; prefix: number[] }>;
    rankCol?: Map<number, number[]>; // sorted values per column
    rankRow?: Map<number, number[]>;
    parentRow?: Map<string, number>; // `${c}|${label}` -> raw sum
    parentCol?: Map<string, number>; // `${r}|${label}` -> raw sum
  }
  const helpers: Helpers[] = spec.values.map(() => ({}));
  const need = (m: number, kind: keyof Helpers): boolean => {
    const showAs = spec.values[m]!.showAs ?? "value";
    return (
      (kind === "down" && showAs === "runningTotalDown") ||
      (kind === "across" && showAs === "runningTotalAcross") ||
      (kind === "rankCol" && showAs === "rankInColumn") ||
      (kind === "rankRow" && showAs === "rankInRow") ||
      (kind === "parentRow" && showAs === "percentOfParentRowTotal") ||
      (kind === "parentCol" && showAs === "percentOfParentColumnTotal")
    );
  };
  if (
    spec.values.some((_, m) =>
      (
        ["down", "across", "rankCol", "rankRow", "parentRow", "parentCol"] as const
      ).some((k) => need(m, k)),
    )
  ) {
    for (const key of state.keys()) {
      const [m, r, c] = decodeKey(key, R, stride);
      if (r >= R || c >= C) continue; // data cells only
      const h = helpers[m]!;
      const v = finalize(m, r, c);
      if (need(m, "down")) {
        const map = (h.down ??= new Map());
        const entry = map.get(c) ?? { at: [], prefix: [] };
        entry.at.push(r);
        entry.prefix.push(nanToZero(v));
        map.set(c, entry);
      }
      if (need(m, "across")) {
        const map = (h.across ??= new Map());
        const entry = map.get(r) ?? { at: [], prefix: [] };
        entry.at.push(c);
        entry.prefix.push(nanToZero(v));
        map.set(r, entry);
      }
      if (need(m, "rankCol") && !Number.isNaN(v)) {
        const map = (h.rankCol ??= new Map());
        const arr = map.get(c) ?? [];
        arr.push(v);
        map.set(c, arr);
      }
      if (need(m, "rankRow") && !Number.isNaN(v)) {
        const map = (h.rankRow ??= new Map());
        const arr = map.get(r) ?? [];
        arr.push(v);
        map.set(r, arr);
      }
      if (need(m, "parentRow")) {
        const map = (h.parentRow ??= new Map());
        const k = `${c}|${labelKey(rowKeys[r]?.[0] ?? null)}`;
        map.set(k, (map.get(k) ?? 0) + nanToZero(v));
      }
      if (need(m, "parentCol")) {
        const map = (h.parentCol ??= new Map());
        const k = `${r}|${labelKey(columnKeys[c]?.[0] ?? null)}`;
        map.set(k, (map.get(k) ?? 0) + nanToZero(v));
      }
    }
    for (const h of helpers) {
      for (const map of [h.down, h.across]) {
        if (!map) continue;
        for (const entry of map.values()) {
          const order = entry.at
            .map((_, i) => i)
            .sort((a, b) => entry.at[a]! - entry.at[b]!);
          const at = order.map((i) => entry.at[i]!);
          const prefix: number[] = [];
          let acc = 0;
          for (const i of order) {
            acc += entry.prefix[i]!;
            prefix.push(acc);
          }
          entry.at = at;
          entry.prefix = prefix;
        }
      }
      for (const map of [h.rankCol, h.rankRow]) {
        if (!map) continue;
        for (const arr of map.values()) arr.sort((a, b) => a - b);
      }
    }
  }
  const prefixUpTo = (
    entry: { at: number[]; prefix: number[] } | undefined,
    upto: number,
  ): number => {
    if (!entry) return 0;
    let lo = 0;
    let hi = entry.at.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (entry.at[mid]! <= upto) lo = mid + 1;
      else hi = mid;
    }
    return lo === 0 ? 0 : entry.prefix[lo - 1]!;
  };
  const rankOf = (sorted: number[] | undefined, v: number): number => {
    if (!sorted) return 1;
    // rank = 1 + count(values > v)
    let lo = 0;
    let hi = sorted.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (sorted[mid]! <= v) lo = mid + 1;
      else hi = mid;
    }
    return 1 + (sorted.length - lo);
  };

  return (m, r, c) => {
    const showAs = spec.values[m]!.showAs ?? "value";
    if (showAs === "value" || r >= R || c >= C) return finalize(m, r, c);
    const v = finalize(m, r, c);
    const h = helpers[m]!;
    switch (showAs) {
      case "percentOfGrandTotal":
        return v / finalize(m, R, C);
      case "percentOfRowTotal":
        return v / finalize(m, r, C);
      case "percentOfColumnTotal":
        return v / finalize(m, R, c);
      case "runningTotalDown":
        return prefixUpTo(h.down?.get(c), r);
      case "runningTotalAcross":
        return prefixUpTo(h.across?.get(r), c);
      case "differenceFromPreviousRow":
        return r === 0 ? Number.NaN : v - finalize(m, r - 1, c);
      case "percentDifferenceFromPreviousRow":
        return r === 0
          ? Number.NaN
          : (v - finalize(m, r - 1, c)) / Math.abs(finalize(m, r - 1, c));
      case "rankInColumn":
        return Number.isNaN(v) ? Number.NaN : rankOf(h.rankCol?.get(c), v);
      case "rankInRow":
        return Number.isNaN(v) ? Number.NaN : rankOf(h.rankRow?.get(r), v);
      case "percentOfParentRowTotal": {
        const parent =
          h.parentRow?.get(`${c}|${labelKey(rowKeys[r]?.[0] ?? null)}`) ?? 0;
        return parent === 0 ? Number.NaN : v / parent;
      }
      case "percentOfParentColumnTotal": {
        const parent =
          h.parentCol?.get(`${r}|${labelKey(columnKeys[c]?.[0] ?? null)}`) ?? 0;
        return parent === 0 ? Number.NaN : v / parent;
      }
      case "index":
        return v / finalize(m, r, C) / (finalize(m, R, c) / finalize(m, R, C));
      default:
        return v;
    }
  };
}

/** Human + agent readable execution plan. No computation performed. */
