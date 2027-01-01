# DevExpress VCL PivotGrid parity audit (2027-01-01)

Sources: devexpress.com/products/vcl/pivot_grid and
docs.devexpress.com/VCL/157065 (accessed 2027-01-01).

## Already at parity or beyond
Drag fields (rows/columns/values/filters), 9+ aggregators
(CubeCat adds countDistinct/median/first/last), custom summary
display types (10 show-as), sort by summary, Top N, hierarchical
grouping + expand/collapse, subtotals + grand totals, drill-down,
chart integration, in-cell editing (host write-back), column
resize, slicers, paste-in, CSV/TSV/XLSX export, save/restore
layout (PivotSpec JSON — stronger than registry/XML/INI).

## Gaps — semantics
- Custom totals (per-field total types beyond automatic subtotal)
- Custom summaries (user aggregate functions; spec is declarative,
  so this needs a registered-function design, not code in spec)
- Show-as: % of parent row/column total, index
- Filter by summaries (hide groups whose total fails a condition)
- Top N "Others" bucket
- Multi-level subtotals (CubeCat: first dimension only)
- Measure-in-rows / multiple data areas
- Grouping intervals: day/week/quarter, custom intervals
  (CubeCat: month/year/number-bin)
- Field groups (drag a bundle of fields together)
- Summary dataset component (CubeCat: PivotResult is plain data)

## Gaps — UI
- Prefilter dialog (advanced filter expression builder)
- Field-header filter dropdowns (CubeCat: filter bar + slicers)
- Column chooser dialog (designer covers most of it)
- In-cell editor types (30+ editors, validation, error indication)
- Format rules: KPI graphics, icon sets (CubeCat: data bars,
  color scale)
- Print preview / report designer (CubeCat: print CSS)

## Gaps — data modes & export
- OLAP mode (Microsoft Analysis Services delegation)
- Provider/virtual mode (CubeCat: bulk extract + local pivot is
  the deliberate alternative; see ADR-0003)
- Export HTML/XML/TXT; styled XLSX with merged headers, freeze
  panes, outline levels, number formats (CubeCat XLSX is
  values-only, exact decimals)

## CubeCat surpasses
Declarative versioned PivotSpec + JSON Schema + CC0xx diagnostics
for AI agents; exact Oracle NUMBER(20)/NUMBER(20,6) arithmetic;
streaming NDJSON/CSV/Arrow ingest at 234 MB scale in Chrome;
worker parse + OffscreenCanvas painting; OPFS extract cache;
incremental re-aggregation; open source, no per-seat license.
