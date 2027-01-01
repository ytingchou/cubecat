import { pivot } from "./pivot.js";
import type {
  MeasureSpec,
  PivotResult,
  PivotSpec,
  Scalar,
  ShowAs,
} from "./types.js";
import type { ColumnarTable } from "./table.js";

/**
 * PivotEngine — incremental recomputation over a fixed table.
 *
 * Aggregation (the expensive scan over source rows) depends only on
 * rows / columns / values(field+agg) / filters / groups. Everything
 * else — showAs, sorting, Top N, subtotals, collapsed groups,
 * calculated fields, valuesPosition, totals visibility — is a
 * post-processing transform over the aggregated matrix.
 *
 * So the engine caches one base result per aggregation key, computed
 * with showAs="value", both grand totals present, inner layout, no
 * sorting/TopN/subtotals/calculated fields. Later spec changes that
 * only touch post-processing reuse that base and never re-scan the
 * table. `stats.fullComputes` counts aggregation-key misses;
 * `stats.cacheHits` counts reuses.
 *
 * Honest limits:
 * - Changing rows/columns/values/filters/groups is a full compute.
 * - The first compute for a multi-level row spec also aggregates the
 *   first-dimension subtotal base (one extra, narrower aggregation)
 *   so toggling subtotals later is also free.
 * - Post-processing still allocates a fresh result matrix per call
 *   (callers may mutate results safely); it is O(result cells), not
 *   O(source rows).
 */
export class PivotEngine {
  readonly stats = { fullComputes: 0, cacheHits: 0 };
  private cache = new Map<
    string,
    { base: PivotResult; subtotalBase: PivotResult | null }
  >();

  constructor(
    private readonly table: ColumnarTable,
    private readonly options: { maxEntries?: number } = {},
  ) {}

  pivot(spec: PivotSpec): PivotResult {
    const started = performance.now();
    const key = aggregationKey(spec);
    let entry = this.cache.get(key);
    if (!entry) {
      this.stats.fullComputes++;
      const base = pivot(this.table, baseSpec(spec));
      const subtotalBase =
        spec.rows.length > 1
          ? pivot(this.table, {
              ...baseSpec(spec),
              rows: [spec.rows[0]!],
            })
          : null;
      entry = { base, subtotalBase };
      this.cache.set(key, entry);
      const max = this.options.maxEntries ?? 32;
      while (this.cache.size > max) {
        const oldest = this.cache.keys().next().value;
        if (oldest === undefined) break;
        this.cache.delete(oldest);
      }
    } else {
      this.stats.cacheHits++;
    }

    let result = postProcess(entry.base, spec);
    const wantSubtotals =
      (spec.subtotals !== undefined && spec.subtotals !== false) ||
      (spec.collapsedGroups?.length ?? 0) > 0;
    if (wantSubtotals && spec.rows.length > 1 && entry.subtotalBase) {
      const subSpec: PivotSpec = {
        ...spec,
        rows: [spec.rows[0]!],
        totals: { ...spec.totals, columnGrandTotal: false },
      };
      delete subSpec.topN;
      delete subSpec.subtotals;
      delete subSpec.collapsedGroups;
      const subtotal = postProcess(entry.subtotalBase, subSpec);
      result = mergeSubtotals(result, subtotal, spec);
    }
    result.stats.computeMs = performance.now() - started;
    return result;
  }

  /** Drop all cached aggregations (e.g. after replacing the table). */
  clear(): void {
    this.cache.clear();
  }
}

function aggregationKey(spec: PivotSpec): string {
  return JSON.stringify({
    rows: spec.rows,
    columns: spec.columns,
    values: spec.values.map((m) => ({
      field: m.field,
      agg: m.agg,
      alias: m.alias ?? null,
    })),
    filters: spec.filters ?? [],
    groups: spec.groups ?? [],
  });
}

/** The canonical aggregated form every post-processing path starts from. */
function baseSpec(spec: PivotSpec): PivotSpec {
  const base: PivotSpec = {
    version: 1,
    rows: spec.rows,
    columns: spec.columns,
    values: spec.values.map((m) => ({ ...m, showAs: "value" as ShowAs })),
    totals: { rowGrandTotal: true, columnGrandTotal: true },
    valuesPosition: "inner",
  };
  if (spec.filters) base.filters = spec.filters;
  if (spec.groups) base.groups = spec.groups;
  return base;
}

interface Plane {
  /** Inner-layout cells incl. total row/col: [row][group][measure]. */
  cells: Float64Array;
  exactText: Array<string | null> | null;
  rowKeys: Scalar[][];
  columnKeys: Scalar[][];
  measureNames: string[];
  /** Data row count (excluding grand-total row). */
  dataRows: number;
  /** Column group count (excluding grand-total group). */
  groups: number;
  measures: number;
}

/**
 * Transform a cached base result into the requested spec. Mirrors the
 * semantics of pivot() exactly: showAs first, then row sort / Top N,
 * column sort, calculated fields, layout, totals trimming.
 */
function postProcess(base: PivotResult, spec: PivotSpec): PivotResult {
  const M = base.measureNames.length;
  const groups = base.columnKeys.length;
  const dataRows = base.hasColumnGrandTotal
    ? base.rowCount - 1
    : base.rowCount;
  const plane: Plane = {
    cells: new Float64Array(base.cells),
    exactText: base.exactText ? [...base.exactText] : null,
    rowKeys: base.rowKeys.map((k) => [...k]),
    columnKeys: base.columnKeys.map((k) => [...k]),
    measureNames: [...base.measureNames],
    dataRows,
    groups,
    measures: M,
  };

  applyShowAs(plane, spec.values);
  // Exact decimal text is only valid for showAs=value measures.
  if (plane.exactText) {
    spec.values.forEach((measure, m) => {
      if ((measure.showAs ?? "value") === "value") return;
      for (let r = 0; r <= dataRows; r++) {
        for (let g = 0; g <= groups; g++) {
          plane.exactText![index(plane, r, g, m)] = null;
        }
      }
    });
  }

  const rowOrder = orderRows(plane, spec);
  const colOrder = orderColumns(plane, spec);
  return materialize(plane, spec, rowOrder, colOrder, base);
}

function index(plane: Plane, r: number, g: number, m: number): number {
  return r * (plane.groups + 1) * plane.measures + g * plane.measures + m;
}

function applyShowAs(plane: Plane, specs: MeasureSpec[]): void {
  const R = plane.dataRows;
  const C = plane.groups;
  specs.forEach((measure, m) => {
    const showAs = measure.showAs ?? "value";
    if (showAs === "value") return;
    const snapshot = new Float64Array((R + 1) * (C + 1));
    for (let r = 0; r <= R; r++) {
      for (let c = 0; c <= C; c++) {
        snapshot[r * (C + 1) + c] = plane.cells[index(plane, r, c, m)]!;
      }
    }
    const p = (r: number, c: number) => snapshot[r * (C + 1) + c]!;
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
            next =
              r === 0 ? Number.NaN : (v - p(r - 1, c)) / Math.abs(p(r - 1, c));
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
        plane.cells[index(plane, r, c, m)] = next;
      }
    }
  });
}

function nanToZero(v: number): number {
  return Number.isNaN(v) ? 0 : v;
}

function orderRows(plane: Plane, spec: PivotSpec): number[] {
  let order = Array.from({ length: plane.dataRows }, (_, i) => i);
  const totalGroup = plane.groups;
  if (spec.rowSort && spec.rowSort.by !== "key") {
    const aliasIndex = new Map(
      spec.values.map((m, i) => [m.alias ?? `${m.agg} of ${m.field}`, i]),
    );
    const m = aliasIndex.get(spec.rowSort.by) ?? 0;
    const dir = spec.rowSort.direction === "desc" ? -1 : 1;
    order.sort(
      (a, b) =>
        dir *
        ((plane.cells[index(plane, a, totalGroup, m)] ?? 0) -
          (plane.cells[index(plane, b, totalGroup, m)] ?? 0)),
    );
  } else if (spec.rowSort?.direction === "desc") {
    order.reverse();
  }
  if (spec.topN !== undefined && spec.topN > 0) {
    const byTotal = [...order].sort(
      (a, b) =>
        (plane.cells[index(plane, b, totalGroup, 0)] ?? 0) -
        (plane.cells[index(plane, a, totalGroup, 0)] ?? 0),
    );
    const keep = new Set(byTotal.slice(0, spec.topN));
    order = order.filter((r) => keep.has(r));
  }
  return order;
}

function orderColumns(plane: Plane, spec: PivotSpec): number[] {
  const order = Array.from({ length: plane.groups }, (_, i) => i);
  if (spec.columnSort?.direction === "desc" && spec.columnSort.by === "key") {
    order.reverse();
  }
  return order;
}

function materialize(
  plane: Plane,
  spec: PivotSpec,
  rowOrder: number[],
  colOrder: number[],
  base: PivotResult,
): PivotResult {
  const showRowTotal = spec.totals?.rowGrandTotal ?? true;
  const showColTotal = spec.totals?.columnGrandTotal ?? true;
  const calc = spec.calculatedFields ?? [];
  const M = plane.measures;
  const totalMeasures = M + calc.length;
  const outer = (spec.valuesPosition ?? "inner") === "outer";
  const groupSlots = colOrder.length + (showRowTotal ? 1 : 0);
  const outCols = groupSlots * totalMeasures;
  const outRows = rowOrder.length + (showColTotal ? 1 : 0);
  const cells = new Float64Array(outRows * outCols);
  const exactText = plane.exactText
    ? new Array<string | null>(outRows * outCols).fill(null)
    : undefined;

  const srcGroup = (slot: number): number =>
    slot < colOrder.length ? colOrder[slot]! : plane.groups;

  const writeRow = (srcRow: number, dstRow: number): void => {
    for (let slot = 0; slot < groupSlots; slot++) {
      const g = srcGroup(slot);
      const values = new Map<string, number>();
      for (let m = 0; m < M; m++) {
        values.set(
          plane.measureNames[m]!,
          plane.cells[index(plane, srcRow, g, m)]!,
        );
      }
      for (let m = 0; m < totalMeasures; m++) {
        const dst = outer
          ? m * groupSlots + slot
          : slot * totalMeasures + m;
        if (m < M) {
          cells[dstRow * outCols + dst] =
            plane.cells[index(plane, srcRow, g, m)]!;
          if (exactText && plane.exactText) {
            exactText[dstRow * outCols + dst] =
              plane.exactText[index(plane, srcRow, g, m)] ?? null;
          }
        } else {
          cells[dstRow * outCols + dst] = evalExpression(
            calc[m - M]!.expression,
            values,
          );
        }
      }
    }
  };
  rowOrder.forEach((srcRow, dstRow) => writeRow(srcRow, dstRow));
  if (showColTotal) writeRow(plane.dataRows, outRows - 1);

  const measureNames = [...plane.measureNames, ...calc.map((c) => c.name)];
  const columnKeys = outer
    ? measureNames.flatMap((name) =>
        colOrder.map((c) => [name, ...plane.columnKeys[c]!]),
      )
    : colOrder.map((c) => plane.columnKeys[c]!);

  return {
    spec,
    rowKeys: rowOrder.map((r) => plane.rowKeys[r]!),
    columnKeys,
    measureNames,
    cells,
    ...(exactText ? { exactText } : {}),
    rowCount: outRows,
    columnCount: outCols,
    hasRowGrandTotal: showRowTotal,
    hasColumnGrandTotal: showColTotal,
    valuesPosition: outer ? "outer" : "inner",
    rowKinds: Array.from({ length: outRows }, (_, r) =>
      showColTotal && r === outRows - 1 ? "grandTotal" : "data",
    ),
    stats: { ...base.stats, resultBytes: cells.byteLength },
  };
}

function mergeSubtotals(
  base: PivotResult,
  subtotal: PivotResult,
  spec: PivotSpec,
): PivotResult {
  const subByLabel = new Map<string, number>();
  subtotal.rowKeys.forEach((key, i) =>
    subByLabel.set(String(key[0] ?? ""), i),
  );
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
  let i = 0;
  while (i < dataRows) {
    const label = String(base.rowKeys[i]![0] ?? "");
    let j = i;
    while (j < dataRows && String(base.rowKeys[j]![0] ?? "") === label) j++;
    const subRow: OutRow = {
      kind: "subtotal",
      key: [
        base.rowKeys[i]![0]!,
        `${label} Subtotal`,
        ...Array.from(
          { length: Math.max(0, spec.rows.length - 2) },
          () => null,
        ),
      ],
      source: subtotal,
      sourceRow: subByLabel.get(label) ?? -1,
    };
    if (position === "top") out.push(subRow);
    if (!collapsed.has(label)) {
      for (let r = i; r < j; r++) {
        out.push({
          kind: "data",
          key: base.rowKeys[r]!,
          source: base,
          sourceRow: r,
        });
      }
    }
    if (position === "bottom") out.push(subRow);
    i = j;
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
      row.source.cells.subarray(row.sourceRow * cols, (row.sourceRow + 1) * cols),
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
    stats: { ...base.stats, resultBytes: cells.byteLength },
  };
}

/** Same expression language as calculated fields in pivot(). */
function evalExpression(
  expression: string,
  values: Map<string, number>,
): number {
  const names = [...values.keys()].sort((a, b) => b.length - a.length);
  let pos = 0;
  const skip = () => {
    while (expression[pos] === " ") pos++;
  };
  const parseExpr = (): number => {
    let left = parseTerm();
    for (;;) {
      skip();
      if (expression[pos] === "+") {
        pos++;
        left += parseTerm();
      } else if (expression[pos] === "-") {
        pos++;
        left -= parseTerm();
      } else return left;
    }
  };
  const parseTerm = (): number => {
    let left = parseFactor();
    for (;;) {
      skip();
      if (expression[pos] === "*") {
        pos++;
        left *= parseFactor();
      } else if (expression[pos] === "/") {
        pos++;
        const divisor = parseFactor();
        left = divisor === 0 ? Number.NaN : left / divisor;
      } else return left;
    }
  };
  const parseFactor = (): number => {
    skip();
    if (expression[pos] === "-") {
      pos++;
      return -parseFactor();
    }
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
