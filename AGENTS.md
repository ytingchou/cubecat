# AGENTS.md — instructions for AI coding agents

CubeCat is AI-agent native: this file, `llms.txt`, the JSON Schema, and
diagnostic hints exist so an agent can contribute correctly on the first try.

## Commands (deterministic, no interactive prompts)

```bash
npm install          # workspace install
npm run build        # tsc project references: core → react → next
npm test             # vitest, must stay green
npm run bench        # deterministic benchmark (seeded PRNG)
npm run verify       # build + test + bench — run before every PR
```

## Architecture invariants (do not break)

1. `@cubecat/core` has **zero runtime dependencies** and is SSR-safe
   (no `window`/`document` at module scope).
2. **No row objects in hot paths.** Data lives in typed arrays:
   dictionary codes (Uint8/16/32 by cardinality) + Float64 measures.
   Any change that allocates per row in `pivot()` needs a benchmark delta
   in the PR description.
3. **PivotSpec is the public contract.** It must stay JSON-serializable
   and versioned. Breaking changes bump `version` and update
   `schemas/pivot-spec.schema.json` + `validate.ts` diagnostics together.
4. Empty intersections are `NaN` (Excel blank), never `0`.
5. Diagnostics use stable codes (`CC0xx`) with actionable `hint`s —
   agents self-repair from these; never make messages vaguer.
6. React rendering stays virtualized: DOM nodes ∝ viewport, not data.
7. **Engine/worker must not defeat the kernel's sparse/reduction
   path.** Cached bases strip topN/summaryFilter; if materializing
   a base exceeds `maxResultBytes` (CC033) but the spec can shrink
   rows, fall back to direct `pivot()` so reduction runs on sparse
   state first. Same spec + same budgets ⇒ same outcome on
   pivot() / PivotEngine / worker (differential-tested).
8. **Every result-matrix allocation goes through `budget.ts`**
   (`allocateResultCells` / `allocateResultExactText` /
   `copyResultCells`). Any new post-processing that rebuilds a
   matrix (subtotal merge, calculated fields, transpose, …) must
   use it; raw `new Float64Array` in kernel/pivot/engine/post
   fails the grep gate (`test/budget-gate.test.ts`) unless marked
   `budget-exempt:` with the bounding budget named. The final
   returned PivotResult must fit `maxResultBytes`, always.
9. **New PivotSpec fields enter the differential matrix** in the
   same change: representative specs, seeded random specs, and
   the small-budget memory-limit matrix (pivot/engine/worker).
10. **Caches never precompute unrequested work (lazy principle).**
    Subtotal level bases compute on first read, not at cache-entry
    creation; a spec that reads no level pays for none.

## Where things live

- `packages/core/src/table.ts` — columnar storage + memory accounting
- `packages/core/src/pivot.ts` — aggregation kernel (fast path + generic)
- `packages/core/src/validate.ts` — spec diagnostics
- `packages/core/src/worker.ts` — worker protocol + client
- `packages/react/src/PivotGrid.tsx` — virtualized grid, Excel keyboard
- `packages/react/src/PivotDesigner.tsx` — drag-and-drop field designer
- `docs/adr/` — architecture decisions; read before proposing redesigns
- `docs/ROADMAP.md` — Excel/DevExpress parity matrix; pick tasks here

## Good first tasks for agents

- Add an aggregator or show-as operator (kernel + validate + schema + test).
- Add a filter operator.
- Benchmark a change and report before/after in the PR.
- Improve designer UX (keyboard-accessible field placement).

## Style

TypeScript strict + `noUncheckedIndexedAccess`. Prefer small pure
functions. Comment *why*, especially performance trade-offs. Tests use
vitest; every kernel change needs a correctness test, every perf claim
needs `npm run bench` output.
