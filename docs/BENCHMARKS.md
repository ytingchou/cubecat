# Benchmarks — CubeCat vs naive row-object pivot vs AG Grid Community

An honest head-to-head. Where CubeCat loses, this document says so.
Reproduce with:

```bash
cd bench-compare && npm install && node run.mjs
```

Raw output of the run quoted below is in
[`bench-compare/results.json`](../bench-compare/results.json).

## Task and dataset

All contenders receive the same deterministic dataset (seeded PRNG,
generation time never counted):

- **1,000,000 rows**, 7 columns: dimensions `region` (8 values),
  `category` (10), `channel` (4), `quarter` (4); measures `sales`,
  `profit` (2-decimal floats), `units` (int).
- **Pivot**: rows = `[region, category]`, columns = `[quarter]`,
  values = `sum(sales)`, `sum(profit)`, with row/column/grand totals.
  Result is 81 × 10 for every contender that can compute it.
- **Correctness cross-check**: grand totals must agree exactly.
  They did: sales `5,001,025,287.23`, profit `750,045,832.17`.

## Contenders

1. **CubeCat `@cubecat/core`** (workspace dist build), two ingest paths:
   - `builder` — `TableBuilder.appendRows()`, the same path the
     streaming CSV/JSON/NDJSON ingest uses. High-cardinality numeric
     measures drop their dictionaries.
   - `fromRows` — `ColumnarTable.fromRows()`, the convenience API.
2. **Naive row-object pivot** — the straightforward implementation a
   competent JS developer writes without a library: one pass, a `Map`
   keyed by `"region|category"`, plain-object cells, totals accumulated
   in the same pass, sorted matrix materialised at the end. It is not
   deliberately pessimised. It has no ingest step because row objects
   are its native format — but those objects must stay alive for every
   re-pivot.
3. **AG Grid Community** 33.3.2, headless under jsdom 25.0.1.
   **Pivot mode, row grouping, and aggregation are AG Grid
   *Enterprise* features** — the Community package does not even ship
   those modules (verified: only `ClientSideRowModelModule` is
   present). Community therefore **cannot compute this pivot at all**,
   and there is no like-for-like pivot time to report. What we
   measured is the part Community does do: creating the grid and
   loading 1M row objects into its client-side row model, retained
   memory, and a full-column sort.

## Method

- Each contender runs in its own Node process (`--expose-gc`) so
  memory measurements don't contaminate each other.
- Pivot time: 2 warmup runs, then median of 7 timed runs.
- Ingest/load and retained memory: median of 3 process runs
  (AG Grid: 1 run — it is slow and memory-stable).
- Retained memory = `(heapUsed + arrayBuffers)` after forced GC,
  minus an empty-process baseline taken before data generation
  (for AG Grid, baseline is after jsdom + AG Grid code load).
  CubeCat drops the source row objects after ingest, as a real app
  would; the naive pivot and AG Grid keep them, because they must.
- Environment: Node v24.22.1, linux x64, AMD EPYC 9D25 (4 vCPU
  visible), 2027-01-01. Shared/cloud CPU — treat absolute numbers
  as ±20%, ratios as the signal.

## Results

| Contender | Ingest / load | Pivot (median) | Retained memory |
|---|---:|---:|---:|
| CubeCat (builder ingest) | 852 ms | **125 ms** | **24.1 MB** |
| CubeCat (fromRows ingest) | 3,922 ms | 121 ms | 59.8 MB |
| Naive row-object pivot | 0 ms (native format) | 288 ms | 114.5 MB |
| AG Grid Community (load only, no pivot) | 2,686 ms | — (Enterprise) | 508.0 MB |

AG Grid Community full-column sort of the 1M rows additionally took
8,027 ms under jsdom (see limitations — do not quote this as a
browser number).

Per-run spread was tight (e.g. builder ingest 832/852/875 ms,
naive pivot 283/288/292 ms); see `results.json` for all runs.

## Reading the numbers honestly

**Where CubeCat wins**

- **Pivot compute: ~2.3× faster** than a fair naive implementation
  (125 ms vs 288 ms), and the gap widens with more measures/show-as
  transforms, which the naive version would each pay full price for.
- **Retained memory: ~4.7× less** than keeping row objects
  (24.1 MB vs 114.5 MB) on the builder/streaming path. This is the
  number that matters for the 300 MB-in-Chrome goal: the source data
  can be dropped after ingest.
- AG Grid Community retained ~508 MB just to hold the 1M rows in its
  row model (a `RowNode` per row) — and still cannot pivot them
  without an Enterprise licence. Caveat below applies.

**Where CubeCat loses / costs**

- **Ingest is not free.** The naive pivot starts instantly because
  the data is already in its native format. CubeCat's builder ingest
  costs ~0.85 s for 1M rows; at ~163 ms saved per pivot versus
  naive, that breaks even on time after roughly **6 pivots** — and
  immediately on memory. If you pivot exactly once and throw the
  data away, write the naive version.
- **`fromRows` is a weak path today**: 3.9 s ingest and 59.8 MB
  retained, because it dictionary-encodes high-cardinality numeric
  measures that the builder drops. Use `TableBuilder` / streaming
  ingest for large data; `fromRows` is for convenience-sized inputs.
  This is a known wart, not hidden by picking only the builder row.

## Limitations

- **Node, not Chrome.** No rendering, no layout, no paint, different
  GC/JIT behaviour. Browser numbers (especially AG Grid's, which is
  a rendering product) will differ; CubeCat's own Chrome validation
  at 300 MB scale is tracked separately and is not claimed here.
- **AG Grid under jsdom**: no real layout engine, so its load/sort
  times include jsdom overheads and exclude real paint. Its retained
  memory is the most transferable figure. Single run.
- **One dataset shape**: low-cardinality dimensions (8×10×4) favour
  dictionary encoding. High-cardinality row dimensions (e.g. grouping
  by SKU with 200k members) shrink CubeCat's memory advantage and
  change pivot costs for everyone; not measured here.
- **Sum only, two measures.** Median/stddev/count-distinct and
  show-as transforms have different cost profiles.
- The naive baseline is one reasonable implementation, not the
  fastest possible hand-rolled pivot (e.g. pre-interning dimension
  strings to integer ids would close some of the gap — at which
  point you are reinventing columnar encoding by hand).

## Refactor pass 2027-01-02 (median of runs, same machine)
| metric | before | after | ratio |
|---|---|---|---|
| ingest 1M fromRows | 1307 ms | 746 ms | 1.75x |
| pivot 1M 81x39 | 173 ms | 151 ms | 1.15x |
| CSV stream 1M | 2480 ms | 2216 ms | 1.12x |
| columnar 1M | 22.10 MB | 14.47 MB | 0.65x |
| Oracle pivot 100k x 100 | 95 ms | 91 ms | 1.04x |
Wins: encodeColumn separate maps + Int32 value downcast, single-field
group lookup table, lazy kernel state arrays, null filter mask,
CSV unquoted-line fast path, builder single-offset push.
WASM kernel prototype: see docs/language-evaluation.md (1.56x kernel,
slower with transfer; not adopted).

## Arrow / rollup / dirty-region pass 2027-01-02 (Node, shared CPU)

BFF extract shape (6,373 rows x 26 cols, docs/arrow-k8s.md):
NDJSON 3,896,884 B / ~230-300 ms parse; NDJSON+gzip 528,867 B;
Arrow 1,586,040 B / ~6-18 ms; Arrow+LZ4_FRAME 442,992 B / ~17-21 ms.
Multi-batch conversion (16 batches, 101,968 rows): 175.6 ms typed-array
path vs 2,690.8 ms builder fallback.
Rollup cache: 200k-row pivot 15.9 ms vs rollup get 0.09 ms (memory
layer; OPFS hit adds file read, unmeasured in Node).
Canvas dirty diff: 81x13 result diff 0.023 ms median; one changed
cell = 4 changed cells in tight rects (cell + totals), repaint
clips to those rects instead of the viewport.

## Real Chrome head-to-head vs AG Grid Community (2027-01-02)

Method: Playwright headless Chromium 161.0.8219.4 (headless-shell),
page `/vs-aggrid` in the Next.js example, driven by
`bench-compare/chrome/run.mjs`; raw output in
`bench-compare/chrome/results.json`. Identical deterministic
dataset for both engines: Oracle-shaped **100 columns** (24 text
dimensions + TXN_MONTH + 35 ints + 40 NUMBER(20,6) decimal-text
measures), tiers of 50k and 170k rows, 3 rounds each, fresh page
per round, medians below. Generation untimed. Heap =
`performance.memory.usedJSHeapSize` with
`--enable-precise-memory-info`, read after dropping the source row
arrays and forcing GC (`--expose-gc`); baseline ~2.9 MB. Scroll =
3 s programmatic sweep of each grid's own viewport, rAF frames +
longtask observer. Shared/cloud CPU: absolute times ±20%.

AG Grid is **Community 33.3.2**. Pivot mode, row grouping and
aggregation are Enterprise features and are not in the Community
package, so AG Grid's side is load + render + full-column sort +
scroll of the **raw rows**; CubeCat's side is ingest + pivot
(REGION x PRODUCT_LINE by TXN_MONTH, sum PRICE/COST, outer
headers, 81x50 result) + Canvas render + scroll of the pivot
result + change-dimension re-pivot. No Enterprise trial licence
was used. The scroll views therefore differ by design (pivot
result vs 170k raw rows) — that asymmetry is the product
difference, but it means scroll fps is not a like-for-like
renderer comparison.

| 170k rows x 100 cols | CubeCat | AG Grid Community |
|---|---:|---:|
| Ingest / load+render | 4,621 ms | **1,870 ms** |
| Pivot (CubeCat) / sort PRICE desc (AG Grid) | 97 ms | 142 ms |
| Change-dimension re-pivot | 133 ms | — (Enterprise) |
| JS heap after load (delta vs baseline) | **94.8 MB (+91.9)** | 706.0 MB (+703.1) |
| DOM nodes | **31** | 644 |
| Scroll fps / worst frame | **60 / 16.8 ms** | 31.3 / 83.4 ms |
| Long tasks during scroll | **0** | 4 (max 93 ms) |

| 50k rows x 100 cols | CubeCat | AG Grid Community |
|---|---:|---:|
| Ingest / load+render | 1,350 ms | **592 ms** |
| Pivot / sort | 57 ms | 63 ms |
| Change-dimension re-pivot | 66 ms | — |
| JS heap after load (delta) | **30.6 MB (+27.6)** | 213.4 MB (+210.4) |
| DOM nodes | **31** | 644 |
| Scroll fps / worst frame | **60 / 16.8 ms** | 32.3 / 83.4 ms |
| Long tasks during scroll | **0** | 7 (max 78 ms) |

Honest reading:

- **Memory: CubeCat ~7.4x less heap at 170k rows** (94.8 vs
  706.0 MB), ~7x at 50k. CubeCat heap tracks its columnar size
  (91.6 MB accounted); AG Grid retains a RowNode + row object per
  row across 100 columns. This is the main "Chrome feels slow"
  factor: a ~700 MB heap means major-GC pauses on top of work.
- **Scroll: CubeCat holds 60 fps with zero long tasks** scrolling
  its pivot result on Canvas (31 DOM nodes). AG Grid scrolling
  170k raw rows runs ~31 fps with 83 ms worst frames — real, but
  it is scrolling a far larger view; an Enterprise pivot view
  would scroll a small result too (its heap would still hold the
  raw rows). Do not quote the fps ratio as a renderer benchmark.
- **Where AG Grid wins: initial load.** Objectifying rows +
  grid load/render (1,870 ms) beats CubeCat ingest (4,621 ms) at
  170k, because CubeCat parses 40 exact-decimal text columns and
  dictionary-encodes 100 columns, while AG Grid stores the
  strings as-is. The Arrow+LZ4 path (see above) is the answer
  when ingest time matters; this bench deliberately used the
  row-array path for both. AG Grid's sort is also respectable
  (142 ms at 170k).
- Neither engine crashed or timed out at either tier; all 12
  rounds completed. Headless-shell Chromium on shared CPU —
  a desktop Chrome with GPU compositing will scroll both
  smoother; heap and DOM ratios are the transferable figures.

## Sparse / high-cardinality scenario (memory guard)

External review found the dense aggregation state is
O(measures x rowGroups x colGroups): 10,000 rows with 10,000 x
10,000 groups would allocate ~1.1 GiB of state plus a ~763 MiB
result. With the memory-budget planner (docs/memory-budget.md),
measured locally (Node, same machine class as above):

| Case | Result |
|---|---|
| 10k x 10k, sum, no reduction | CC033 thrown in ~120 ms, no matrix allocated |
| 10k x 10k, `topN: 10, topNOthers: true` | sparse execution, ~210-270 ms, exact grand/Others totals |
| Forced sparse (`maxStateBytes: 1`) vs dense | identical cells/exactText across all aggregators + 13 show-as (tests) |

Dense-path performance is unchanged (planner is one estimate
before allocation).
