# CubeCat v1.0.0

The open-source pivot grid that out-pivots Excel: a columnar,
dictionary-encoded pivot engine with Excel-native interaction,
DevExpress VCL PivotGrid-class features, exact Oracle
`NUMBER(20,6)` decimals, and a declarative, versioned `PivotSpec`
that AI agents can generate and self-repair from diagnostics.

Live demo: https://ytingchou.github.io/cubecat/
(big-data 100-column Oracle simulation, demo gallery, async-job,
chrome-bench)

## Highlights

- **Engine** (`@cubecat/core`, zero runtime dependencies, SSR-safe):
  typed-array columnar storage with cardinality-adaptive dictionary
  codes, one-pass aggregation, 11 aggregators + host-registered
  custom summaries, 13 show-as transforms, multi-level subtotals
  with custom totals, measure-in-rows, Top N with Others,
  filter-by-summaries, calculated fields, grouping
  (day/week/month/quarter/year/number bins), drill-through,
  incremental `PivotEngine`, rollup cache (OPFS + memory LRU).
- **Exact decimals**: `NUMBER(20)` / `NUMBER(20,6)` stored as
  scaled decimal128 with BigInt exact sums and `exactText` cells —
  values beyond 2^53 never pass through Float64.
- **Streaming ingest**: resumable CSV, NDJSON/JSON row-stream,
  worker-side fetch+parse with progress, OPFS caching, and
  projection pushdown (load a column subset, late-fetch the rest;
  diagnostic CC032 tells the host exactly what to fetch).
- **Arrow end to end** (`@cubecat/arrow`): Arrow IPC with
  LZ4_FRAME (bundled checksum-verified decoder), dictionary
  unification and Decimal128 typed-array conversion; Spring Boot
  BFF example with async jobs, `?columns=` subsets, and a Next.js
  streaming-proxy example for k8s cluster-DNS backends
  (docs/arrow-k8s.md).
- **React / Next.js** (`@cubecat/react`, `@cubecat/next`):
  virtualized DOM grid, Canvas grid with dirty-region repaint,
  OffscreenCanvas worker grid, drag-and-drop designer with field
  groups, slicers, prefilter dialog, header sorting/filter
  dropdowns, in-cell editors with validation, conditional formats
  (data bars, color scales, KPI icons), chart, paste-in, and
  CSV/TSV/XLSX/HTML/XML/TXT export.
- **AI-agent native**: JSON-serializable `PivotSpec` v1 with JSON
  Schema and stable `CC0xx` diagnostics with repair hints,
  `llms.txt`, `AGENTS.md`, and golden regression snapshots.

## Measured numbers (local, seeded; see docs/BENCHMARKS.md)

- 1M rows: pivot ~151 ms, columnar retained 14.47 MB
  (ingest 746 ms; CSV stream parse+encode ~2.2 s).
- Cloud Chrome: 234.3 MB NDJSON (170k rows x 100 cols) streamed —
  parse+encode 6.9 s, columnar 79.2 MB, pivot 125 ms, no crash.
  Heap peaked at 432 MB including in-page test-data generation;
  a network stream does not pay the generation cost.
- Arrow+LZ4 vs NDJSON+gzip on the BFF demo shape (6,373 x 26):
  442,992 B and ~17-21 ms parse vs 528,867 B and ~240-250 ms.
- Projection pushdown (100k x 100 cols, subset 10 cols):
  20.8 MB vs 206 MB bytes, parse 0.63 s vs 7.7 s,
  columnar 5.4 MB vs 60.8 MB.
- Rollup cache hit: 0.09 ms vs 15.9 ms pivot (200k rows,
  memory layer).

Numbers are Node/local unless stated; column mix moves retained
size more than row count alone. Not yet measured: a real 300 MB
backend payload in Chrome, real Oracle, real k8s ingress.

## Install

> **npm packages are not published yet.** `@cubecat/*` 1.0.0 is
> publish-ready (dry-run verified) and will appear on npm once the
> owner authorizes the first publish under the `@cubecat` scope.
> Until then, use the repository directly:

```bash
git clone https://github.com/ytingchou/cubecat
cd cubecat && npm install && npm run verify
```

Once published:

```bash
npm install @cubecat/core            # engine only
npm install @cubecat/react           # + React grid/designer
npm install @cubecat/next            # Next.js App Router adapter
npm install @cubecat/arrow           # Arrow IPC adapter
```

## Known limitations

- No OLAP/cube mode (deliberate non-goal; bulk extract instead,
  ADR-0003) and no print preview/report designer yet.
- `exactText` covers decimal `sum` with `showAs: "value"`;
  other transforms use Float64 cells.
- Canvas grid header sorting/filtering and editor-type parity lag
  the DOM grid; prefer the DOM grid for accessibility.
- Styled XLSX is single-sheet, values only (no formulas);
  collapsed detail rows are not embedded for re-expansion.
- Worker loads are worker-resident by contract; OPFS rollup
  persistence and Canvas dirty-region paint are unit-tested but
  not yet verified in a real Chrome session.
- CI workflow file must be pasted once by the repo owner
  (GitHub App lacks workflows permission) before CI runs.

## Upgrading from 0.9.0

No breaking API changes. Additive: field groups, header
sort/filter, editor types, `RollupCache`, projection APIs
(`knownFieldNames`, `mergeColumns`, CC032), Arrow LZ4.
`onCellEdit` value type widened to `number | string` (typed
handlers accepting only `number` need a signature update).
Peer ranges now require `@cubecat/* ^1.0.0`; upgrade all
CubeCat packages together. PivotSpec stays `version: 1`.
