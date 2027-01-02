# Changelog

## Unreleased

- Worker Arrow loader: `loadArrow(buffer)` / `loadArrowUrl(url)`
  on the core worker client, decoded inside the worker by the new
  `@cubecat/arrow/worker` entry (handler injection — core stays
  zero-dependency; the core worker entry rejects Arrow loads with
  an error naming the arrow entry). `fromArrowIPC` gains
  `onProgress` (cumulative rows/bytes per batch). Chrome-measured
  at 170k×100 vs NDJSON worker and main-thread Arrow in
  docs/BENCHMARKS.md.
- Full Chrome measurement matrix (`/chrome-full` bench page +
  `bench-compare/chrome/run-full.mjs`, Flask example gains dev
  CORS): 170k rows × 100 cols E2E in headless Chromium — 329.5 MB
  NDJSON streamed/pivoted in-browser (85.9 MB retained heap,
  469 MB sampled peak, 60 fps scroll, ~200 ms interactions),
  Arrow+LZ4 at 65.0 MB on the wire with lower peak heap, and the
  10k×10k sparse case in-browser (TopN ~183 ms, unreduced CC033
  ~109 ms, no crash). Numbers and caveats in docs/BENCHMARKS.md.

- Memory-budget round 2 (external review): the result budget now
  guarantees the **final** PivotResult — subtotal merge,
  calculated fields, transpose, engine materialization and copies
  all allocate through the single `budget.ts` gate, enforced by a
  grep gate test in verify. PivotEngine/worker no longer defeat
  sparse row reduction: on CC033 with topN/summaryFilter they fall
  back to direct pivot() (`stats.fallbacks`), so pivot/engine/
  worker outcomes match under memory limits (small-budget
  differential matrix added). Subtotal level bases are lazy
  (`stats.levelBaseComputes`): 6 dimensions without subtotals =
  1 aggregation, not 6. `assertResultBudget` / `resultMatrixBytes`
  / `isResultBudgetError` exported. Viewport materialization and
  query cancellation remain unimplemented (documented).

- Memory-budget guard + sparse aggregation (external-review P0):
  dense aggregation state is estimated before allocation
  (`measures x rowGroups x colGroups`); over `maxStateBytes`
  (default 256 MiB) the kernel aggregates sparsely over non-empty
  cells only, with dense-identical results for all aggregators,
  show-as transforms and decimal exactText. Dense result matrices
  over `maxResultBytes` (default 512 MiB) throw CC033 with a
  repair hint instead of OOM; `topN`/`summaryFilter` are evaluated
  on sparse state before materializing, so they can rescue
  oversized results. `stats.execution` reports dense/sparse.
  See docs/memory-budget.md.
- PivotEngine correctness (external-review P0): multi-level
  subtotals now merge every prefix level (previously only the
  first), and summaryFilter, topNOthers, custom summaries,
  calculated fields, measure-in-rows, subtotalAgg and collapsed
  groups all match `pivot()` exactly — enforced by new
  differential tests (representative matrix + 120 seeded random
  specs + decimal exactText). Also fixed kernel totals not being
  accumulated when grand totals were hidden but index show-as /
  measure sort / summary filter / Top N needed them.
- Worker holds a long-lived PivotEngine: post-processing-only
  spec changes reuse cached aggregations in the worker;
  transferred result buffers are independent copies and cannot
  detach cache state. Load requests accept `engineOptions`.
- PivotEngine cache is byte-bounded LRU: `maxCacheBytes`
  (default 128 MiB) alongside `maxEntries`; hits refresh recency
  (previously FIFO-like); `cacheBytes` / `stats.evictions` added.

## 1.0.0 — 2027-01-02 (API freeze, Arrow/projection, real-stack path)

First stable release. PivotSpec v1 and the public package APIs are
frozen under semver: breaking changes only in majors, and a breaking
PivotSpec change bumps the spec `version` with a v1 reader kept for
one major (docs/API-FREEZE.md, docs/API.md contracts).

- VCL parity completed after 0.9.0: field groups in PivotDesigner
  (drag bundles together), header sorting (click column header to
  sort rows by measure, row-field header to sort by key) and header
  filter dropdowns (member checklist) in PivotGrid, in-cell editor
  types with validation (number min/max/custom, select), DOM
  conditional formats dataBar/colorScale/iconSet at parity with
  Canvas. Remaining vs DevExpress VCL: OLAP mode (deliberate
  non-goal, ADR-0003) and print preview/report designer.
- API freeze resolutions: `PivotOptions` exported, `onCellEdit`
  value widened to `number | string`, PivotEngine LRU cache bound
  (`maxEntries`, default 32), `parseJsonStream`/`parseNdjsonStream`
  aliases, frozen contracts documented (rowKeys grand-total row,
  exactText scope, worker-resident loads, measure-in-rows keys).

- Projection pushdown: ColumnarTable known-schema vs loaded columns
  (`knownFieldNames`, `withKnownFields`, `selectColumns`,
  `appendColumn`, `mergeColumns`, `missingFields`), diagnostic
  CC032 for known-but-unloaded fields (CC010 stays unknown), known
  schema in worker serialization. BFF `?columns=A,B,C` on NDJSON +
  Arrow downloads (whitelist-validated, lazy subset cache, X-Columns
  header). Measured 100k x 100 cols, subset 10 cols: 20.8 MB vs
  206 MB bytes, parse 0.63 s vs 7.7 s, columnar 5.4 MB vs 60.8 MB
  (docs/arrow-k8s.md). Demo: projection subset/late-fetch toggle,
  rollup hit display, Arrow+LZ4 measured table.

- Arrow wins completed: BFF LZ4_FRAME IPC compression
  (`?compress=lz4|none`, default lz4, lazy variant cache),
  65,536-row batches (`cubecat.arrow.batch-size`); frontend
  registers a checksum-verified LZ4 frame decoder (apache-arrow JS
  ships none) and converts multi-batch dictionary/numeric/
  Decimal128/Int64/Date/Bool columns on typed arrays instead of
  falling back to per-row builder. Measured: Arrow+LZ4 442,992 B
  (under NDJSON+gzip 528,867 B), parse ~17-21 ms vs NDJSON
  ~230-300 ms on the 6,373x26 BFF shape (docs/arrow-k8s.md).
- Rollup cache (`RollupCache`): aggregated results persisted by
  (dataVersion, spec) in OPFS with memory LRU fallback, TTL option,
  payload spec/version verification; new data version invalidates.
- Canvas dirty-region repaint: value-only result changes repaint
  changed-cell rects only; structural changes repaint fully.

- Refactor: pivot.ts split into kernel/groups/post/showAs/expr;
  engine shares show-as + expression code with kernel (also fixes
  engine percentOfParent/index); header model single-sourced in
  core; DOM/Canvas share conditional-range computation; corner
  controls extracted. Largest src file 1108 -> 557 lines.
- Perf: ingest 1.75x, pivot 1.15x, CSV 1.12x, columnar 0.65x
  (medians, docs/BENCHMARKS.md).
- Tests: regression golden suite (20 specs, UPDATE_GOLDEN=1) +
  jsdom integration e2e (19 tests); npm run test:regression /
  test:e2e.
- Language evaluation with measured Rust/WASM prototype:
  docs/language-evaluation.md — staying TypeScript.

## 0.9.0 — 2027-01-01 (remaining VCL gaps)

- Custom summaries: MeasureSpec.customAgg + host-registered
  functions via pivot options (spec stays declarative).
- Custom totals: subtotalAgg override per measure alias.
- Multi-level subtotals (every prefix level, top or bottom).
- Measure-in-rows (valuesPosition: "rows").
- KPI icon-set conditional format in CanvasPivotGrid.
- Styled XLSX: header/total styles, number formats, merged
  headers, freeze panes, outline levels (openpyxl-verified).
- Remaining vs VCL: OLAP mode (deliberate non-goal, ADR-0003),
  field groups, in-cell editor types, print preview.

## 0.8.0 — 2027-01-01 (VCL PivotGrid parity batch)

- Show-as: percentOfParentRowTotal, percentOfParentColumnTotal,
  index (Excel formula).
- Top N "Others" bucket (topNOthers), filter by summaries
  (summaryFilter), grouping date-day/date-week/date-quarter.
- PrefilterDialog (DevExpress-style advanced filter),
  exportHtml/exportXml/exportText with exact-decimal text.
- docs/parity-vcl.md: full DevExpress VCL parity audit; remaining
  gaps: custom totals/summaries, multi-level subtotals,
  measure-in-rows, KPI/icon format rules, OLAP, styled XLSX.

## 0.7.0 — 2027-01-01 (parse acceleration, Excel interactions, quality)

- Worker `loadJson` / `loadUrl`: fetch + NDJSON/JSON parse inside
  the worker with progress — the measured 6.9 s parse of a 234 MB
  extract no longer blocks the UI thread.
- Declared `{ type: "number" }` fields skip dictionary maintenance
  from row one (~19% faster wide-extract ingest, less memory).
- PivotSlicers (Excel-style toggle chips), PastePivot (paste from
  Excel / drop CSV), column-header drag resize in CanvasPivotGrid.
- Fuzz/property tests: 240 seeded oracle cases vs a naive pivot +
  200 invariant cases (44 tests total).
- docs/API.md full public API reference; docs/RELEASE.md release
  process with manual-authorization steps marked.

## 0.6.0 — 2027-01-01 (public demo, benchmarks, migration)

- Public demo site on GitHub Pages:
  https://ytingchou.github.io/cubecat/ (big-data, demos,
  async-job, chrome-bench).
- Honest comparison benchmarks (docs/BENCHMARKS.md): 1M-row pivot
  125 ms vs 288 ms naive row-object, 24.1 MB vs 114.5 MB retained;
  AG Grid Community has no pivot module (Enterprise-only).
- Chrome-scale validation (/chrome-bench): 234.3 MB NDJSON
  (170k rows × 100 cols) streamed in cloud Chrome — parse+encode
  6.9 s, columnar 79.2 MB, pivot 125 ms. JS heap peaked at 432 MB
  including in-page test-data generation; a network stream does
  not pay the generation cost.
- Delphi/DevExpress migration guide + worked example
  (docs/migration-delphi-devexpress.md), Pythia E2E strategy.
- Arrow zero-copy buffer adoption; PivotChart (bar/line, a11y
  summary); print CSS; ROADMAP parity matrix refreshed.

## 0.5.0 — 2027-01-01 (real-stack validation + M4)

- Spring Boot example backend (`examples/spring-boot`): async query
  jobs, NDJSON streaming, parameter-hash result cache, gzip,
  BigDecimal-as-string; H2 simulates Oracle, verified end to end.
- Frontend async-job demo (`/async-job`): submit → poll → stream →
  OPFS cache keyed by parameter hash.
- `PivotEngine`: incremental recomputation — showAs/sort/TopN/
  subtotal/collapse/calculated changes reuse the aggregation.
- `WorkerCanvasPivotGrid`: OffscreenCanvas painting in a Worker.
- `PivotFilterBar` filter UI; `drillThrough` detail rows;
  zero-dependency `.xlsx` export; NDJSON ingest.
- npm publish metadata ready (dry-run verified for all packages).

## 0.4.0 — 2027-01-01 (M3 pivot features)

- Subtotal rows per first-dimension group (top/bottom) with
  `rowKinds`, and collapsed outline groups that hide detail rows.
- Calculated fields: derived measures from alias expressions
  (`Profit / Sales`), in both header layouts.
- Grouping dimensions: date-month, date-year, number bins.
- Conditional formatting in Canvas grid: data bars and color scales;
  subtotal/grand-total row styling in both renderers.
- CSV/TSV export with multi-level headers and exact decimals.

- Streaming JSON ingest (`tableFromJsonStream`/`tableFromJsonResponse`):
  bulk API extracts (100 MB+ JSON, gzip, no pagination) parse row-by-row
  into columnar storage without `response.json()` heap spikes; decimal
  fields keep exact text. ADR-0003 documents the backend reality
  (4-minute Oracle SQL, async job + result cache negotiation).
- Builder drops numeric dictionaries mid-stream when cardinality
  explodes (measure-only columns), cutting ingest cost on wide extracts.

- Demo gallery (`examples/nextjs/app/demos`): complex Excel sheet with a
  live formula engine (SUM/IF/VLOOKUP/INDEX+MATCH/SUMIFS/COUNTIFS,
  formula bar, conditional formatting, data-validation dropdowns), DCF
  financial model, inventory management with reorder logic and data
  bars, and an advanced pivot demo (50k rows, designer, show-as, Top N).
- PivotGrid/CanvasPivotGrid accept a custom `numberFormat`.

## 0.3.0 — 2027-01-01

- Oracle NUMBER(p,s) exact decimals: decimal128 scaled storage with
  adaptive Int64 width, BigInt exact sums, `exactText` result cells.
  NUMBER(20) IDs beyond 2^53 and NUMBER(20,6) pricing/cost never pass
  through Float64. Declared via `fieldTypes` in TableBuilder/CSV ingest.
- Double headers: `valuesPosition: "outer"` (Measure → Month, e.g.
  Price | Cost over 202501…202612) with merged multi-level header spans
  and split row-dimension headers in both DOM and Canvas renderers.
- Adaptive numeric storage: Int32 integer columns, measure-only
  high-cardinality columns drop dictionary codes.
- Big-data demo (`examples/nextjs/app/big-data`): simulated Oracle
  extract, 100 columns × 100k rows (10M cells), ~54 MB columnar vs
  ~214 MB row-object estimate, ~100 ms pivot, exact Price/Cost totals.

## 0.2.0 — 2027-01-01

- Streaming ingest: resumable chunk CSV parser (`parseCsvStream`) feeding
  an incremental columnar `TableBuilder`; numeric type inference; progress
  callbacks. 1M-row CSV parse+encode ≈ 2.1 s in bench (incl. generation).
- Worker `loadCsv(file, onProgress)`: parse 300 MB files off-main-thread.
- OPFS helpers: `saveToOpfs` / `openFromOpfs` / `listOpfsFiles` /
  `deleteFromOpfs` with capability checks.
- `@cubecat/arrow`: Arrow table + IPC stream adapter.
- `CanvasPivotGrid`: sticky-canvas viewport renderer, O(1) DOM nodes,
  Excel keyboard/selection/TSV copy/type-to-edit parity with DOM grid.

## 0.1.0 — 2027-01-01

- `@cubecat/core`: columnar table (adaptive dictionary codes), one-pass
  pivot kernel (sum/count/countDistinct/avg/min/max/median/stddev/
  variance/first/last), show-as transforms, filters, Top N, measure
  sorting, spec validation with agent-actionable diagnostics, worker
  protocol with zero-copy buffer transfer.
- `@cubecat/react`: virtualized PivotGrid (Excel keyboard, selection,
  TSV copy, type-to-edit) and drag-and-drop PivotDesigner.
- `@cubecat/next`: Next.js App Router adapter.
