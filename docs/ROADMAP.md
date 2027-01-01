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
| Subtotals per level | ✅ | ✅ | ❌ M2 |
| Calculated fields/measures (expression) | ✅ | ✅ | ❌ M2 — expression AST in spec |
| Grouping (date buckets, number ranges) | ✅ | ✅ | ❌ M2 |
| Slicers / timeline | ✅ | ✅ | ❌ M3 |
| Drill-through to source rows | ✅ | ✅ | 🚧 callback exists |
| Conditional formatting / data bars | ✅ | ✅ | ❌ M2 |
| Expand/collapse outline | ✅ | ✅ | ❌ M2 |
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
- ❌ M3 OffscreenCanvas worker painting
- ❌ M3 Incremental re-aggregation on field drag
- ❌ M3 Optional WASM kernel behind the same spec

## Grid (AG Grid Enterprise replacement surface)

- ✅ Virtual scroll, frozen headers, range selection, TSV copy
- ✅ Cell editing (host write-back semantics)
- ❌ M2 Column resize/reorder, row grouping tree, master/detail
- ❌ M2 Excel/CSV export, clipboard paste-in
- ❌ M3 Server-side row model, infinite scroll datasource
- ❌ M3 Charts from pivot result

## Ecosystem

- ✅ React, Next.js App Router
- ❌ Vue / vanilla adapters (core is framework-free)
- ❌ MCP server exposing pivot as an agent tool
- ❌ Delphi (DevExpress) → PivotSpec migration guide (Pythia)
