import type { ColumnarTable } from "./table.js";
import type { PivotResult, PivotSpec, Scalar } from "./types.js";
import { pivotCore, type KernelOptions } from "./kernel.js";
import {
  applyCalculatedFields,
  applyCustomAggregators,
  materializeGroups,
  transposeMeasuresToRows,
} from "./post.js";

export function explainPivot(
  table: ColumnarTable,
  spec: PivotSpec,
): { steps: string[]; estimatedRowGroups: number; estimatedColumnGroups: number } {
  const cardinality = (fields: string[]) =>
    fields.reduce((acc, f) => acc * Math.max(1, table.column(f).dictionary.length), 1);
  const estimatedRowGroups = Math.min(table.rowCount, cardinality(spec.rows));
  const estimatedColumnGroups = Math.min(table.rowCount, cardinality(spec.columns));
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
export interface PivotOptions extends KernelOptions {
  /** Host-registered custom summary functions, by MeasureSpec.customAgg name. */
  customAggregators?: Record<string, (values: number[]) => number>;
}

export function pivot(
  table: ColumnarTable,
  spec: PivotSpec,
  options: PivotOptions = {},
): PivotResult {
  const started = performance.now();
  const effectiveTable = spec.groups?.length ? materializeGroups(table, spec) : table;

  const measureInRows = spec.valuesPosition === "rows";
  const coreSpec = measureInRows ? { ...spec, valuesPosition: "inner" as const } : spec;
  let result = pivotCore(effectiveTable, coreSpec, options);
  if (spec.values.some((m) => m.customAgg)) {
    result = applyCustomAggregators(effectiveTable, coreSpec, result, options);
  }
  if (spec.calculatedFields?.length) {
    result = applyCalculatedFields(result, spec);
  }

  const wantSubtotals =
    (spec.subtotals !== undefined && spec.subtotals !== false) ||
    (spec.collapsedGroups?.length ?? 0) > 0;
  if (wantSubtotals && spec.rows.length > 1) {
    result = mergeSubtotals(effectiveTable, coreSpec, result, options);
  }
  if (measureInRows) result = transposeMeasuresToRows(result, spec);
  result.stats.computeMs = performance.now() - started;
  return result;
}

function mergeSubtotals(
  table: ColumnarTable,
  spec: PivotSpec,
  base: PivotResult,
  options: PivotOptions = {},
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
    const subtotal = pivot(table, subSpec, options);
    const byKey = new Map<string, number>();
    subtotal.rowKeys.forEach((key, i) =>
      byKey.set(key.map((k) => String(k ?? "")).join("\u0001"), i),
    );
    levels.push({ result: subtotal, byKey });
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
      key:
        base.rowKeys[base.rowCount - 1] ??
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
  };
}

/** Custom summaries: host functions over raw values per cell (inner layout). */
