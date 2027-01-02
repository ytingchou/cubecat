# Memory budget: sparse aggregation + result guard

CubeCat's source data is columnar, so raw-data memory scales with
rows x columns. The aggregation _state_, however, is proportional
to `measures x rowGroups x colGroups`. A small but
high-cardinality dataset can therefore explode memory even though
the input is tiny: 10,000 rows with 10,000 distinct row groups and
10,000 distinct column groups (0.01% matrix density) would need
~1.1 GiB of dense state (sum + count planes) and a ~763 MiB dense
result matrix. This was confirmed by external code review; the
kernel now budgets memory explicitly instead of assuming the
result is small.

## Planner: dense vs sparse state

Before allocating anything, the kernel estimates dense state bytes:

```
stateSize        = measures x (rowGroups + 1) x (colGroups + 1)
bytesPerState    = 12 (Float64 sum + Int32 count)
                 + 8 per auxiliary plane the aggregators need
                   (min / max / sumSq / first / last / exact decimal)
estimatedState   = stateSize x bytesPerState
```

- `estimatedState <= maxStateBytes` (default **256 MiB**): dense
  typed-array state, including the inlined sum/count/avg fast path.
  This is the normal low-cardinality path; its performance is
  unchanged.
- Over budget: **sparse aggregation** — a `Map` keyed by composite
  group index holding only non-empty `(measure, row, col)` cells,
  totals planes included. Memory scales with non-empty cells, not
  with `rowGroups x colGroups`. All aggregators, all 13 show-as
  transforms (including running totals filling empty cells,
  rank, percent-of-parent, index), decimal `exactText`, outer
  layout, Top N + Others, summary filter and sorting produce
  results identical to the dense path — enforced by forced-sparse
  equality tests (`packages/core/test/sparse.test.ts`).

`result.stats.execution` reports `"dense" | "sparse"` and
`result.stats.estimatedStateBytes` the planner estimate.

Configure via pivot options (additive, spec stays declarative):

```ts
pivot(table, spec, {
  maxStateBytes: 256 * 1024 * 1024, // default
  maxResultBytes: 512 * 1024 * 1024, // default
});
```

`PivotEngine` accepts the same budgets in its constructor options;
the worker client accepts them as `engineOptions` on load.

## Result guard: CC033

Sparse state does not shrink the _output_: `PivotResult.cells` is
still a dense matrix. If the estimated result (cells + exactText
slots) exceeds `maxResultBytes` (default **512 MiB**), pivot
throws instead of crashing the tab:

```
[CC033] Pivot result matrix would be ~763.2 MiB (10,002 rows x
10,001 columns), over the 512.0 MiB result budget. Hint: add a
filter, Top N (topN), a summaryFilter, group the high-cardinality
dimension into ranges, or raise options.maxResultBytes if the
host can afford it.
```

The error carries `code: "CC033"` for programmatic handling.

Row-reducing specs are evaluated before materializing: with
`topN` or `summaryFilter`, ordering/filtering runs on the
(possibly sparse) state first and the guard checks the _actual_
output size. So the 10k x 10k case with `topN: 10, topNOthers:
true` succeeds sparsely (~210-270 ms locally, mostly group
encoding) and returns exact totals, while the unreduced spec
throws CC033 in ~120 ms without allocating the matrix.

The budget covers the **final** returned matrix, not just the
kernel's: subtotal merge, calculated fields, custom summaries,
measure-in-rows transpose, engine materialization and result
copies all allocate through the single gate in
`packages/core/src/budget.ts` (`allocateResultCells` /
`allocateResultExactText` / `copyResultCells`), and both
`pivot()` and `PivotEngine.pivot()` re-assert the finished
result before returning. A grep gate
(`packages/core/test/budget-gate.test.ts`, part of
`npm run verify`) fails if kernel/pivot/engine/post/showAs/rollup
gain a raw `new Float64Array` / `new Array<...>` allocation
without a `budget-exempt:` justification naming the bounding
budget (aggregation state under `maxStateBytes`, show-as snapshot
bounded by its input plane, rollup copy bounded by payload
length). Hosts can pre-check with the exported
`assertResultBudget(rows, cols, options)` /
`resultMatrixBytes(...)` and detect the guard via
`isResultBudgetError(error)` (error `code: "CC033"`).

## Engine cache bounds

`PivotEngine` caches one base aggregation per aggregation key;
subtotal bases per row-prefix level are computed **lazily**, only
when a spec reads that level (`stats.levelBaseComputes` counts
them). A 6-dimension spec without subtotals costs one
aggregation, not six; a fully-collapsed spec reads only level 1.
The cache is LRU by both:

- `maxEntries` (default 32), and
- `maxCacheBytes` (default **128 MiB**, estimated from cells +
  exactText + keys).

A cache hit refreshes recency (true LRU). The newest entry is
always kept even if it alone exceeds the byte budget, to avoid
thrash. `engine.cacheBytes` and `engine.stats.evictions` expose
the accounting. The worker holds a long-lived `PivotEngine` over
the loaded table, so show-as/sort/TopN/subtotal changes reuse
cached aggregations; transferred result buffers are independent
copies and cannot detach cached state.

Engine results are contractually identical to `pivot()` —
enforced by differential tests over representative and seeded
random specs (`packages/core/test/differential.test.ts`),
including multi-level subtotals, collapsed groups, custom
summaries, calculated fields, measure-in-rows and decimal
exactText.

That contract also holds **under memory limits**. The cached
base strips `topN`/`summaryFilter`, so its unreduced matrix can
exceed `maxResultBytes` even when `pivot()` succeeds via sparse
row reduction; the engine must not defeat that rescue. On CC033
with a row-reducing spec, `PivotEngine` (and therefore the
worker) falls back to direct `pivot(table, spec)` — uncached,
since the reduced result is not a reusable base — counted in
`stats.fallbacks`. The differential suite runs a small-budget
matrix (budgets x topN/summaryFilter/subtotal/collapsed/
valuesPosition/calculated-fields x pivot/engine/worker) asserting
identical outcomes: equal results within budget, or CC033 on
every path.

## Limits / not yet done

- No lazy/viewport result materialization yet: a legitimately
  huge result matrix still needs `maxResultBytes` raised (and the
  RAM to hold it) or a row-reducing spec. Viewport queries over
  sparse state are the planned next step. Query cancellation is
  likewise not implemented: a pivot runs to completion (or
  CC033) once started; hosts needing cancellation should
  terminate/recreate the worker.
- Sparse `topNOthers` with non-`value` show-as sums transformed
  cells over dropped rows x columns (compute, not memory, cost);
  the common `value` case walks sparse entries only.
- `countDistinct` / `median` auxiliary state is per non-empty
  cell in both paths and is not counted in the state estimate.
