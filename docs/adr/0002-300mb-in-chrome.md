# ADR-0002: 300 MB datasets in Chrome, native-Excel feel

Status: accepted (v0.2 implements steps 1–6; step 7 is roadmap M3)

## Requirement

A ~300 MB dataset (roughly 3–5M rows × 10–15 columns as CSV) must pivot,
drag, scroll, and edit in Chrome like native Excel / DevExpress VCL,
with low memory. Chrome is the primary target; other browsers degrade
gracefully.

## Why naive approaches fail

- Row objects: 3M rows × 12 fields ≈ >1 GB heap, GC pauses, tab crash.
- Main-thread aggregation: every field drag freezes scroll for seconds.
- DOM-per-cell rendering: layout thrash; scroll dies at ~10k cells.

## Decision: five layers

1. **Columnar retained storage (done).** Dictionary-encoded dimensions,
   cardinality-adaptive code width (Uint8/16/32), Float64 measures, null
   sentinel. Measured: 22 MB retained per 1M rows × 6 cols; a 300 MB CSV
   lands roughly in the 60–120 MB range depending on cardinality.
2. **One-pass typed-array kernel (done).** Cells + totals together,
   inlined sum/count/avg fast path, composite integer group keys.
   Measured: ~160 ms per 1M rows × 3 measures.
3. **Worker isolation (done).** `@cubecat/core/worker`: aggregation off
   the main thread; table/result buffers move via transferables
   (zero-copy). Dragging fields never blocks scroll.
4. **Virtualized rendering (done).** DOM ∝ viewport. Excel keyboard,
   selection, TSV copy, type-to-edit.
5. **Streaming ingest (done, v0.2).** Parse CSV/Arrow in the worker in chunks
   straight into columnar buffers; source file held in OPFS, never as
   one giant string/ArrayBuffer on the heap. Arrow IPC is the preferred
   wire format (already columnar — near zero-copy).
6. **Canvas renderer (done, v0.2).** For extreme result sizes, paint cells to
   canvas (OffscreenCanvas in worker) with a thin DOM overlay for
   selection/editor/accessibility. DOM virtualization is already smooth;
   canvas removes the last layout cost.
7. **Incremental re-aggregation (M3).** Cache per-dimension group ids and
   partial aggregates so dragging one field recomputes only what changed
   (DevExpress does this natively). Optional WASM kernel behind the same
   PivotSpec if profiling demands it — spec stays stable either way.

## Budgets (acceptance criteria)

- Retained memory ≤ 35% of source CSV size for typical BI data.
- Field-drag → updated grid ≤ 300 ms at 3M rows (worker, warm).
- Scroll: 60 fps, zero long tasks > 50 ms on the main thread.
- Ingest: first pivot visible before full parse completes (streaming).

## Consequences

- Core stays dependency-free; Arrow/CSV parsers live in optional
  adapter packages so the kernel never bloats.
- Chrome-first APIs (OPFS, OffscreenCanvas, SharedArrayBuffer where
  COOP/COEP allows) sit behind capability checks with fallbacks.
