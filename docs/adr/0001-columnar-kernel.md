# ADR-0001: Columnar kernel + declarative PivotSpec

Status: accepted

## Context

CubeCat replaces AG Grid Enterprise pivot and targets DevExpress VCL
cxPivotGrid performance in the browser. It was born from a Delphi→web
migration (Pythia) that needed a pivot target not locked to a commercial
license.

## Decision

- One JSON-serializable, versioned **PivotSpec** describes *what* to
  compute. Renderers and code generators are interchangeable consumers.
- Storage is **columnar**: dictionary-encoded dimensions + Float64
  measures in typed arrays. No row objects in hot paths.
- Aggregation is **one pass**, computing cells and all totals together;
  show-as transforms are composable post-operators, not a fixed menu.
- Validation returns **stable diagnostic codes with hints** so AI agents
  can generate and self-repair specs.

## Consequences

- New frameworks need only a renderer, not a new engine.
- Delphi/Excel migrations emit PivotSpec; the spec is the migration
  contract and can be diffed, versioned, and tested.
- Kernel optimizations (worker, WASM, incremental) never change the API.
