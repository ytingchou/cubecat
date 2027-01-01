import { decimalToNumber, formatDecimal } from "./decimal.js";
import { compareScalars, memberAt, type Column, type ColumnarTable } from "./table.js";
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
export function pivot(table: ColumnarTable, spec: PivotSpec): PivotResult {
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

  applyShowAs(full, fullRows, C + 1, M, spec.values);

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
  if (spec.topN !== undefined && spec.topN > 0) {
    const byTotal = [...rowOrder].sort(
      (a, b) =>
        (full[b * fullCols + C * M] ?? 0) - (full[a * fullCols + C * M] ?? 0),
    );
    const keep = new Set(byTotal.slice(0, spec.topN));
    rowOrder = rowOrder.filter((r) => keep.has(r));
  }

  let colOrder = Array.from({ length: C }, (_, i) => i);
  if (spec.columnSort?.direction === "desc" && spec.columnSort.by === "key") {
    colOrder.reverse();
  }

  const valuesPosition = spec.valuesPosition ?? "inner";
  const outRows = rowOrder.length + (showColTotal ? 1 : 0);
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
    rowKeys: rowOrder.map((r) => rowGroups.keys[r]!),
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
