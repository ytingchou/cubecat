# CubeCat API Reference

Verified against each package's `index.ts` exports. Types are
TypeScript; everything in `@cubecat/core` is SSR-safe and dependency-free.

## @cubecat/core

### Data

- `ColumnarTable.fromRows(rows, options?)` — build from row objects
  (small data / tests). `fromColumns(record)` — from column arrays.
  `fromEncodedColumns(rowCount, columns)` — internal/advanced.
  Instance: `rowCount`, `fieldNames`, `column(name)`, `hasField(name)`,
  `describe()`, `memoryBytes()`.
- `new TableBuilder(fields, options?)` — streaming ingest:
  `appendRow(values)`, `appendRows(rows)`, `build()`. Options include
  `fieldTypes` for Oracle decimals:
  `{ PRICE: { type: "decimal", precision: 20, scale: 6 } }`.
- `parseCsvStream(stream, options?)` / `parseCsvText(text, options?)`
  — streaming CSV with quoted fields, type inference, progress.
- `tableFromJsonStream(stream, options?)` /
  `tableFromJsonResponse(response, options?)` — JSON array **or NDJSON**
  streamed into columnar; `exactDecimalNumbers` option; never use
  `response.json()` on bulk extracts.
- `serializeTable(table)` / `deserializeTable(data)` — transferable
  buffers for Workers / OPFS.
- OPFS: `isOpfsAvailable()`, `saveToOpfs(name, blob)`,
  `openFromOpfs(name)`, `listOpfsFiles()`, `deleteFromOpfs(name)`.
- `new RollupCache({ dataVersion, namespace?, ttlMs?, maxMemoryEntries? })`
  — persist aggregated `PivotResult`s keyed by (dataVersion, spec):
  OPFS when available, memory LRU fallback. `get(spec)`,
  `set(spec, result)`, `getOrCompute(spec, compute)`, `clear()`,
  `.stats` (`hits`/`misses`/`stores`/`persistent`). A new
  `dataVersion` invalidates by missing; payloads embed and verify
  the canonical spec, so collisions can only miss, never mislead.
- Decimal: `parseDecimal(text, type)`, `formatDecimal(scaled, scale)`,
  `decimalToNumber(scaled, scale)`.

### Pivot

- `pivot(table, spec): PivotResult` — the kernel. `spec` is a
  JSON-serializable `PivotSpec` (version 1): `rows`, `columns`,
  `values` (`field`, `agg`, `alias`, `showAs`), `filters`, `rowSort`,
  `columnSort`, `totals`, `topN`, `valuesPosition` (`"inner"` Excel /
  `"outer"` DevExpress double header), `subtotals`, `collapsedGroups`,
  `calculatedFields`, `groups` (date-month/date-year/number-bin).
- `new PivotEngine(table, options?)` — incremental: `.pivot(spec, options?)`
  reuses the aggregation when only showAs/sort/TopN(+Others)/
  summaryFilter/subtotals (all levels)/collapsed/calculated/custom/
  valuesPosition change; results are identical to `pivot()`
  (differential-tested). `.stats` = `{ fullComputes, cacheHits,
evictions }`; `.cacheBytes`; `.clear()`. Options: `maxEntries`
  (32), `maxCacheBytes` (128 MiB), kernel memory budgets.
- `pivot(table, spec, options?)` memory budgets: `maxStateBytes`
  (256 MiB; over it aggregation goes sparse) and `maxResultBytes`
  (512 MiB; over it throws CC033 with a repair hint). See
  docs/memory-budget.md. `result.stats.execution` is
  `"dense" | "sparse"`.
- `validatePivotSpec(table, spec): Diagnostic[]` — stable `CC0xx`
  codes with fix hints (AI-agent self-repair).
  `assertValidPivotSpec(table, spec)` throws on errors.
- `explainPivot(result)` — human/agent-readable summary.
- `cellAt(result, row, column)` — cell accessor.
- `drillThrough(table, spec, rowKey, columnKey, limit?)` —
  `{ rows, total }` source detail behind a cell/group.
- Export: `exportCsv(result)`, `exportTsv(result)`,
  `exportXlsx(result): Uint8Array` (zero-dependency, exact decimals).

### Types

`PivotSpec`, `PivotResult` (`cells`, `exactText`, `rowKeys`,
`columnKeys`, `measureNames`, `rowKinds`, `stats`), `MeasureSpec`,
`FilterSpec`, `FilterOp`, `SortSpec`, `Aggregator` (sum, count,
countDistinct, avg, min, max, median, stddev, variance, first, last),
`ShowAs` (10 transforms), `Scalar`, `FieldType`, `Diagnostic`,
`Column`, `CodeArray`, `CsvOptions`, `JsonStreamOptions`,
`TableBuilderOptions`, `DecimalType`, `FieldTypeOption`,
`SerializedTable`. Helpers: `memberAt(column, row)`,
`compareScalars(a, b)`.

```ts
import { TableBuilder, pivot } from "@cubecat/core";

const builder = new TableBuilder(["region", "month", "price"], {
  fieldTypes: { price: { type: "decimal", precision: 20, scale: 6 } },
});
builder.appendRow(["North", "202601", "1234.567890"]);
const result = pivot(builder.build(), {
  version: 1,
  rows: ["region"],
  columns: ["month"],
  values: [{ field: "price", agg: "sum", alias: "Price" }],
  valuesPosition: "outer",
  subtotals: true,
});
```

## @cubecat/react

Import styles once: `import "@cubecat/react/styles.css"`.

- `PivotGrid` — DOM virtualized grid (screen-reader friendly).
  Props: `result`, `height`, `rowHeight`, `columnWidth`,
  `rowHeaderWidth`, `locale`, `numberFormat`, `conditionalFormat`
  (`"dataBar" | "colorScale"`), `onCellEdit`, `onDrillThrough`.
  Excel keyboard: arrows, Shift-select, PageUp/Down, Ctrl+A/C (TSV),
  Enter/F2/type-to-edit.
- `CanvasPivotGrid` — same props; sticky viewport canvas, O(1) DOM.
  Value-only result changes repaint just the dirty-cell bounding box
  (structural changes repaint fully).
- `WorkerCanvasPivotGrid` — OffscreenCanvas painting in a Worker.
  Props: `result`, `height`, `rowHeight`, `columnWidth`,
  `rowHeaderWidth`.
- `PivotDesigner` — drag fields into Filters/Columns/Rows/Values.
  Props: `fields` (`DesignerField[]` from `table.describe()`), `spec`,
  `onChange(spec)`.
- `PivotFilterBar` — chip filter builder. Props: `fields`, `filters`,
  `onChange(filters)`.
- `PivotChart` — pivot-linked SVG bar/line. Props: `result`,
  `measureIndex`, `type`, `height`, `title`.

## @cubecat/next

Same components as `@cubecat/react`, re-exported behind a
`"use client"` boundary for the Next.js App Router. Importing from a
Server Component just works; `@cubecat/core` itself is SSR-safe.

## @cubecat/arrow

- `fromArrowTable(table, options?)` — Arrow → CubeCat. Single-batch
  dictionary/Float64/Int32 columns adopt buffers zero-copy;
  multi-batch dictionary columns unify dictionaries and remap codes,
  numeric/Decimal128 columns concatenate typed arrays (no per-row
  objects, no decimal string round-trip). `{ zeroCopy: false }`
  when grouping by a numeric column.
- `fromArrowIPC(stream, options?)` — parse Arrow IPC stream/file.
  LZ4_FRAME-compressed streams work out of the box: apache-arrow JS
  ships no codec, so CubeCat registers its own LZ4 frame decoder
  (checksum-verified) unless the host already registered one.
- Peer dependency: `apache-arrow >= 17`.

## Projection pushdown (column subsets)

- `table.knownFieldNames` — full extract schema; `table.fieldNames`
  is loaded fields only. `table.withKnownFields(names)` declares the
  schema for a subset-loaded table; `isKnownField` / `isLoaded` /
  `missingFields(fields)` distinguish fetchable from unknown.
- `table.selectColumns(names)` — subset view sharing encoded
  columns, known schema preserved.
- `table.appendColumn(name, values | Column)` /
  `table.mergeColumns(table | Column[])` — late-fetch merge,
  row-aligned (mismatch throws), returns a new table.
- Validation: known-but-unloaded field in a spec → diagnostic
  **CC032** with a fetch-and-merge hint; unknown field stays CC010.
- Known schema survives worker serialization
  (`SerializedTable.knownFieldNames`, additive).

## Contracts (frozen for 1.0)

- `PivotResult.rowKeys` has no entry for the grand-total row;
  `rowKinds` marks it `"grandTotal"`. Subtotal rows carry
  `"<member> Subtotal"` in the next key slot.
- `exactText` is present only for decimal `sum` measures with
  `showAs: "value"`; other transforms use Float64 cells.
- Worker loads are worker-resident: the table stays in the worker,
  `loadCsv/loadJson/loadUrl` return rowCount, pivot runs there.
  Arrow loads (`loadArrow`/`loadArrowUrl`, same client) decode
  inside the worker only when it runs the `@cubecat/arrow/worker`
  entry, which injects the decoder into core's handler; core
  stays zero-dependency and its own worker entry rejects Arrow
  loads with an error naming the arrow entry.
- `valuesPosition: "rows"` puts measure names in the last row-key
  slot; columnKeys then hold only column-dimension tuples.
- `onCellEdit` value is `number | string` (select/date editors).
- `PivotEngine` cache is LRU-bounded by entries (`maxEntries`,
  default 32) and estimated bytes (`maxCacheBytes`, default
  128 MiB); hits refresh recency. Worker pivot runs on a
  long-lived engine; transferred result buffers are independent
  copies and never detach cached state.
