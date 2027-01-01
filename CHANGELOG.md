# Changelog

## Unreleased

## 0.2.0 — 2027-01-01

- Streaming ingest: resumable chunk CSV parser (`parseCsvStream`) feeding
  an incremental columnar `TableBuilder`; numeric type inference; progress
  callbacks. 1M-row CSV parse+encode ≈ 2.1 s in bench (incl. generation).
- Worker `loadCsv(file, onProgress)`: parse 300 MB files off-main-thread.
- OPFS helpers: `saveToOpfs` / `openFromOpfs` / `listOpfsFiles` /
  `deleteFromOpfs` with capability checks.
- `@cubecat/arrow`: Arrow table + IPC stream adapter.
- `CanvasPivotGrid`: sticky-canvas viewport renderer, O(1) DOM nodes,
  Excel keyboard/selection/TSV copy/type-to-edit parity with DOM grid.

## 0.1.0 — 2027-01-01

- `@cubecat/core`: columnar table (adaptive dictionary codes), one-pass
  pivot kernel (sum/count/countDistinct/avg/min/max/median/stddev/
  variance/first/last), show-as transforms, filters, Top N, measure
  sorting, spec validation with agent-actionable diagnostics, worker
  protocol with zero-copy buffer transfer.
- `@cubecat/react`: virtualized PivotGrid (Excel keyboard, selection,
  TSV copy, type-to-edit) and drag-and-drop PivotDesigner.
- `@cubecat/next`: Next.js App Router adapter.
