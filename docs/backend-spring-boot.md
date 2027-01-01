# Backend reference: Next.js + Spring Boot + Oracle

The real stack: Next.js frontend, Spring Boot service connecting
directly to Oracle. Everything in ADR-0003 is therefore an internal
decision, not a negotiation. This is the shape that fits a complex
CTE+join query (up to ~4 min), ~100 columns, worst-case ~100 MB JSON
(gzip-50 MB ≈ 250 MB JSON ≈ 170k rows).

## Architecture

```
Browser (Next.js client)
  │  POST /api/queries {params}        → {jobId}
  │  GET  /api/queries/{jobId}         → {status: RUNNING|DONE|FAILED}
  │  GET  /api/queries/{jobId}/result  → streamed NDJSON/Arrow (gzip)
  ▼
Spring Boot ── JDBC (fetchSize streaming) ── Oracle
  └─ job executor + result cache (param hash → result file)
```

Rules:

- **Next.js never relays the payload.** No Route Handler / Server
  Action fetching 50 MB. Browser fetches Spring Boot directly (CORS),
  or a rewrite that streams. Next.js owns UI + session only.
- **No pagination, but streaming everywhere.** JDBC cursor →
  `StreamingResponseBody` → browser `ReadableStream` →
  `tableFromJsonStream`. Peak memory on both sides is O(chunk).
- **Async job, not a 4-minute HTTP request.** Threads/connections are
  not held by waiting clients; gateway timeouts stop mattering.
- **Result cache keyed by parameter hash.** Many parameters + 4-min
  SQL means identical parameter sets must never re-run. Cache the
  result file (disk/object storage) with a TTL and show data age in UI.

## Format decision

| Format | gzip-50 MB scenario | Decimal | Effort |
| --- | --- | --- | --- |
| JSON array | ~50 MB, stream-parse on client | lost unless strings | zero (current) |
| NDJSON | similar size, trivially streamable both sides | string fields exact | small |
| CSV | ~30–50% smaller | text exact | small |
| Arrow IPC | ~5–15 MB, typed, near zero-copy client | Decimal128 native | medium (arrow-java) |

For the k8s topology (Next.js frontend, Spring Boot BFF behind
cluster DNS) and the Arrow endpoint, see `docs/arrow-k8s.md`.

Recommendation: **NDJSON now** (one `ObjectMapper` line per row,
decimal columns serialized as strings), **Arrow later** if payload
stays at the worst case. CubeCat ingests both today
(`tableFromJsonStream`, `@cubecat/arrow`).

Oracle `NUMBER(20,6)` maps to `BigDecimal` via JDBC — serialize it as
a JSON string, never `doubleValue()`. `NUMBER(20)` IDs likewise.

## Spring Boot skeleton

```java
@RestController
@RequestMapping("/api/queries")
class QueryController {
  private final QueryJobService jobs;

  @PostMapping
  ResponseEntity<JobRef> submit(@RequestBody QueryParams params) {
    return ResponseEntity.accepted().body(jobs.submit(params));
  }

  @GetMapping("/{jobId}")
  JobStatus status(@PathVariable String jobId) { return jobs.status(jobId); }

  @GetMapping(value = "/{jobId}/result", produces = "application/x-ndjson")
  StreamingResponseBody result(@PathVariable String jobId) {
    Path file = jobs.resultFile(jobId);          // completed job only
    return out -> Files.copy(file, out);          // gzip via servlet filter
  }
}
```

Job execution streams the cursor to the result file — the full result
never exists in heap:

```java
@Async("queryExecutor")  // bounded pool: protect Oracle + HikariCP
public void run(String jobId, QueryParams params) {
  String hash = sha256(canonicalJson(params));
  Path cached = cache.lookup(hash);
  if (cached != null) { jobs.complete(jobId, cached); return; }

  Path tmp = Files.createTempFile("extract-", ".ndjson");
  try (Connection conn = dataSource.getConnection();
       PreparedStatement ps = conn.prepareStatement(COMPLEX_SQL)) {
    ps.setFetchSize(1000);              // Oracle cursor batching
    bindParams(ps, params);             // many params: bind, never concat
    try (ResultSet rs = ps.executeQuery();
         BufferedWriter w = Files.newBufferedWriter(tmp)) {
      ResultSetMetaData md = rs.getMetaData();
      while (rs.next()) {
        w.write(toNdjsonLine(rs, md));  // BigDecimal → string
        w.newLine();
      }
    }
  }
  jobs.complete(jobId, cache.store(hash, tmp));
}
```

Operational notes:

- **HikariCP**: size the pool for concurrent jobs, not users; a
  4-minute query holds one connection. `maximum-pool-size` small
  (e.g. 5–10) + bounded job executor queue = backpressure instead of
  an Oracle thundering herd.
- **Statement timeout**: set above the 4-min worst case explicitly
  (`ps.setQueryTimeout`), and a job-level watchdog that marks FAILED
  instead of hanging forever.
- **Gzip**: `server.compression.enabled=true` with
  `application/x-ndjson` in mime types — or pre-gzip the cached file
  once and serve `Content-Encoding: gzip` (better: cache hits skip
  recompression).
- **Cancellation**: client disconnect or explicit cancel should call
  `ps.cancel()`; a 4-min query nobody wants is pure Oracle load.
- **Auth**: Next.js session → short-lived JWT for Spring Boot; the
  browser calls Spring Boot directly with it.

## Client side (CubeCat)

```ts
const { jobId } = await submitQuery(params);
await pollUntilDone(jobId, onProgress);           // status + elapsed
const res = await fetch(`/api/queries/${jobId}/result`, { headers });
const table = await tableFromJsonStream(res.body, {
  fieldTypes: { PRICE: { type: "decimal", precision: 20, scale: 6 } },
  onProgress: ({ rows }) => setProgress(rows),
});
// Cache in OPFS keyed by param hash; dimension changes never refetch.
```

Run ingest in a Worker (CubeCat worker protocol) so a 13-second
parse of a worst-case extract never freezes the grid.
