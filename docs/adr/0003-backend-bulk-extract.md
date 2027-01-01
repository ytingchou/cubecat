# ADR-0003: Backend is a bulk extract, not a paginated API

Status: accepted (2027-01-01), based on the real backend constraints.

## Reality

- The backend executes one complex Oracle SQL (CTE + joins). It can be
  changed, but it takes very many parameters.
- Execution can take up to ~4 minutes. There is no pagination.
- Response is JSON with gzip. Typical result ~100 columns (the
  big-data demo mirrors this); worst case JSON is ~100 MB, and a
  gzip-50 MB response implies ~250 MB of JSON / ~170k rows × 100 cols
  (measured gzip ratio ≈ 5x on simulated Oracle rows).
- Numeric columns are Oracle `NUMBER(20)` / `NUMBER(20,6)`.

## Consequences

1. **No lazy loading.** The client must ingest the whole result once,
   convert to columnar, and do all pivot/filter/sort locally. This is
   CubeCat's core design (ADR-0002), not a workaround.
2. **Never `response.json()`.** At 100–250 MB it blocks the main
   thread for seconds and peaks at 3–5x payload heap — the tab-crash
   path. Ingest is streaming (`tableFromJsonStream`): rows are
   extracted and dictionary-encoded as bytes arrive; peak memory is
   the columnar result (~54 MB per 100k rows × 100 cols in the demo
   schema) plus one chunk. Measured stream throughput ≈ 19 MB/s of
   JSON text in Node; a gzip-50 MB response is ~13 s of parse+encode
   after download, so it belongs in a Worker with progress.
3. **4-minute queries cannot be synchronous HTTP.** Gateways time out
   first, and parameter-heavy expensive queries must not be re-run per
   user action. The backend contract to negotiate, in priority order:
   1. **Async job**: submit → job id → poll → download result.
   2. **Server-side result cache** keyed by parameter hash; identical
      parameters return the cached extract instead of re-running SQL.
   3. **Decimal as string**: `NUMBER(20,6)` sent as JSON number has
      already lost precision (Float64). Send as string, or move to a
      typed columnar format.
   4. **Format**: NDJSON (streamable, same size), CSV (smaller), or
      Arrow IPC (smallest, near zero-copy, typed). Any of these beats
      a JSON array; NDJSON is the smallest change.
4. **Query sharding is not viable** at 4 min/query (24 monthly shards
   = 96 min and an Oracle thundering herd). One extract + local
   pivot + OPFS cache (serve cached extract instantly, refresh in
   background) is the shape that fits.
5. **Aggregation pushdown is a product choice**: if users only view
   monthly totals, `GROUP BY` in Oracle shrinks the extract 100x.
   Local pivot earns its keep when users drag dimensions freely.

## Client rules

- Parse in a Worker, report progress (rows/bytes), allow cancel.
- Cache the extract in OPFS keyed by parameter hash; show data age.
- Declare decimal fields via `fieldTypes` so precision is exact.
- Treat a re-query as expensive: confirm before discarding a cached
  extract, never auto-refetch on dimension changes.
