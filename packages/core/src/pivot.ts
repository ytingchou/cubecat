import { decimalToNumber, formatDecimal } from "./decimal.js";
import { ColumnarTable, compareScalars, memberAt, type Column } from "./table.js";
import type {
  FilterSpec,
  MeasureSpec,
  PivotResult,
  PivotSpec,
  Scalar,
} from "./types.js";
import { assertValidPivotSpec } from "./validate.js";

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
function pivotCore(table: ColumnarTable, spec: PivotSpec): PivotResult {
  assertValidPivotSpec(spec, table);
  const started = performance.now();

  const mask = buildFilterMask(table, spec.filters ?? []);
  let filteredRows = 0;
  for (let i = 0; i < mask.length; i++) filteredRows += mask[i]!;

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
  const sum = new Float64Array(stateSize);
  const count = new Int32Array(stateSize);
  const min = new Float64Array(stateSize).fill(Number.POSITIVE_INFINITY);
  const max = new Float64Array(stateSize).fill(Number.NEGATIVE_INFINITY);
  const sumSq = new Float64Array(stateSize);
  const distinct = new Map<number, Set<number>>();
  const medianBuckets = new Map<number, number[]>();
  const firstVal = new Float64Array(stateSize).fill(Number.NaN);
  // Exact BigInt sums for Oracle NUMBER(p,s) measures.
  const exactSum: Array<bigint | null> = new Array(stateSize).fill(null);
  const isDecimalMeasure = spec.values.map((m) =>
    m.field === "*" ? false : table.column(m.field).type === "decimal",
  );
  const lastVal = new Float64Array(stateSize).fill(Number.NaN);
  const wantsDistinct = spec.values.some((m) => m.agg === "countDistinct");
  const wantsMedian = spec.values.some((m) => m.agg === "median");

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
    if (count[idx] === 0) firstVal[idx] = value;
    lastVal[idx] = value;
    count[idx] = count[idx]! + 1;
    if (!Number.isNaN(value)) {
      sum[idx] = sum[idx]! + value;
      sumSq[idx] = sumSq[idx]! + value * value;
      if (value < min[idx]!) min[idx] = value;
      if (value > max[idx]!) max[idx] = value;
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
    for (let i = 0; i < table.rowCount; i++) {
      if (mask[i] === 0) continue;
      const r = rowGroups.ids[i]!;
      const c = colGroups.ids[i]!;
      const cellIdx = r * stride + c;
      const rowTotalIdx = r * stride + C;
      const colTotalIdx = R * stride + c;
      const grandIdx = R * stride + C;
      for (let m = 0; m < M; m++) {
        const col = measureCols[m]!;
        const raw =
          col === null ? 1 : col.values.length > 0 ? Number(col.values[i]!) : 0;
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
      if (mask[i] === 0) continue;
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
        return min[idx]!;
      case "max":
        return max[idx]!;
      case "variance":
      case "stddev": {
        const mean = sum[idx]! / n;
        const variance = Math.max(0, sumSq[idx]! / n - mean * mean);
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
        return firstVal[idx]!;
      case "last":
        return lastVal[idx]!;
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

function applyShowAs(
  full: Float64Array,
  rows: number, // includes total row at rows-1
  colGroups: number, // includes total group at colGroups-1
  measures: number,
  specs: MeasureSpec[],
  rowKeys: Scalar[][] = [],
  columnKeys: Scalar[][] = [],
): void {
  const at = (r: number, c: number, m: number) =>
    full[r * colGroups * measures + c * measures + m]!;
  const set = (r: number, c: number, m: number, v: number) => {
    full[r * colGroups * measures + c * measures + m] = v;
  };
  const R = rows - 1;
  const C = colGroups - 1;

  specs.forEach((measure, m) => {
    const showAs = measure.showAs ?? "value";
    if (showAs === "value") return;
    // Snapshot this measure's plane; transforms read original values.
    const plane = new Float64Array(rows * colGroups);
    for (let r = 0; r < rows; r++)
      for (let c = 0; c < colGroups; c++) plane[r * colGroups + c] = at(r, c, m);
    const p = (r: number, c: number) => plane[r * colGroups + c]!;

    for (let r = 0; r < R; r++) {
      for (let c = 0; c < C; c++) {
        const v = p(r, c);
        let next = v;
        switch (showAs) {
          case "percentOfGrandTotal":
            next = v / p(R, C);
            break;
          case "percentOfRowTotal":
            next = v / p(r, C);
            break;
          case "percentOfColumnTotal":
            next = v / p(R, c);
            break;
          case "runningTotalDown": {
            let acc = 0;
            for (let rr = 0; rr <= r; rr++) acc += nanToZero(p(rr, c));
            next = acc;
            break;
          }
          case "runningTotalAcross": {
            let acc = 0;
            for (let cc = 0; cc <= c; cc++) acc += nanToZero(p(r, cc));
            next = acc;
            break;
          }
          case "differenceFromPreviousRow":
            next = r === 0 ? Number.NaN : v - p(r - 1, c);
            break;
          case "percentDifferenceFromPreviousRow":
            next = r === 0 ? Number.NaN : (v - p(r - 1, c)) / Math.abs(p(r - 1, c));
            break;
          case "rankInColumn": {
            let rank = 1;
            for (let rr = 0; rr < R; rr++) if (p(rr, c) > v) rank++;
            next = Number.isNaN(v) ? Number.NaN : rank;
            break;
          }
          case "rankInRow": {
            let rank = 1;
            for (let cc = 0; cc < C; cc++) if (p(r, cc) > v) rank++;
            next = Number.isNaN(v) ? Number.NaN : rank;
            break;
          }
          case "percentOfParentRowTotal": {
            // Share of the parent (first row dimension) subtotal.
            let parent = 0;
            for (let rr = 0; rr < R; rr++)
              if (rowKeys[rr]?.[0] === rowKeys[r]?.[0]) parent += nanToZero(p(rr, c));
            next = parent === 0 ? Number.NaN : v / parent;
            break;
          }
          case "percentOfParentColumnTotal": {
            let parent = 0;
            for (let cc = 0; cc < C; cc++)
              if (columnKeys[cc]?.[0] === columnKeys[c]?.[0]) parent += nanToZero(p(r, cc));
            next = parent === 0 ? Number.NaN : v / parent;
            break;
          }
          case "index":
            // Excel Index: (cell/rowTotal) / (columnTotal/grandTotal).
            next = (v / p(r, C)) / (p(R, c) / p(R, C));
            break;
          default:
            break;
        }
        set(r, c, m, next);
      }
    }
  });
}

function nanToZero(v: number): number {
  return Number.isNaN(v) ? 0 : v;
}

interface Groups {
  keys: Scalar[][];
  ids: Int32Array;
}

function buildGroups(
  table: ColumnarTable,
  fields: string[],
  mask: Uint8Array,
): Groups {
  const ids = new Int32Array(table.rowCount).fill(-1);
  if (fields.length === 0) {
    for (let i = 0; i < table.rowCount; i++) if (mask[i] === 1) ids[i] = 0;
    return { keys: [[]], ids };
  }
  const cols = fields.map((f) => table.column(f));
  const keys: Scalar[][] = [];

  // Composite integer key: pack codes radix-style when the cardinality
  // product fits in a safe integer — no string allocation per row.
  // Null occupies the extra slot at index = dictionary.length.
  const radixes = cols.map((col) => col.dictionary.length + 1);
  const product = radixes.reduce((a, b) => a * b, 1);
  if (product <= Number.MAX_SAFE_INTEGER) {
    const idOf = new Map<number, number>();
    for (let i = 0; i < table.rowCount; i++) {
      if (mask[i] === 0) continue;
      let key = 0;
      for (let f = 0; f < cols.length; f++) {
        const col = cols[f]!;
        const code = col.codes[i]!;
        key =
          key * radixes[f]! +
          (code === col.nullCode ? col.dictionary.length : code);
      }
      let id = idOf.get(key);
      if (id === undefined) {
        id = keys.length;
        idOf.set(key, id);
        keys.push(cols.map((col) => memberAt(col, i)));
      }
      ids[i] = id;
    }
  } else {
    const idOf = new Map<string, number>();
    for (let i = 0; i < table.rowCount; i++) {
      if (mask[i] === 0) continue;
      let key = "";
      for (const col of cols) key += `${col.codes[i]!},`;
      let id = idOf.get(key);
      if (id === undefined) {
        id = keys.length;
        idOf.set(key, id);
        keys.push(cols.map((col) => memberAt(col, i)));
      }
      ids[i] = id;
    }
  }

  // Sort groups by member values, then remap ids.
  const order = keys
    .map((_, i) => i)
    .sort((a, b) => compareTuples(keys[a]!, keys[b]!));
  const remap = new Int32Array(keys.length);
  order.forEach((oldId, newId) => {
    remap[oldId] = newId;
  });
  for (let i = 0; i < ids.length; i++) {
    if (ids[i]! >= 0) ids[i] = remap[ids[i]!]!;
  }
  return { keys: order.map((i) => keys[i]!), ids };
}

function compareTuples(a: Scalar[], b: Scalar[]): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const cmp = compareScalars(a[i]!, b[i]!);
    if (cmp !== 0) return cmp;
  }
  return a.length - b.length;
}

function buildFilterMask(
  table: ColumnarTable,
  filters: FilterSpec[],
): Uint8Array {
  const mask = new Uint8Array(table.rowCount).fill(1);
  for (const filter of filters) {
    const col = table.column(filter.field);
    for (let i = 0; i < table.rowCount; i++) {
      if (mask[i] === 0) continue;
      const member: Scalar = memberAt(col, i);
      if (!matches(member, filter)) mask[i] = 0;
    }
  }
  return mask;
}

function matches(member: Scalar, filter: FilterSpec): boolean {
  const v = filter.value;
  switch (filter.op) {
    case "isNull":
      return member === null;
    case "isNotNull":
      return member !== null;
    case "eq":
      return member === (v as Scalar);
    case "neq":
      return member !== (v as Scalar);
    case "in":
      return Array.isArray(v) && v.includes(member);
    case "notIn":
      return Array.isArray(v) && !v.includes(member);
    case "gt":
      return member !== null && compareScalars(member, v as Scalar) > 0;
    case "gte":
      return member !== null && compareScalars(member, v as Scalar) >= 0;
    case "lt":
      return member !== null && compareScalars(member, v as Scalar) < 0;
    case "lte":
      return member !== null && compareScalars(member, v as Scalar) <= 0;
    case "between":
      return (
        member !== null &&
        Array.isArray(v) &&
        compareScalars(member, v[0]!) >= 0 &&
        compareScalars(member, v[1]!) <= 0
      );
    case "contains":
      return typeof member === "string" && member.includes(String(v));
    case "startsWith":
      return typeof member === "string" && member.startsWith(String(v));
  }
}

/** Human + agent readable execution plan. No computation performed. */
export function explainPivot(
  table: ColumnarTable,
  spec: PivotSpec,
): { steps: string[]; estimatedRowGroups: number; estimatedColumnGroups: number } {
  const cardinality = (fields: string[]) =>
    fields.reduce(
      (acc, f) => acc * Math.max(1, table.column(f).dictionary.length),
      1,
    );
  const estimatedRowGroups = Math.min(table.rowCount, cardinality(spec.rows));
  const estimatedColumnGroups = Math.min(
    table.rowCount,
    cardinality(spec.columns),
  );
  return {
    estimatedRowGroups,
    estimatedColumnGroups,
    steps: [
      `Scan ${table.rowCount.toLocaleString()} rows (columnar, dictionary-encoded).`,
      `Apply ${spec.filters?.length ?? 0} filter(s) as a bitmap mask.`,
      `Group rows by [${spec.rows.join(", ") || "—"}] → ≤ ${estimatedRowGroups.toLocaleString()} groups.`,
      `Group columns by [${spec.columns.join(", ") || "—"}] → ≤ ${estimatedColumnGroups.toLocaleString()} groups.`,
      `Aggregate ${spec.values.map((m) => `${m.agg}(${m.field})`).join(", ")} in one pass, totals included.`,
      `Apply show-as transforms, sorting${spec.topN ? `, Top ${spec.topN}` : ""}, then hand a Float64Array matrix to the renderer.`,
    ],
  };
}

/**
 * Public pivot: core kernel + grouping dimensions, calculated fields,
 * subtotals and collapsed outline groups.
 */
export interface PivotOptions {
  /** Host-registered custom summary functions, by MeasureSpec.customAgg name. */
  customAggregators?: Record<string, (values: number[]) => number>;
}

export function pivot(
  table: ColumnarTable,
  spec: PivotSpec,
  options: PivotOptions = {},
): PivotResult {
  const started = performance.now();
  const effectiveTable = spec.groups?.length
    ? materializeGroups(table, spec)
    : table;

  const measureInRows = spec.valuesPosition === "rows";
  const coreSpec = measureInRows
    ? { ...spec, valuesPosition: "inner" as const }
    : spec;
  let result = pivotCore(effectiveTable, coreSpec);
  if (spec.values.some((m) => m.customAgg)) {
    result = applyCustomAggregators(effectiveTable, coreSpec, result, options);
  }
  if (spec.calculatedFields?.length) {
    result = applyCalculatedFields(result, spec);
  }

  const wantSubtotals =
    spec.subtotals !== undefined && spec.subtotals !== false ||
    (spec.collapsedGroups?.length ?? 0) > 0;
  if (wantSubtotals && spec.rows.length > 1) {
    result = mergeSubtotals(effectiveTable, coreSpec, result);
  }
  if (measureInRows) result = transposeMeasuresToRows(result, spec);
  result.stats.computeMs = performance.now() - started;
  return result;
}

function materializeGroups(
  table: ColumnarTable,
  spec: PivotSpec,
): ColumnarTable {
  const columns = new Map(table.columns);
  for (const group of spec.groups ?? []) {
    const source = table.column(group.field);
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
function evalExpression(
  expression: string,
  values: Map<string, number>,
): number {
  const names = [...values.keys()].sort((a, b) => b.length - a.length);
  let pos = 0;
  const skip = () => { while (expression[pos] === " ") pos++; };
  const parseExpr = (): number => {
    let left = parseTerm();
    for (;;) {
      skip();
      if (expression[pos] === "+") { pos++; left += parseTerm(); }
      else if (expression[pos] === "-") { pos++; left -= parseTerm(); }
      else return left;
    }
  };
  const parseTerm = (): number => {
    let left = parseFactor();
    for (;;) {
      skip();
      if (expression[pos] === "*") { pos++; left *= parseFactor(); }
      else if (expression[pos] === "/") {
        pos++;
        const divisor = parseFactor();
        left = divisor === 0 ? Number.NaN : left / divisor;
      } else return left;
    }
  };
  const parseFactor = (): number => {
    skip();
    if (expression[pos] === "-") { pos++; return -parseFactor(); }
    if (expression[pos] === "(") {
      pos++;
      const value = parseExpr();
      skip();
      if (expression[pos] === ")") pos++;
      return value;
    }
    for (const name of names) {
      if (expression.startsWith(name, pos)) {
        pos += name.length;
        return values.get(name)!;
      }
    }
    const num = expression.slice(pos).match(/^\d+\.?\d*/);
    if (num) {
      pos += num[0].length;
      return Number(num[0]);
    }
    throw new Error(
      `Unknown name in calculated field expression "${expression}" at ${pos}. ` +
        `Available measures: ${names.join(", ")}`,
    );
  };
  return parseExpr();
}

function applyCalculatedFields(
  result: PivotResult,
  spec: PivotSpec,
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
  const cells = new Float64Array(rows * newCols).fill(Number.NaN);
  const exactText = result.exactText
    ? new Array<string | null>(rows * newCols).fill(null)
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
  };
}

function mergeSubtotals(
  table: ColumnarTable,
  spec: PivotSpec,
  base: PivotResult,
): PivotResult {
  // Multi-level subtotals: one subtotal result per prefix length
  // (1..rows-1), each honoring custom-total aggregation overrides.
  const levels: Array<{ result: PivotResult; byKey: Map<string, number> }> = [];
  for (let level = 1; level < spec.rows.length; level++) {
    const subSpec: PivotSpec = {
      ...spec,
      rows: spec.rows.slice(0, level),
      values: spec.values.map((m) => {
        const alias = m.alias ?? `${m.agg} of ${m.field}`;
        const override = spec.subtotalAgg?.[alias];
        return override ? { ...m, agg: override } : m;
      }),
      totals: { ...spec.totals, columnGrandTotal: false },
    };
    delete subSpec.subtotals;
    delete subSpec.collapsedGroups;
    delete subSpec.topN;
    delete subSpec.topNOthers;
    const subtotal = pivot(table, subSpec);
    const byKey = new Map<string, number>();
    subtotal.rowKeys.forEach((key, i) =>
      byKey.set(key.map((k) => String(k ?? "")).join("\u0001"), i),
    );
    levels.push({ result: subtotal, byKey });
  }
  const collapsed = new Set(spec.collapsedGroups ?? []);
  const position = spec.subtotals === "top" ? "top" : "bottom";
  const dataRows = base.hasColumnGrandTotal
    ? base.rowCount - 1
    : base.rowCount;

  interface OutRow {
    kind: "data" | "subtotal" | "grandTotal";
    key: Scalar[];
    source: PivotResult;
    sourceRow: number;
  }
  const out: OutRow[] = [];
  const prefixOf = (row: number, level: number) =>
    base.rowKeys[row]!.slice(0, level).map((k) => String(k ?? "")).join("\u0001");
  const subtotalRow = (row: number, level: number): OutRow => {
    const { result: subtotal, byKey } = levels[level - 1]!;
    const key = base.rowKeys[row]!.slice(0, level);
    return {
      kind: "subtotal",
      key: [
        ...key,
        `${String(key[level - 1] ?? "")} Subtotal`,
        ...Array.from(
          { length: Math.max(0, spec.rows.length - level - 1) },
          () => null,
        ),
      ].slice(0, spec.rows.length),
      source: subtotal,
      sourceRow: byKey.get(prefixOf(row, level)) ?? -1,
    };
  };
  for (let r = 0; r < dataRows; r++) {
    const label = String(base.rowKeys[r]![0] ?? "");
    if (position === "top") {
      for (let level = 1; level < spec.rows.length; level++) {
        if (r === 0 || prefixOf(r, level) !== prefixOf(r - 1, level)) {
          out.push(subtotalRow(r, level));
        }
      }
    }
    if (!collapsed.has(label)) {
      out.push({ kind: "data", key: base.rowKeys[r]!, source: base, sourceRow: r });
    }
    if (position === "bottom" && !collapsed.has(label)) {
      for (let level = spec.rows.length - 1; level >= 1; level--) {
        if (r === dataRows - 1 || prefixOf(r, level) !== prefixOf(r + 1, level)) {
          out.push(subtotalRow(r, level));
        }
      }
    } else if (position === "bottom" && collapsed.has(label)) {
      const nextLabel = r + 1 < dataRows ? String(base.rowKeys[r + 1]![0] ?? "") : null;
      if (nextLabel !== label) out.push(subtotalRow(r, 1));
    }
  }
  if (base.hasColumnGrandTotal) {
    out.push({
      kind: "grandTotal",
      key: base.rowKeys[base.rowCount - 1] ??
        Array.from({ length: spec.rows.length }, () => null),
      source: base,
      sourceRow: base.rowCount - 1,
    });
  }

  const cols = base.columnCount;
  const cells = new Float64Array(out.length * cols);
  const exactText = base.exactText
    ? new Array<string | null>(out.length * cols).fill(null)
    : undefined;
  out.forEach((row, dst) => {
    if (row.sourceRow < 0) return;
    cells.set(
      row.source.cells.subarray(
        row.sourceRow * cols,
        (row.sourceRow + 1) * cols,
      ),
      dst * cols,
    );
    if (exactText && row.source.exactText) {
      for (let c = 0; c < cols; c++) {
        exactText[dst * cols + c] =
          row.source.exactText[row.sourceRow * cols + c] ?? null;
      }
    }
  });

  return {
    ...base,
    cells,
    ...(exactText ? { exactText } : {}),
    rowKeys: out.map((r) => r.key),
    rowKinds: out.map((r) => r.kind),
    rowCount: out.length,
  };
}

/** Custom summaries: host functions over raw values per cell (inner layout). */
function applyCustomAggregators(
  table: ColumnarTable,
  spec: PivotSpec,
  result: PivotResult,
  options: PivotOptions,
): PivotResult {
  const cells = new Float64Array(result.cells);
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
function transposeMeasuresToRows(result: PivotResult, spec: PivotSpec): PivotResult {
  const measures = spec.values.length;
  const colGroups = result.columnCount / measures;
  const dataRows = result.hasColumnGrandTotal ? result.rowCount - 1 : result.rowCount;
  const outRows = dataRows * measures + (result.hasColumnGrandTotal ? measures : 0);
  const cells = new Float64Array(outRows * colGroups);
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
  };
}
