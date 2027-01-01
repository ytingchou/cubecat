# Language evaluation: TS vs Rust/WASM vs Go vs AssemblyScript (2027-01-02)

## Prototype evidence (measured, this machine, Node 24)
Rust extern-C WASM kernel (no wasm-bindgen), same shape as bench
(1M rows, 80 row groups x 12 col groups, 2 measures + count, totals):
- .wasm size: 14,970 bytes (opt-level 3, LTO, strip, panic=abort)
- WASM kernel only: 7.7 ms median (7 runs)
- JS equivalent kernel: 12.0 ms median -> kernel 1.56x faster
- WASM alloc + copy-in (16 MB) + kernel + copy-out: 41.8 ms
  -> transfer dominates; per-call copying makes WASM 3.5x SLOWER
  than JS unless data is WASM-resident.
- Results identical (grand total 5,001,356,768, count 1,000,000).

Context: full TS pivot() median ~137 ms includes grouping
(buildGroups), show-as, ordering, materialization. The raw
aggregation loop is only ~12 ms of it. Even a resident-data WASM
kernel saves at most ~5-30 ms of 137 ms (4-22%), not 10x.
The bottleneck found earlier stands: parsing/ingest, not kernel.

## Options
### (a) Full Rust/WASM rewrite
- Pros: memory safety, predictable perf, single native-speed core,
  exact decimal via i128 natively.
- Cons: reimplement ~4,500 lines of core (decimal, 13 show-as,
  custom agg callbacks, streaming CSV/JSON parsers, XLSX/HTML/XML
  export, engine cache, diagnostics) — weeks of work, high
  regression risk; contributor pool shrinks (TS/React devs >>>
  Rust+WASM devs) against the open-source goal; AI-agent
  maintainability worse (borrow checker iterations, wasm glue);
  Next.js SSR needs async WASM init + bundler config per consumer;
  debugging across boundary is painful; custom aggregators are JS
  callbacks — every call crosses the boundary.
- Verdict: not justified by 1.56x kernel / negative with transfer.

### (b) Hybrid: WASM hot paths, TS rest
- Only viable with WASM-resident data: table lives in WASM memory,
  ingest writes directly there, pivot reads there, only the small
  result matrix crosses back. That is a redesign of storage +
  builder + parsers, not a kernel swap.
- Candidate if profiling later shows parse-bound at 300 MB:
  CSV/NDJSON parser in Rust writing columnar chunks.
- Cost: dual toolchain in CI, wasm-pack or hand glue, bundle
  +15-200 KB, consumer bundler friction (Next.js wasm config).
- wasm-pack/wasm-bindgen: ergonomic, bigger glue (~30-60 KB JS),
  extra build dependency. Hand extern-C: 15 KB wasm, tiny glue,
  we own memory management (alloc/free discipline, leaks).

### (c) Stay TypeScript (chosen)
- Refactor + targeted optimization delivered: ingest 1.75x,
  pivot 1.26x, CSV 1.20x, columnar memory 0.65x (see BENCHMARKS).
- Zero consumer friction: npm, Next.js SSR, React, tree-shaking.
- Go/WASM: 2 MB+ binaries, GC pauses — rejected without prototype
  (known size disadvantage, no upside over Rust).
- AssemblyScript: TS-like syntax but subset language, smaller
  ecosystem, still WASM transfer problem — no advantage over TS
  for this codebase.

## Decision
(c) now; revisit (b) only for the parser if real 300 MB payloads
prove parse-bound in Chrome, with resident-data design and a
measured prototype first. Kernel WASM alone is a measured dead end.
