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

## Full Chrome matrix: 300 MB E2E, Arrow, interactions, sparse (2027-01-02)

Method: Playwright headless Chromium 161.0.8219.4 (headless-shell),
page `/chrome-full` in the Next.js example, driven by
`bench-compare/chrome/run-full.mjs`; raw output in
`bench-compare/chrome/results-full.json`. The browser fetches the
Flask BFF example (`examples/flask`, simulated Oracle extract,
direct browser→Flask, no Next.js relay) projected to exactly
**100 columns** (22 text dims + TXN_MONTH + 35 ints + 42
NUMBER(20,6) decimal-text fields) at **170,000 rows**. Pivot:
rows DIM_00 × DIM_23, columns TXN_MONTH, sum PRICE/COST outer
with subtotals, 36×26 result; Canvas + DOM grid both rendered
(DOM-node count covers both). Heap =
`performance.memory.usedJSHeapSize` with
`--enable-precise-memory-info`; peak sampled every 100 ms
in-page, retained after forced GC (`--expose-gc`), baseline
3.6 MB. Scroll = 3 s programmatic sweep of the Canvas viewport.
Interaction latency = trigger to rendered (2 rAF), each including
a full 170k-row re-pivot. 2 rounds ndjson/arrow, 3 sparse,
fresh page per round, medians below. Shared/cloud CPU, server and
browser on the same 4 vCPU box: absolute times ±20% or worse.

| 170k rows × 100 cols | NDJSON+gzip | Arrow IPC+LZ4 |
|---|---:|---:|
| Streamed bytes (browser-counted) | 329.5 MB post-decode | **65.0 MB** on the wire |
| First byte | 32 ms | 2,281 ms |
| Fetch+stream+parse wall | 33.6 s | **14.8 s** |
| Columnar size | **80.9 MB** | 103.6 MB |
| Peak heap (sampled) | 469 MB | **287 MB** |
| Retained heap after GC | **85.9 MB** | 108.6 MB |
| Pivot (36×26, dense) | 208 ms | 210 ms |
| Pivot+render | 330 ms | 328 ms |
| Scroll fps / worst frame | **60 / 16.8 ms** | **60 / 16.8 ms** |
| Long tasks during scroll | **0** | **0** |
| Long tasks during load | 1 (max 1,055 ms) | 12 (max 623 ms) |
| DOM nodes (Canvas+DOM grids) | 313 | 314 |

Exactness cross-check: PRICE grand total `254,620,836.805`
(exact decimal text) identical on both paths.

Interaction latency (ndjson rounds, trigger→rendered incl.
re-pivot): header sort click **257 ms**, header filter open
**42 ms**, header filter apply (uncheck member) **231 ms**,
change-dimension re-pivot **196 ms**.

Sparse/high-cardinality in Chrome (10,000 rows, 10k×10k groups,
3 rounds): unreduced pivot throws **CC033 in ~109 ms**, page
stays alive, peak heap 19.7 MB; `topN: 10, topNOthers: true`
succeeds via sparse execution in **~183 ms**, 12×10,001 result,
grand total exactly 10,000, retained heap 11.9 MB. No crash,
no gigabyte allocation.

Honest reading:

- **The 300 MB claim now has a Chrome E2E number**: 329.5 MB of
  NDJSON (pre-gzip size, counted after browser gzip decode)
  streamed, parsed and pivoted in-browser without crashing;
  retained heap 85.9 MB against an 80.9 MB columnar table, and
  the result scrolls at 60 fps with zero long tasks.
- **Load wall time here is server-generation-bound, not
  browser-parse-bound.** The Flask simulator generates and
  gzips/LZ4-compresses on the same shared CPU (its standalone
  stream times were ~32 s NDJSON / ~13 s Arrow, matching the
  walls above). Browser-side parse alone was measured in Node
  at ~16 s (NDJSON) vs ~2.1 s (Arrow+LZ4) for this shape; a real
  BFF serving a cached extract removes the generation cost, and
  Arrow's first-byte delay (first 16k-row batch must be built)
  is a simulator artifact. Do not quote 33.6 s / 14.8 s as
  frontend parse times.
- **Peak heap is the uncomfortable number**: 469 MB (NDJSON) /
  287 MB (Arrow) sampled during load, vs 86/109 MB retained.
  Streaming keeps the *retained* footprint columnar-sized, but
  builder growth + chunk buffers + GC lag spike well above it.
  Arrow peaks lower and transfers 5× fewer bytes, but retains
  more (103.6 MB columnar — int32 dictionary codes and
  decimal128 planes vs the NDJSON builder's adaptive widths).
- **Main-thread jank during load is real**: parsing ran on the
  main thread in this bench. NDJSON streaming yielded well
  (1 long task, the ~1 s final build); Arrow conversion blocked
  in 12 long tasks up to 623 ms. Production should parse in the
  Worker (`@cubecat/core/worker`) — measured in the next section.
- Interactions at 170k rows cost ~200–260 ms because each one
  re-pivots the full table on the main thread; `PivotEngine`
  caching / worker execution would cut the sort/filter cases,
  but was not used here.
- Limitations: headless-shell (no GPU compositing), simulated
  data with correlated dimensions (36-row result), localhost
  transfer (no real network), Flask simulator instead of real
  mORMot/Oracle, 2 rounds for the load scenarios.

## Worker path in Chrome: NDJSON + Arrow loaders (2027-01-02)

Method: same shape/pivot/server as the full matrix above
(170,000 rows × 100 cols, Flask BFF), page `/chrome-worker`
(`?format=ndjson|arrow`), driven by
`bench-compare/chrome/run-worker.mjs`; raw output in
`bench-compare/chrome/results-worker.json`. NDJSON fetch+parse
run inside the `@cubecat/core/worker` Web Worker (`loadUrl`);
Arrow+LZ4 fetch+decode run inside `@cubecat/arrow/worker`
(`loadArrowUrl` — core defines the protocol/client and stays
zero-dependency, the arrow package injects the IPC/LZ4 decoder).
Pivots go through the worker's long-lived `PivotEngine`, result
matrices transfer back zero-copy. 2 rounds per format, fresh
page per round, medians. Heap/long tasks are **main-thread**
observations (`performance.memory` / `PerformanceObserver` on
the page); the worker's own heap is not observable from the
page without cross-origin isolation, so total process memory
is not claimed here — the columnar table (~81 MB NDJSON /
~104 MB Arrow, previous section) lives in the worker instead
of on the main thread.

| 170k rows × 100 cols | NDJSON main | NDJSON worker | Arrow main | Arrow worker |
|---|---:|---:|---:|---:|
| Streamed bytes | 329.5 MB post-decode | 329.5 MB | 65.0 MB on wire | 65.0 MB |
| Fetch+stream+parse wall | 33.6 s | 34.8 s | 14.8 s | 15.2 s |
| Main-thread peak heap (sampled) | 469 MB | **3.6 MB** | 287 MB | **3.0 MB** |
| Main-thread retained heap | 85.9 MB | **4.0 MB** | 108.6 MB | **4.0 MB** |
| Main-thread long tasks during load | 1 (max 1,055 ms) | 1 (max 812 ms)¹ | 12 (max 623 ms) | **0** |
| Progress events | — | 2,913 (median gap 5.1 ms, first 105 ms) | — | 11 (per 16k-row batch, first 2,632 ms²) |
| First pivot (36×26) | 208 ms compute | 237 ms round-trip, 383 ms incl. render | 210 ms compute | 237 ms round-trip, 306 ms incl. render |
| Repeat / show-as / sort pivot | full re-pivot each | **4.9 / 2.8 / 3.6 ms** (engine cache) | full re-pivot each | **6.7 / 5.2 / 2.3 ms** (engine cache) |
| Scroll fps / worst frame | 60 / 16.8 ms | 48.2 / 283 ms¹ | 60 / 16.8 ms | **60 / 16.8 ms** |
| DOM nodes | 313 | 314 | 314 | 314 |

¹ One NDJSON-worker round was noisy on shared CPU (36 fps,
2 long tasks); the other round was 60 fps / 0 long tasks, as in
the previous run of this section. Medians of 2 keep half the
noise — treat that row as ±, not a worker regression.
² Arrow progress fires per record batch; first-event latency is
the Flask simulator building its first 16k-row batch (same
artifact as Arrow first-byte in the full matrix), not decode.

Interaction latency (trigger→rendered): Arrow worker header
sort click **34 ms**, header filter open 34 ms, header filter
apply 266 ms, change-dimension re-pivot 209 ms — same class as
NDJSON worker (55 / 42 / 274 / 208 ms this run; sort reuses
the cached aggregation, filter/dimension changes re-aggregate).
Exactness: PRICE grand total `254,620,836.805` identical on all
four paths.

Honest reading:

- **The worker removes load jank and main-thread memory, not
  load time.** Walls are unchanged (34.8/15.2 s worker vs
  33.6/14.8 s main) because they are Flask-simulator
  generation-bound on shared CPU (see above); what changes is
  where the work happens: main-thread peak heap 469→3.6 MB
  (NDJSON) and 287→3.0 MB (Arrow), retained ~86/109→4.0 MB,
  Arrow's 12 main-thread long tasks gone entirely.
- **Arrow worker is now the best load path measured**: 65 MB
  on the wire, ~15 s generation-bound wall, zero main-thread
  long tasks, 3 MB main-thread peak. Its costs stay where they
  were: columnar retained in the worker is larger (~104 MB,
  int32 codes/decimal128 planes) and progress is batch-granular
  (11 events) vs NDJSON's ~5 ms cadence.
- **Engine cache is the interaction win**: repeat/show-as/sort
  pivots drop from ~200 ms full re-aggregation to 2–7 ms
  round-trips on both formats. Filter/dimension changes still
  re-aggregate (~210–275 ms) — no cache can help a genuinely
  new grouping.
- First pivot round-trip (237 ms) is slightly above main-thread
  compute (~210 ms): postMessage + transfer + engine overhead
  on a small 36×26 result. Noise class on shared CPU, but the
  direction (worker ≠ free) is real for one-shot pivots.
- Limitations: worker heap unmeasured (see method),
  headless-shell, simulated data, localhost, 2 rounds per
  format, same shared-CPU caveats as above. One bench hazard
  found and fixed while measuring: a leftover dev server on
  the bench port silently serves a stale build — check the
  listening PID's start time before trusting a rerun.
