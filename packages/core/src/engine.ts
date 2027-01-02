import { pivot, type PivotOptions } from "./pivot.js";
import type { KernelOptions } from "./kernel.js";
import { applyShowAs } from "./showAs.js";
import {
  applyCalculatedFields,
  applyCustomAggregators,
  materializeGroups,
  neededSubtotalLevels,
  transposeMeasuresToRows,
} from "./post.js";
import {
  allocateResultCells,
  allocateResultExactText,
  assertResultWithinBudget,
  copyResultCells,
  isResultBudgetError,
} from "./budget.js";
import type { PivotResult, PivotSpec, Scalar, ShowAs } from "./types.js";
import type { ColumnarTable } from "./table.js";

/**
 * PivotEngine — incremental recomputation over a fixed table.
 *
 * Aggregation (the expensive scan over source rows) depends only on
 * rows / columns / values(field+agg+customAgg) / filters / groups /
 * subtotalAgg. Everything else — showAs, sorting, Top N (+Others),
 * summaryFilter, subtotals (every prefix level), collapsed groups,
 * calculated fields, custom summaries, valuesPosition (incl.
 * measure-in-rows), totals visibility — is a post-processing
 * transform over cached aggregated matrices.
 *
 * So the engine caches, per aggregation key, one base result,
 * computed with showAs="value", both grand totals present, inner
 * layout, no sorting/TopN/subtotals/calculated fields/custom
 * summaries. Subtotal bases per row-prefix level are computed
 * lazily, only when a spec actually reads that level (a
 * 6-dimension spec without subtotals costs one aggregation, not
 * six). `stats.fullComputes` counts aggregation-key misses;
 * `stats.cacheHits` counts reuses; `stats.levelBaseComputes`
 * counts lazy subtotal-base aggregations; `stats.fallbacks`
 * counts row-reducing specs served by direct pivot() (below).
 *
 * Sparse/reduction rescue: the cached base strips topN /
 * summaryFilter, so a high-cardinality base can exceed
 * maxResultBytes (CC033) even though pivot() would succeed by
 * reducing rows on sparse state first. The engine must never
 * defeat the kernel's sparse/reduction path: on CC033 with a
 * row-reducing spec it falls back to direct pivot(table, spec)
 * (uncached — the reduced result is not a reusable base).
 *
 * Correctness contract: for any spec, engine.pivot(spec) is
 * semantically identical to pivot(table, spec) — same rowKeys,
 * columnKeys, cells, rowKinds, exactText. This is enforced by
 * differential tests (test/differential.test.ts); the post pipeline
 * deliberately mirrors pivot()'s order: showAs/sort/TopN/layout,
 * then custom summaries, then calculated fields, then multi-level
 * subtotal merge, then measure-in-rows transpose.
 *
 * Cache bounds: LRU by both entry count (`maxEntries`, default 32)
 * and estimated bytes (`maxCacheBytes`, default 128 MiB). A hit
 * refreshes recency. The newest entry is always kept, even if it
 * alone exceeds the byte budget (evicting it would thrash).
 *
 * Honest limits:
 * - Changing rows/columns/values/filters/groups/subtotalAgg is a
 *   full compute (subtotal-level bases still lazy per level).
 * - Row-reducing specs whose unreduced base exceeds the result
 *   budget are not cached; each call re-runs direct pivot().
 * - Post-processing still allocates a fresh result matrix per call
 *   (callers may mutate results safely); it is O(result cells), not
 *   O(source rows).
 */
export interface PivotEngineOptions extends KernelOptions {
  /** Max cached aggregation entries (LRU). Default 32. */
  maxEntries?: number;
  /** Max estimated cache bytes (LRU). Default 128 MiB. */
  maxCacheBytes?: number;
}

export const DEFAULT_MAX_CACHE_BYTES = 128 * 1024 * 1024;

interface CacheEntry {
  base: PivotResult;
  /** First spec seen for this aggregation key (level-base source). */
  spec: PivotSpec;
  /** Lazily computed subtotal bases, by prefix level 1..rows-1. */
  levelBases: Map<number, PivotResult>;
  /** Table with grouping dimensions materialized (for custom aggs). */
  table: ColumnarTable;
  bytes: number;
}

export class PivotEngine {
  readonly stats = {
    fullComputes: 0,
    cacheHits: 0,
    evictions: 0,
    levelBaseComputes: 0,
    fallbacks: 0,
  };
  private cache = new Map<string, CacheEntry>();
  private cacheBytesTotal = 0;

  constructor(
    private readonly table: ColumnarTable,
    private readonly options: PivotEngineOptions = {},
  ) {}

  /** Estimated bytes currently held by the aggregation cache. */
  get cacheBytes(): number {
    return this.cacheBytesTotal;
  }

  pivot(
    spec: PivotSpec,
    options: Pick<PivotOptions, "customAggregators"> = {},
  ): PivotResult {
    const started = performance.now();
    try {
      const result = this.pivotCached(spec, options);
      // Final guarantee, mirroring pivot(): the returned matrix
      // fits maxResultBytes whatever post-processing did.
      assertResultWithinBudget(result, this.kernelOptions());
      result.stats.computeMs = performance.now() - started;
      return result;
    } catch (error) {
      // Never defeat the kernel's sparse/reduction rescue: if the
      // unreduced cached base (or a subtotal level base) exceeds
      // the result budget but the spec can shrink rows, direct
      // pivot() evaluates topN/summaryFilter on sparse state
      // before materializing and may succeed. Uncached by design.
      const canReduceRows =
        (spec.topN !== undefined && spec.topN > 0) ||
        spec.summaryFilter !== undefined;
      if (!isResultBudgetError(error) || !canReduceRows) throw error;
      this.stats.fallbacks++;
      return pivot(this.table, spec, { ...this.kernelOptions(), ...options });
    }
  }

  private kernelOptions(): KernelOptions {
    return {
      ...(this.options.maxStateBytes !== undefined
        ? { maxStateBytes: this.options.maxStateBytes }
        : {}),
      ...(this.options.maxResultBytes !== undefined
        ? { maxResultBytes: this.options.maxResultBytes }
        : {}),
    };
  }

  private pivotCached(
    spec: PivotSpec,
    options: Pick<PivotOptions, "customAggregators">,
  ): PivotResult {
    const key = aggregationKey(spec);
    let entry = this.cache.get(key);
    if (!entry) {
      this.stats.fullComputes++;
      const base = pivot(this.table, baseSpec(spec), this.kernelOptions());
      entry = {
        base,
        spec,
        levelBases: new Map(),
        table: spec.groups?.length ? materializeGroups(this.table, spec) : this.table,
        bytes: resultBytes(base),
      };
      this.cache.set(key, entry);
      this.cacheBytesTotal += entry.bytes;
      this.evict(key);
    } else {
      this.stats.cacheHits++;
      // True LRU: a hit refreshes recency.
      this.cache.delete(key);
      this.cache.set(key, entry);
    }

    const measureInRows = spec.valuesPosition === "rows";
    const coreSpec = measureInRows
      ? { ...spec, valuesPosition: "inner" as const }
      : spec;
    let result = finish(entry.base, coreSpec, entry.table, options, this.kernelOptions());
    const wantSubtotals =
      (spec.subtotals !== undefined && spec.subtotals !== false) ||
      (spec.collapsedGroups?.length ?? 0) > 0;
    if (wantSubtotals && spec.rows.length > 1) {
      result = mergeSubtotals(
        entry,
        coreSpec,
        result,
        options,
        this.kernelOptions(),
        (level) => this.levelBase(key, entry, level),
      );
    }
    if (measureInRows) {
      result = transposeMeasuresToRows(result, spec, this.kernelOptions());
    }
    return result;
  }

  /** Lazy subtotal base for one prefix level (computed on demand). */
  private levelBase(key: string, entry: CacheEntry, level: number): PivotResult {
    let base = entry.levelBases.get(level);
    if (!base) {
      this.stats.levelBaseComputes++;
      base = pivot(
        this.table,
        baseSpec(entry.spec, entry.spec.rows.slice(0, level), true),
        this.kernelOptions(),
      );
      entry.levelBases.set(level, base);
      const bytes = resultBytes(base);
      entry.bytes += bytes;
      this.cacheBytesTotal += bytes;
      this.evict(key);
    }
    return base;
  }

  /** Drop all cached aggregations (e.g. after replacing the table). */
  clear(): void {
    this.cache.clear();
    this.cacheBytesTotal = 0;
  }

  private evict(protectedKey: string): void {
    const maxEntries = this.options.maxEntries ?? 32;
    const maxBytes = this.options.maxCacheBytes ?? DEFAULT_MAX_CACHE_BYTES;
    while (
      this.cache.size > 1 &&
      (this.cache.size > maxEntries || this.cacheBytesTotal > maxBytes)
    ) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined || oldest === protectedKey) break;
      const evicted = this.cache.get(oldest)!;
      this.cache.delete(oldest);
      this.cacheBytesTotal -= evicted.bytes;
      this.stats.evictions++;
    }
  }
}

/** Estimated retained bytes of a cached result (cells + text + keys). */
function resultBytes(result: PivotResult): number {
  let bytes = result.cells.byteLength;
  if (result.exactText) {
    bytes += result.exactText.length * 8;
    for (const text of result.exactText) {
      if (text) bytes += text.length * 2;
    }
  }
  bytes += JSON.stringify(result.rowKeys).length * 2;
  bytes += JSON.stringify(result.columnKeys).length * 2;
  return bytes;
}

function aggregationKey(spec: PivotSpec): string {
  return JSON.stringify({
    rows: spec.rows,
    columns: spec.columns,
    values: spec.values.map((m) => ({
      field: m.field,
      agg: m.agg,
      alias: m.alias ?? null,
      customAgg: m.customAgg ?? null,
    })),
    filters: spec.filters ?? [],
    groups: spec.groups ?? [],
    subtotalAgg: spec.subtotalAgg ?? null,
  });
}

/**
 * The canonical aggregated form every post-processing path starts
 * from. Custom summaries and calculated fields are stripped here
 * and applied in finish(), mirroring pivot()'s pipeline order.
 */
function baseSpec(
  spec: PivotSpec,
  rows: string[] = spec.rows,
  subtotalLevel = false,
): PivotSpec {
  const base: PivotSpec = {
    version: 1,
    rows,
    columns: spec.columns,
    values: spec.values.map((m) => {
      const alias = m.alias ?? `${m.agg} of ${m.field}`;
      const override = subtotalLevel ? spec.subtotalAgg?.[alias] : undefined;
      const { customAgg: _customAgg, ...rest } = m;
      return {
        ...rest,
        ...(override ? { agg: override } : {}),
        showAs: "value" as ShowAs,
      };
    }),
    totals: { rowGrandTotal: true, columnGrandTotal: true },
    valuesPosition: "inner",
  };
  if (spec.filters) base.filters = spec.filters;
  if (spec.groups) base.groups = spec.groups;
  return base;
}

/** postProcess + custom summaries + calculated fields (pivot order). */
function finish(
  base: PivotResult,
  spec: PivotSpec,
  table: ColumnarTable,
  options: Pick<PivotOptions, "customAggregators">,
  kernelOptions: KernelOptions,
): PivotResult {
  let result = postProcess(base, spec, kernelOptions);
  if (spec.values.some((m) => m.customAgg)) {
    result = applyCustomAggregators(table, spec, result, {
      ...kernelOptions,
      ...options,
    });
  }
  if (spec.calculatedFields?.length) {
    result = applyCalculatedFields(result, spec, kernelOptions);
  }
  return result;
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
 * Transform a cached base result into the requested spec. Mirrors
 * the kernel semantics exactly: showAs first, then row sort /
 * summary filter / Top N (+Others), column sort, layout, totals
 * trimming. Calculated fields and custom summaries run after, in
 * finish(), as in pivot().
 */
function postProcess(
  base: PivotResult,
  spec: PivotSpec,
  kernelOptions: KernelOptions,
): PivotResult {
  const M = base.measureNames.length;
  const groups = base.columnKeys.length;
  const dataRows = base.hasColumnGrandTotal ? base.rowCount - 1 : base.rowCount;
  const plane: Plane = {
    cells: copyResultCells(base.cells, base.rowCount, base.columnCount, {
      ...kernelOptions,
      exactText: base.exactText !== undefined,
    }),
    exactText: base.exactText ? [...base.exactText] : null,
    rowKeys: base.rowKeys.map((k) => [...k]),
    columnKeys: base.columnKeys.map((k) => [...k]),
    measureNames: [...base.measureNames],
    dataRows,
    groups,
    measures: M,
  };

  applyShowAs(
    plane.cells,
    dataRows + 1,
    groups + 1,
    M,
    spec.values,
    plane.rowKeys,
    plane.columnKeys,
  );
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

  const { order: rowOrder, others: othersRows } = orderRows(plane, spec);
  const colOrder = orderColumns(plane, spec);
  return materialize(plane, spec, rowOrder, othersRows, colOrder, base, kernelOptions);
}

function index(plane: Plane, r: number, g: number, m: number): number {
  return r * (plane.groups + 1) * plane.measures + g * plane.measures + m;
}

function orderRows(
  plane: Plane,
  spec: PivotSpec,
): { order: number[]; others: number[] } {
  let order = Array.from({ length: plane.dataRows }, (_, i) => i);
  const totalGroup = plane.groups;
  const aliasIndex = new Map(
    spec.values.map((m, i) => [m.alias ?? `${m.agg} of ${m.field}`, i]),
  );
  if (spec.rowSort && spec.rowSort.by !== "key") {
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
  if (spec.summaryFilter) {
    const m = aliasIndex.get(spec.summaryFilter.measure) ?? 0;
    const { op, value } = spec.summaryFilter;
    order = order.filter((r) => {
      const total = plane.cells[index(plane, r, totalGroup, m)] ?? Number.NaN;
      return op === "gt"
        ? total > value
        : op === "gte"
          ? total >= value
          : op === "lt"
            ? total < value
            : total <= value;
    });
  }
  let others: number[] = [];
  if (spec.topN !== undefined && spec.topN > 0) {
    const byTotal = [...order].sort(
      (a, b) =>
        (plane.cells[index(plane, b, totalGroup, 0)] ?? 0) -
        (plane.cells[index(plane, a, totalGroup, 0)] ?? 0),
    );
    const keep = new Set(byTotal.slice(0, spec.topN));
    if (spec.topNOthers) others = order.filter((r) => !keep.has(r));
    order = order.filter((r) => keep.has(r));
  }
  return { order, others };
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
  othersRows: number[],
  colOrder: number[],
  base: PivotResult,
  kernelOptions: KernelOptions,
): PivotResult {
  const showRowTotal = spec.totals?.rowGrandTotal ?? true;
  const showColTotal = spec.totals?.columnGrandTotal ?? true;
  const M = plane.measures;
  const outer = (spec.valuesPosition ?? "inner") === "outer";
  const groupSlots = colOrder.length + (showRowTotal ? 1 : 0);
  const outCols = groupSlots * M;
  const hasOthers = othersRows.length > 0;
  const outRows = rowOrder.length + (hasOthers ? 1 : 0) + (showColTotal ? 1 : 0);
  const cells = allocateResultCells(outRows, outCols, {
    ...kernelOptions,
    exactText: plane.exactText !== null,
  }).fill(Number.NaN);
  const exactText = plane.exactText
    ? allocateResultExactText(outRows, outCols, kernelOptions)
    : undefined;

  const dstColOf = (m: number, slot: number): number =>
    outer ? m * groupSlots + slot : slot * M + m;
  const srcGroup = (slot: number): number =>
    slot < colOrder.length ? colOrder[slot]! : plane.groups;

  const writeRow = (srcRow: number, dstRow: number): void => {
    for (let slot = 0; slot < groupSlots; slot++) {
      const g = srcGroup(slot);
      for (let m = 0; m < M; m++) {
        const dst = dstColOf(m, slot);
        cells[dstRow * outCols + dst] = plane.cells[index(plane, srcRow, g, m)]!;
        if (exactText && plane.exactText) {
          exactText[dstRow * outCols + dst] =
            plane.exactText[index(plane, srcRow, g, m)] ?? null;
        }
      }
    }
  };
  rowOrder.forEach((srcRow, dstRow) => writeRow(srcRow, dstRow));
  if (hasOthers) {
    // Others = sum of dropped rows (additive measures; documented).
    // Mirrors the kernel: sums post-showAs data cells and the raw
    // row-total column; exactText stays null for the Others row.
    const dstRow = rowOrder.length;
    for (const srcRow of othersRows) {
      for (let slot = 0; slot < groupSlots; slot++) {
        const g = srcGroup(slot);
        for (let m = 0; m < M; m++) {
          const v = plane.cells[index(plane, srcRow, g, m)]!;
          if (Number.isNaN(v)) continue;
          const idx = dstRow * outCols + dstColOf(m, slot);
          cells[idx] = (Number.isNaN(cells[idx]!) ? 0 : cells[idx]!) + v;
        }
      }
    }
  }
  if (showColTotal) writeRow(plane.dataRows, outRows - 1);

  const columnKeys = outer
    ? plane.measureNames.flatMap((name) =>
        colOrder.map((c) => [name, ...plane.columnKeys[c]!]),
      )
    : colOrder.map((c) => plane.columnKeys[c]!);

  return {
    spec,
    rowKeys: [
      ...rowOrder.map((r) => plane.rowKeys[r]!),
      ...(hasOthers ? [["Others"]] : []),
    ],
    columnKeys,
    measureNames: [...plane.measureNames],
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

/**
 * Multi-level subtotal merge, mirroring pivot()'s mergeSubtotals:
 * one finished result per prefix level (1..rows-1), sourced from
 * the cached level bases instead of re-aggregating.
 */
function mergeSubtotals(
  entry: CacheEntry,
  spec: PivotSpec,
  base: PivotResult,
  options: Pick<PivotOptions, "customAggregators">,
  kernelOptions: KernelOptions,
  levelBase: (level: number) => PivotResult,
): PivotResult {
  const levels = new Map<
    number,
    { result: PivotResult; byKey: Map<string, number> }
  >();
  for (const level of neededSubtotalLevels(spec, base)) {
    const subSpec: PivotSpec = {
      ...spec,
      rows: spec.rows.slice(0, level),
      totals: { ...spec.totals, columnGrandTotal: false },
    };
    delete subSpec.subtotals;
    delete subSpec.collapsedGroups;
    delete subSpec.topN;
    delete subSpec.topNOthers;
    const subtotal = finish(levelBase(level), subSpec, entry.table, options, kernelOptions);
    const byKey = new Map<string, number>();
    subtotal.rowKeys.forEach((key, i) =>
      byKey.set(key.map((k) => String(k ?? "")).join("\u0001"), i),
    );
    levels.set(level, { result: subtotal, byKey });
  }
  const collapsed = new Set(spec.collapsedGroups ?? []);
  const position = spec.subtotals === "top" ? "top" : "bottom";
  const dataRows = base.hasColumnGrandTotal ? base.rowCount - 1 : base.rowCount;

  interface OutRow {
    kind: "data" | "subtotal" | "grandTotal";
    key: Scalar[];
    source: PivotResult;
    sourceRow: number;
  }
  const out: OutRow[] = [];
  const prefixOf = (row: number, level: number) =>
    base.rowKeys[row]!.slice(0, level)
      .map((k) => String(k ?? ""))
      .join("\u0001");
  const subtotalRow = (row: number, level: number): OutRow => {
    const { result: subtotal, byKey } = levels.get(level)!;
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
      key:
        base.rowKeys[base.rowCount - 1] ??
        Array.from({ length: spec.rows.length }, () => null),
      source: base,
      sourceRow: base.rowCount - 1,
    });
  }

  const cols = base.columnCount;
  const cells = allocateResultCells(out.length, cols, {
    ...kernelOptions,
    exactText: base.exactText !== undefined,
  });
  const exactText = base.exactText
    ? allocateResultExactText(out.length, cols, kernelOptions)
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
