/**
 * Single gate for every dense result-matrix allocation.
 *
 * Why this module exists (external review round 2): the kernel
 * guarded its own result matrix with `maxResultBytes`, but
 * post-processing (subtotal merge, calculated fields, transpose,
 * engine materialization) rebuilt matrices without checking, so a
 * final PivotResult could exceed the configured budget. The fix is
 * structural, not per-call-site vigilance:
 *
 * - Every result-matrix allocation in kernel.ts / pivot.ts /
 *   engine.ts / post.ts MUST go through `allocateResultCells` /
 *   `allocateResultExactText` / `copyResultCells` here, or carry a
 *   `budget-exempt:` comment explaining which other budget bounds
 *   it (e.g. kernel aggregation state, bounded by maxStateBytes).
 * - A grep gate in test/budget-gate.test.ts enforces this in
 *   `npm run verify`; new allocations cannot silently bypass.
 *
 * Accounting: cells are Float64 (8 bytes each); when an exactText
 * plane accompanies the matrix, each slot counts another 8 bytes
 * (pointer-sized), matching the kernel's original estimate.
 */

export const DEFAULT_MAX_RESULT_BYTES = 512 * 1024 * 1024;

export interface ResultBudgetOptions {
  /** Dense result-matrix budget in bytes. Default 512 MiB. */
  maxResultBytes?: number;
  /** Whether an exactText plane accompanies the cells. */
  exactText?: boolean;
}

/** Estimated bytes of a rows x cols result matrix (+exactText). */
export function resultMatrixBytes(
  rows: number,
  cols: number,
  exactText = false,
): number {
  return rows * cols * (8 + (exactText ? 8 : 0));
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

/** True when an error is the CC033 result-budget guard firing. */
export function isResultBudgetError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === "CC033"
  );
}

/**
 * Assert a rows x cols result matrix fits the budget; returns its
 * estimated bytes. Throws CC033 (with repair hint) otherwise.
 * Call BEFORE allocating; prefer the allocate helpers below.
 */
export function assertResultBudget(
  rows: number,
  cols: number,
  options: ResultBudgetOptions = {},
): number {
  const budget = options.maxResultBytes ?? DEFAULT_MAX_RESULT_BYTES;
  const bytes = resultMatrixBytes(rows, cols, options.exactText ?? false);
  if (bytes > budget) throw resultTooLarge(bytes, budget, rows, cols);
  return bytes;
}

/** Assert a finished PivotResult-shaped matrix fits the budget. */
export function assertResultWithinBudget(
  result: { rowCount: number; columnCount: number; exactText?: unknown },
  options: ResultBudgetOptions = {},
): void {
  assertResultBudget(result.rowCount, result.columnCount, {
    ...options,
    exactText: result.exactText !== undefined,
  });
}

/** Budget-checked result cells allocation (the only legal path). */
export function allocateResultCells(
  rows: number,
  cols: number,
  options: ResultBudgetOptions = {},
): Float64Array {
  assertResultBudget(rows, cols, options);
  return new Float64Array(rows * cols);
}

/** Budget-checked exactText plane allocation (counts cells too). */
export function allocateResultExactText(
  rows: number,
  cols: number,
  options: ResultBudgetOptions = {},
): Array<string | null> {
  assertResultBudget(rows, cols, { ...options, exactText: true });
  return new Array<string | null>(rows * cols).fill(null);
}

/** Budget-checked copy of an existing result matrix. */
export function copyResultCells(
  cells: Float64Array,
  rows: number,
  cols: number,
  options: ResultBudgetOptions = {},
): Float64Array {
  assertResultBudget(rows, cols, options);
  return new Float64Array(cells);
}
