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
