# API freeze review (pre-1.0, 2027-01-01)

## Verdict
PivotSpec v1 is freeze-ready: JSON-serializable, schema-validated,
additive-only evolution so far (every feature since v0.1 was a new
optional field). Package APIs need the fixes below before 1.0.

## Fixed in this review
- `PivotOptions` was not exported from @cubecat/core (custom
  aggregators were untypeable for consumers). Now exported.

## Resolved 2027-01-01 (all items implemented/documented)

## Original findings
1. **conditionalFormat inconsistency**: CanvasPivotGrid accepts
   "iconSet", DOM PivotGrid does not. Either implement iconSet in
   DOM or document canvas-only. Recommendation: implement in DOM
   (cheap) for a uniform prop surface.
2. **onCellEdit value type**: number-only. Select editors with
   string values and date editors need `number | string`; widening
   later breaks typed handlers. Decide now.
3. **PivotResult.rowKeys grand-total row**: rowKeys has no entry
   for the grand-total row (rowKinds marks it); columnKeys similar
   asymmetries. Document as contract or normalize before freeze.
   Recommendation: document + keep (changing breaks renderers).
4. **Naming**: tableFromJsonStream vs parseCsvStream — pick one
   verb family. Recommendation: keep both, add aliases
   parseJsonStream/parseNdjsonStream before freeze, deprecate none.
5. **PivotEngine cache**: unbounded; add maxEntries option before
   freeze so the option shape is stable.
6. **Worker protocol**: loadCsv/loadJson/loadUrl return rowCount
   only; consumers may want the table back on main thread.
   Recommendation: document worker-resident model as the contract.
7. **valuesPosition "rows"**: result.columnKeys/measureNames
   semantics differ from inner/outer; document in API.md.
8. **Exact-text contract**: exactText only for decimal sum +
   showAs=value; other transforms silently fall back to Float64.
   Document loudly (done in migration guide; add to API.md).

## Stable / freeze as-is
- PivotSpec version:1 + JSON Schema + CC0xx diagnostics
- ColumnarTable / TableBuilder / streaming ingest signatures
- Aggregator/ShowAs/FilterOp string unions (additive)
- React component names + props (additive optional props)
- @cubecat/next re-export surface
- Arrow adapter options { zeroCopy }

## Deprecation policy for 1.0
Semver strict: breaking changes only in majors; PivotSpec breaking
changes bump spec version and keep a v1 reader for one major.
