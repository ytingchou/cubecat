# Roadmap & parity matrix

Legend: ✅ done · 🚧 in progress · ❌ not yet

## Pivot semantics (Excel / DevExpress parity, then surpass)

| Capability | Excel | DevExpress | CubeCat |
|---|---|---|---|
| Drag fields Rows/Columns/Values/Filters | ✅ | ✅ | ✅ |
| Sum/Count/Avg/Min/Max | ✅ | ✅ | ✅ |
| Count distinct | ✅ (Data Model) | ✅ | ✅ |
| Median / StdDev / Variance | ⚠️ | ✅ | ✅ |
| Grand totals rows/columns | ✅ | ✅ | ✅ |
| Show as % of grand/row/column | ✅ | ✅ | ✅ |
| Running total, difference, % difference | ✅ | ✅ | ✅ |
| Rank in row/column | ✅ | ⚠️ | ✅ |
| Top N filter | ✅ | ✅ | ✅ |
| Sort by measure | ✅ | ✅ | ✅ |
| Subtotals (first dimension) | ✅ | ✅ | ✅ |
| Calculated fields/measures (expression) | ✅ | ✅ | ✅ |
| Grouping (date buckets, number ranges) | ✅ | ✅ | ✅ |
| Slicers / timeline | ✅ | ✅ | ✅ slicers · ❌ timeline |
| Drill-through to source rows | ✅ | ✅ | ✅ |
| Conditional formatting / data bars | ✅ | ✅ | ✅ |
| Expand/collapse outline | ✅ | ✅ | ✅ |
| Multiple value areas / measure in rows | ⚠️ | ✅ | ❌ M3 |
| **Composable show-as operators** | ❌ | ❌ | ✅ surpass |
| **Declarative versioned spec + JSON Schema** | ❌ | ❌ | ✅ surpass |
| **AI-agent diagnostics & self-repair** | ❌ | ❌ | ✅ surpass |

## Performance (300 MB in Chrome — see ADR-0002)

- ✅ Columnar storage, adaptive code width (22 MB / 1M rows × 6 cols)
- ✅ One-pass kernel, inlined fast path (~160 ms / 1M rows)
- ✅ Worker isolation + transferable buffers
- ✅ Virtualized rendering, Excel keyboard/edit/copy
- ✅ Streaming ingest: CSV chunk parser + Arrow adapter, worker loadCsv with progress, OPFS source storage
- ✅ Canvas renderer (sticky viewport canvas, O(1) DOM)
- ✅ OffscreenCanvas worker painting (WorkerCanvasPivotGrid)
- ✅ Incremental re-aggregation (PivotEngine cache)
- ❌ M3 Optional WASM kernel behind the same spec

## Grid (AG Grid Enterprise replacement surface)

- ✅ Virtual scroll, frozen headers, range selection, TSV copy
- ✅ Cell editing (host write-back semantics)
- ✅ Column resize (drag header boundary) · ❌ column reorder, row grouping tree, master/detail
- ✅ Excel/CSV/TSV export · ✅ clipboard paste-in (PastePivot)
- ❌ M3 Server-side row model, infinite scroll datasource
- ✅ Charts from pivot result (PivotChart)

## Ecosystem

- ✅ React, Next.js App Router
- ❌ Vue / vanilla adapters (core is framework-free)
- ❌ MCP server exposing pivot as an agent tool
- ✅ Delphi (DevExpress) → PivotSpec migration guide (docs/migration-delphi-devexpress.md)

## VCL PivotGrid parity gaps (audited 2027-01-01, docs/parity-vcl.md)

Semantics: custom totals, custom summaries, % of parent / index
show-as, filter by summaries, Top N "Others", multi-level
subtotals, measure-in-rows, day/week/quarter/custom grouping
intervals, field groups.
UI: prefilter dialog, field-header filter dropdowns, column
chooser, in-cell editor types + validation, KPI/icon-set format
rules, print preview.
Data: OLAP (Analysis Services), provider/virtual mode.
Export: HTML/XML/TXT, styled XLSX (merged headers, freeze panes,
outline levels, number formats).
Already surpassing: declarative versioned PivotSpec + diagnostics,
exact NUMBER(20,6) decimal, streaming bulk ingest + OPFS,
worker/offscreen rendering, composable show-as.
