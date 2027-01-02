/**
 * CubeCat core types.
 *
 * The PivotSpec is the product. It is a plain, JSON-serializable, versioned
 * declaration of *what* to compute — never *how* to render it. Humans write
 * it, AI agents generate it, code generators (e.g. Delphi → web) emit it,
 * and every renderer (React today, anything tomorrow) consumes the same spec.
 */

export type Scalar = string | number | boolean | null;
export type FieldType = "string" | "number" | "boolean" | "date" | "decimal";

export type Aggregator =
  | "sum"
  | "count"
  | "countDistinct"
  | "avg"
  | "min"
  | "max"
  | "median"
  | "stddev"
  | "variance"
  | "first"
  | "last";

/**
 * "Show values as" transforms. Excel offers a fixed menu; CubeCat treats
 * these as composable post-aggregation operators so new ones can be added
 * without touching the aggregation kernel.
 */
export type ShowAs =
  | "value"
  | "percentOfGrandTotal"
  | "percentOfRowTotal"
  | "percentOfColumnTotal"
  | "runningTotalDown"
  | "runningTotalAcross"
  | "differenceFromPreviousRow"
  | "percentDifferenceFromPreviousRow"
  | "rankInColumn"
  | "rankInRow"
  | "percentOfParentRowTotal"
  | "percentOfParentColumnTotal"
  | "index";

export interface MeasureSpec {
  /** Source field to aggregate. Use "*" with agg:"count" for row counts. */
  field: string;
  agg: Aggregator;
  /** Display name. Defaults to `${agg} of ${field}` (Excel wording). */
  alias?: string;
  showAs?: ShowAs;
  /**
   * Custom summary (DevExpress custom summaries): name of a function
   * registered via pivot options.customAggregators. The spec stays
   * declarative — code is supplied by the host, never serialized.
   */
  customAgg?: string;
  /** Intl.NumberFormat options, kept JSON-serializable on purpose. */
  format?: Intl.NumberFormatOptions & { locale?: string };
}

export type FilterOp =
  | "eq"
  | "neq"
  | "in"
  | "notIn"
  | "gt"
  | "gte"
  | "lt"
  | "lte"
  | "between"
  | "isNull"
  | "isNotNull"
  | "contains"
  | "startsWith";

export interface FilterSpec {
  field: string;
  op: FilterOp;
  value?: Scalar | Scalar[];
}

export type SortDirection = "asc" | "desc";

export interface SortSpec {
  /** "key" sorts by the dimension member itself; otherwise a measure alias. */
  by: "key" | string;
  direction: SortDirection;
}

export interface PivotSpec {
  /** Spec schema version. Bump only on breaking changes. */
  version: 1;
  rows: string[];
  columns: string[];
  values: MeasureSpec[];
  filters?: FilterSpec[];
  /** Sort applied to row groups. Defaults to key ascending. */
  rowSort?: SortSpec;
  columnSort?: SortSpec;
  totals?: {
    /** Grand-total column on the right (Excel: "Grand Totals for Rows"). */
    rowGrandTotal?: boolean;
    /** Grand-total row at the bottom. */
    columnGrandTotal?: boolean;
  };
  /** Keep only the top N row groups by the first measure (Excel Top 10). */
  topN?: number;
  /** Merge rows dropped by topN into an "Others" row (DevExpress). */
  topNOthers?: boolean;
  /** Filter by summaries: keep row groups whose measure total passes. */
  summaryFilter?: { measure: string; op: "gt" | "gte" | "lt" | "lte"; value: number };
  /** Custom totals: subtotal aggregation override per measure alias. */
  subtotalAgg?: Record<string, Aggregator>;
  /**
   * Where measures sit in the column header hierarchy.
   * "inner" (default, Excel): Month → Measure.
   * "outer" (DevExpress-style double header): Measure → Month, e.g.
   * first header row Price | Cost, second row 202501…202612 under each.
   */
  valuesPosition?: "inner" | "outer" | "rows";
  /**
   * Subtotal row per first row-dimension group (Excel outline).
   * "bottom" (default when true) places it after the group's rows.
   */
  subtotals?: boolean | "top" | "bottom";
  /**
   * Collapsed first-dimension groups, by member label. Their detail
   * rows are hidden; the subtotal row remains as representative.
   * Implies subtotals.
   */
  collapsedGroups?: string[];
  /**
   * Derived measures computed per cell from other measures:
   * { name: "Margin %", expression: "Profit / Sales" } where names
   * are measure aliases (quote with [brackets] if they contain spaces
   * is not needed — aliases are matched longest-first).
   */
  calculatedFields?: Array<{ name: string; expression: string }>;
  /**
   * Virtual grouping dimensions usable in rows/columns by their `as`
   * name: dates by month/year, numbers into fixed-size bins.
   */
  groups?: Array<{
    field: string;
    as: string;
    kind:
      | "date-day"
      | "date-week"
      | "date-month"
      | "date-quarter"
      | "date-year"
      | "number-bin";
    binSize?: number;
  }>;
}

export interface Diagnostic {
  code: string;
  severity: "error" | "warning";
  message: string;
  /** JSON-pointer-ish path into the spec, e.g. "values[0].agg". */
  path: string;
  /** Machine-actionable fix hint — written for AI agents as much as humans. */
  hint?: string;
}

export interface PivotResult {
  spec: PivotSpec;
  /** One entry per output row: the tuple of row-dimension members. */
  rowKeys: Scalar[][];
  /** One entry per column group: the tuple of column-dimension members. */
  columnKeys: Scalar[][];
  /** Measure aliases, innermost column level. */
  measureNames: string[];
  /**
   * Dense result matrix, row-major, length = rowCount * columnCount where
   * columnCount = columnKeys.length * measureNames.length (+ totals).
   * A Float64Array — never an array of cell objects. NaN means "no data"
   * (Excel shows blank), which is distinct from a genuine 0.
   */
  cells: Float64Array;
  /**
   * Exact decimal text per cell for NUMBER(p,s) sum measures
   * (null where not applicable). Float64 cells are display
   * approximations; this is the auditable value.
   */
  exactText?: Array<string | null>;
  rowCount: number;
  columnCount: number;
  hasRowGrandTotal: boolean;
  hasColumnGrandTotal: boolean;
  valuesPosition: "inner" | "outer" | "rows";
  /** Per-row kind for outline rendering. */
  rowKinds: Array<"data" | "subtotal" | "grandTotal">;
  stats: {
    inputRows: number;
    filteredRows: number;
    /** Wall-clock aggregation time in ms (performance.now based). */
    computeMs: number;
    /** Bytes held by the result matrix. */
    resultBytes: number;
    /**
     * Aggregation execution path: "dense" typed-array state, or
     * "sparse" Map state chosen when the estimated dense state
     * exceeded the memory budget (see KernelOptions).
     */
    execution?: "dense" | "sparse";
    /** Estimated dense aggregation-state bytes (planner input). */
    estimatedStateBytes?: number;
  };
}

/** Read one cell. Returns NaN for empty intersections. */
export function cellAt(result: PivotResult, row: number, column: number): number {
  return result.cells[row * result.columnCount + column] ?? Number.NaN;
}
