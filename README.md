# CubeCat

**Live demo:** https://ytingchou.github.io/cubecat/ · **Benchmarks:** [docs/BENCHMARKS.md](docs/BENCHMARKS.md) · **Delphi migration:** [docs/migration-delphi-devexpress.md](docs/migration-delphi-devexpress.md) 🐱📊

**An open-source pivot engine + grid for React/Next.js** — built to replace
AG Grid Enterprise's pivot module and to bring DevExpress VCL
`cxPivotGrid`-class performance to the browser, including **300 MB datasets
in Chrome** that stay smooth to drag, scroll, and edit while using a
fraction of the memory of row-object grids. Every performance number below
links to its measurement; where CubeCat loses, the benchmark doc says so.

<!-- Screenshot: drag docs/assets/pivot-demo.png into this README on GitHub to host it (binary upload). Live demo above shows the same screen. -->

*200k rows in the live demo: retained columnar memory 2.8 MB, last pivot
~16 ms (screenshot from `examples/nextjs`).*

> 中文說明：CubeCat 是 AG Grid Enterprise Pivot 的開源替代品，目標是
> DevExpress VCL PivotGrid 的高效能 + Excel 的操作手感：13 種 show-as
> （含 % of parent、index）、custom summary/total、宣告式 PivotSpec、
> AI agent 原生診斷，300MB 資料在 Chrome 裡也要好拖、好捲、好改、省記憶體。

**Repo map:** the product is `packages/` (core engine, React grid, Next.js
adapter, Arrow adapter). Everything else — `examples/` (Next.js demos,
Spring Boot and Flask→mORMot→Oracle backends), `bench-compare/`, `docs/` —
is examples, benchmarks, and migration guides around that core.

## Why

| | Excel PivotTable | AG Grid Enterprise | DevExpress VCL | **CubeCat** |
|---|---|---|---|---|
| License | Proprietary | Commercial per-dev | Commercial | **MIT** |
| Pivot in browser | ❌ | ✅ | ❌ (native only) | ✅ |
| 300 MB in Chrome | ❌ | ⚠️ row objects | ❌ | ✅ columnar + worker |
| Declarative, JSON spec | ❌ | ⚠️ partial | ❌ | ✅ versioned PivotSpec |
| AI-agent native | ❌ | ❌ | ❌ | ✅ diagnostics + schema + llms.txt |
| Show-as transforms | fixed menu | fixed menu | fixed menu | 13 modes incl. % of parent, index, custom summary/total |
| Memory, real Chrome 170k × 100 cols | — | 706 MB heap¹ | — | **94.8 MB heap**¹ |
| Columnar size / pivot, 1M rows | — | — | — | **14.47 MB / ~140 ms**² |

¹ Measured against **AG Grid Community 33.3.2** in headless Chromium
(170k rows × 100 Oracle-shaped columns, medians of 3): heap 94.8 vs
706.0 MB (~7.4× less), DOM nodes 31 vs 644, pivot-result scroll 60 fps
with zero long tasks vs ~31 fps scrolling raw rows. AG Grid **loads
faster** (1,870 vs 4,621 ms ingest) — CubeCat pays to dictionary-encode
and parse exact decimals. Pivot/row-grouping are Enterprise features, so
**AG Grid Enterprise's pivot itself was not measured** (no trial licence
used); the Community numbers cover load + render + sort + scroll of raw
rows. Full method, caveats, and the 50k tier:
[docs/BENCHMARKS.md](docs/BENCHMARKS.md#real-chrome-head-to-head-vs-ag-grid-community-2027-01-02).

² Node bench, 1M rows: columnar retained 14.47 MB after the 2027-01-02
refactor (was 22.10 MB), pivot ~140–150 ms. Ingest is not free: building
the columnar table from row objects costs ~0.75 s/1M rows and breaks even
after roughly 6 pivots vs a naive row-object pivot — see
[docs/BENCHMARKS.md](docs/BENCHMARKS.md).

What "beyond Excel" concretely means here (and what it doesn't): 13
show-as modes including percent-of-parent and index, host-registered
custom summaries/totals, measure-in-rows, multi-level subtotals, exact
`NUMBER(20,6)` decimal sums, and a declarative spec an AI agent can
generate and self-repair. It does **not** mean full Excel parity: no
calculated items, no timeline slicer, no OLAP connections (deliberate
non-goal), no print-preview designer yet. The honest gap list is
[docs/parity-vcl.md](docs/parity-vcl.md) and [docs/ROADMAP.md](docs/ROADMAP.md).

## Quick start

> **Status: npm publish in progress.** The packages are versioned 1.0.0
> and `npm publish --dry-run` passes, but `@cubecat/*` is **not on npm
> yet** — the install commands below will work once publishing lands.
> Until then, use the git/workspace path, which is fully working today.

**Today (git + workspace):**

```bash
git clone https://github.com/ytingchou/cubecat.git
cd cubecat
npm install        # npm workspaces: packages/* + examples
npm run build      # builds @cubecat/core, react, next, arrow
npm run verify     # build + tests + bench
cd examples/nextjs && npm run build && npx next start   # demo app
```

To use CubeCat from your own app before the npm release, depend on the
local packages the same way the example does
(`examples/nextjs/package.json`):

```jsonc
"dependencies": {
  "@cubecat/core": "file:../cubecat/packages/core",
  "@cubecat/react": "file:../cubecat/packages/react",
  "@cubecat/next": "file:../cubecat/packages/next"
}
```

(run `npm run build` in the CubeCat clone first so `dist/` exists).

**After npm publish:**

```bash
npm install @cubecat/core @cubecat/react
# Next.js App Router:
npm install @cubecat/next
```

```tsx
"use client";
import { useMemo, useState } from "react";
import { ColumnarTable, pivot, type PivotSpec } from "@cubecat/core";
import { PivotGrid, PivotDesigner } from "@cubecat/next";
import "@cubecat/react/styles.css";

export default function Page({ rows }: { rows: Record<string, unknown>[] }) {
  const table = useMemo(() => ColumnarTable.fromRows(rows), [rows]);
  const [spec, setSpec] = useState<PivotSpec>({
    version: 1,
    rows: ["region"],
    columns: ["month"],
    values: [{ field: "amount", agg: "sum" }],
  });
  const result = useMemo(() => pivot(table, spec), [table, spec]);
  return (
    <>
      <PivotDesigner fields={table.describe()} spec={spec} onChange={setSpec} />
      <PivotGrid result={result} />
    </>
  );
}
```

## How it stays fast at 300 MB

1. **Columnar storage** — dictionary-encoded dimensions with
   cardinality-adaptive code width (Uint8/16/32), Float64 measures, null
   sentinel instead of bitmaps. No row objects, ever.
2. **One-pass kernel** — cells + row/column/grand totals in a single scan;
   sum/count/avg fast path fully inlined; composite integer group keys.
3. **Worker isolation** — aggregation off the main thread, buffers moved
   zero-copy via transferables (`@cubecat/core/worker`).
4. **Virtualized rendering** — DOM node count is a function of the
   viewport, not the data. Excel keyboard: arrows, Shift-select,
   PageUp/Down, Ctrl+Home/End, Ctrl+A, Ctrl+C (TSV), Enter/F2/type-to-edit.
5. **Streaming ingest** — CSV/JSON/NDJSON parsed chunk-by-chunk straight
   into columnar buffers, Arrow IPC + LZ4 via `@cubecat/arrow`, source
   files persisted in **OPFS**. The worker client parses files off-thread
   with progress events (`client.loadCsv(file, onProgress)`). Loading is
   the honest cost at 300 MB scale: NDJSON parse is ~16 s for a ~353 MB
   payload in Node measurement, Arrow+LZ4 brings that to ~2.1 s; after
   ingest, pivot/scroll/edit are the fast part. Full Chrome E2E
   (170k × 100 cols, Flask BFF → browser): 329.5 MB NDJSON streamed and
   pivoted in-browser, 85.9 MB retained heap, 60 fps scroll, ~200 ms
   interactions; Arrow+LZ4 transfers 65.0 MB with a lower peak heap —
   see [docs/BENCHMARKS.md](docs/BENCHMARKS.md#full-chrome-matrix-300-mb-e2e-arrow-interactions-sparse-2027-01-02).
6. **Canvas renderer** — `CanvasPivotGrid` paints only the viewport to a
   sticky canvas: O(1) DOM nodes, dirty-region repaint, same Excel
   keyboard/selection/editing as the DOM grid.
7. **Incremental re-aggregation + rollup cache** — drag-time spec changes
   reuse cached aggregation where possible (`PivotEngine`), and whole
   pivot results cache by data version + spec hash (`RollupCache`, OPFS
   or memory). A WASM kernel was prototyped and **not adopted**: 1.56×
   on the raw kernel but ~3.5× slower end-to-end once buffer transfer is
   counted — see [docs/language-evaluation.md](docs/language-evaluation.md).
   The bottleneck is ingest/parse, not the kernel, so that is where the
   architecture spends its effort (Arrow, projection pushdown).

## PivotSpec: the open standard

Everything is driven by one JSON-serializable, versioned spec — written by
humans, generated by AI agents, or emitted by code generators (this project
was born from a Delphi→web migration that refused to be locked into a
commercial grid). JSON Schema: [`schemas/pivot-spec.schema.json`](schemas/pivot-spec.schema.json).
Invalid specs return stable diagnostic codes with machine-actionable hints,
so an agent can self-repair in one round-trip.

## Big-data demo

`examples/nextjs` → `/big-data`: simulated Oracle extract, **100 columns ×
100,000 rows** (text dimensions, `NUMBER(20)` IDs beyond 2^53, 40
pricing/cost `NUMBER(20,6)` columns), double header Price | Cost over
202501…202612. Measured: ~54 MB columnar (vs ~214 MB row-object
estimate), ~100 ms pivot, exact decimal totals. Oracle decimals are
stored as scaled decimal128 and summed with BigInt — Float64 never
touches money.

Backend examples for the no-pagination bulk-extract pattern:
`examples/spring-boot` (async job, NDJSON + Arrow IPC endpoints; k8s
Next.js + BFF topology in `docs/arrow-k8s.md`) and `examples/flask`
(Flask → mORMot → Oracle 19c, `/flask-bench` frontend,
`docs/flask-mormot-oracle.md`).

## Demo gallery

`examples/nextjs` → `/demos`: complex Excel workbook (live formulas:
VLOOKUP, SUMIFS, INDEX+MATCH, nested IF; formula bar, conditional
formatting, validation dropdowns), DCF financial model, inventory
management, and an advanced pivot grid (designer, slicers, show-as %,
Top N, conditional formats, export). These sheets are demo material
showing the grid in context — the library itself is `packages/`.

## Packages

- `@cubecat/core` — columnar table, pivot kernel, validation, worker. Zero deps, SSR-safe.
- `@cubecat/react` — virtualized `PivotGrid` + drag-and-drop `PivotDesigner`.
- `@cubecat/next` — Next.js App Router adapter (client boundary handled).
- `@cubecat/arrow` — Apache Arrow table / IPC stream adapter (incl. LZ4).

## Develop

```bash
npm install
npm run verify   # build + test + bench
```

Contributors (human and AI): start with [CONTRIBUTING.md](CONTRIBUTING.md)
and [AGENTS.md](AGENTS.md). Issues labeled
[`good first issue`](https://github.com/ytingchou/cubecat/labels/good%20first%20issue)
are scoped to one sitting; the parity matrix in
[docs/ROADMAP.md](docs/ROADMAP.md) lists larger work. (Label setup is a
repo-settings task for the maintainer — if the label list is empty, pick
anything marked ❌/🚧 in the roadmap and open an issue first.)

## License

MIT
