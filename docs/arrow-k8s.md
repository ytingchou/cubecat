# Arrow end-to-end on Kubernetes: Next.js + Spring Boot BFF

The deployment shape: Next.js frontend service, Spring Boot BFF
behind cluster-internal DNS, Oracle behind the BFF. The browser
cannot resolve `*.svc.cluster.local`, so the extract payload
(Arrow IPC stream) reaches it one of two ways.

## Architecture

```
                        ┌──────────── Kubernetes cluster ────────────┐
Browser ──HTTPS──> Ingress ──/──────────────> Next.js (UI + session) │
                   │       └─/api/bff/*─────> Spring Boot BFF        │
                   │                            │  JDBC cursor       │
                   │                            ▼                    │
                   │                          Oracle                 │
                   └─ (path B only: /api/bff/* → Next.js route       │
                       handler → http://bff-svc:8080 streaming)      │
                        └────────────────────────────────────────────┘
```

Job flow is unchanged from ADR-0003 (async job, parameter-hash
result cache); only the result format changes:

```
POST /api/queries {params}        → {jobId}
GET  /api/queries/{jobId}         → {status, rows, cached}
GET  /api/queries/{jobId}/result  → NDJSON (gzip)
GET  /api/queries/{jobId}/arrow?compress=lz4|none
                                  → Arrow IPC stream (default lz4)
     both downloads accept ?columns=A,B,C (projection pushdown)
     content-type: application/vnd.apache.arrow.stream
```

## Path A vs path B

| | A. Ingress → BFF (recommended) | B. Next.js streaming proxy |
| --- | --- | --- |
| Hops | browser → ingress → BFF | browser → ingress → Next → BFF |
| Next.js pod load | none for payload | streams bytes; CPU/network per download |
| BFF exposure | needs an ingress path + auth at ingress/BFF | BFF stays cluster-internal only |
| Code | ingress rule | `examples/nextjs/app/api/bff/[...path]/route.ts` |

Path B exists for clusters where the BFF must not be ingress-exposed.
Its one rule: return `upstream.body` (ReadableStream) directly.
`await upstream.arrayBuffer()` buffers the whole extract in the
Next.js pod — the exact failure mode bulk extract avoids. The
example route forwards `authorization`/`cookie`, passes
`content-type: application/vnd.apache.arrow.stream` through, and
reads the BFF address from `BFF_BASE_URL`
(default `http://bff-svc:8080`, i.e. cluster DNS shape).

## BFF: writing Arrow

`examples/spring-boot` (`ArrowExtractWriter`) maps Oracle types:

| Oracle | Arrow |
| --- | --- |
| VARCHAR dimension | Dictionary-encoded Utf8 (Int32 codes) |
| `NUMBER(20)` | Decimal128(20, 0) |
| `NUMBER(20,6)` | Decimal128(20, 6) — exact, no JSON-string detour |
| INT | Int32 |
| DATE | DateDay |

Batches of 65,536 rows (`cubecat.arrow.batch-size`) via
`ArrowStreamWriter`; vectors are off-heap (`RootAllocator`), reused
per batch, so BFF memory is O(batch), not O(result). The large
default batch keeps most extracts in a single record batch — the
frontend's zero-copy adoption path.

Dictionary caveat, honestly: dictionary-encoded columns need the
complete dictionary before the first record batch
(arrow-java emits each dictionary once), but dimension values are
only known after scanning the result. The example therefore
collects dictionaries during the JDBC pass (which writes the
NDJSON result file) and writes Arrow in a second pass over that
local file — no second SQL run. Production alternatives:
pre-known dictionaries from reference tables (one JDBC → Arrow
pass), or plain Utf8 vectors streamed directly from the cursor.

Operational settings:

- JDK 21 needs `--add-opens=java.base/java.nio=ALL-UNNAMED`
  (already in the example's spring-boot plugin `jvmArguments`;
  add it to the container entrypoint when running the jar).
- Arrow vectors are direct (off-heap) memory: set
  `-XX:MaxDirectMemorySize` and count it in the pod memory limit,
  not just `-Xmx`. A batch of 65,536 × ~100 columns is tens of MB;
  concurrent jobs multiply it. Lower `cubecat.arrow.batch-size`
  if pod memory is tight — the frontend handles multi-batch.
- Compression is Arrow IPC LZ4_FRAME by default
  (`cubecat.arrow.compression: lz4`, per-request
  `?compress=lz4|none`), via `arrow-compression`'s
  `CommonsCompressionFactory`. No gzip layer on top.
- Result cache stores `.ndjson` plus `.arrow` / `.arrow.lz4`
  variants keyed by parameter hash; the non-default variant is
  written lazily on first request. Serve from PVC/object storage
  with a TTL and show data age in the UI.

## Ingress

- Disable response buffering for the BFF path (nginx:
  `proxy_buffering off`), or chunks pile up in the ingress.
- Timeouts must cover the download, not the query — the async job
  pattern already keeps the ~4-minute SQL out of HTTP requests.
  `proxy_read_timeout` sized for a slow client pulling 100 MB.
- Auth: same JWT cookie/header the Next.js app uses; the BFF
  validates it itself on path A (ingress is not an auth boundary).

## Frontend: reading Arrow

```ts
import { fromArrowIPC } from "@cubecat/arrow";
import { pivot } from "@cubecat/core";

// In a Web Worker: fetch streams straight into the IPC reader.
const response = await fetch(`/api/bff/queries/${jobId}/arrow`);
const table = await fromArrowIPC(response.body!);
const result = pivot(table, spec);
```

`fromArrowIPC` adopts single-batch dictionary/numeric buffers
zero-copy. Multi-batch streams stay on typed arrays: dictionary
columns unify dictionaries across batches and remap codes,
Float64/Int32/Decimal128/Int64/Date/Bool columns concatenate or
word-shuffle buffers — no per-row objects and no decimal string
round-trip, so `NUMBER(20,6)` sums stay exact (`exactText`).
LZ4_FRAME streams decode out of the box: apache-arrow JS ships the
compression registry but no codec, so `@cubecat/arrow` registers a
checksum-verified LZ4 frame decoder unless the host already has one.

## Measured comparison (2027-01-02, Node, local H2 demo)

Region=North extract, 6,373 rows × 26 columns, via
`examples/spring-boot/arrow-compare.mjs`. Parse = median of 5,
two runs on a shared CPU (absolute ms ±30%, ratios are the signal):

| | bytes | frontend parse |
| --- | ---: | ---: |
| NDJSON | 3,896,884 | ~230–300 ms |
| NDJSON + gzip | 528,867 | ~240–250 ms (incl. gunzip) |
| Arrow IPC stream | 1,586,040 | ~6–18 ms |
| Arrow IPC + LZ4_FRAME | **442,992** | ~17–21 ms |

Exact `PRICE` grand total identical in all formats
(117,206,480.441562).

What changed since the first measurement (Arrow 1,586,040 bytes /
~163 ms, larger than gzipped NDJSON and parse at parity):

- **LZ4_FRAME** makes Arrow the smallest payload: 442,992 bytes,
  16% under NDJSON+gzip, at ~10 ms extra decode over plain Arrow.
- **Typed-array conversion for every BFF column type** (dictionary
  unification, Decimal128 word-shuffle, Int64/Date/Bool paths)
  removed the row-by-row builder fallback that a single
  unsupported column used to trigger for the whole table. Arrow
  parse dropped from ~163 ms to ~6–18 ms — an order of magnitude
  under NDJSON parse on the same shape.
- **65,536-row batches** (was 8,192) keep this extract in one
  record batch. When batches do split, the multi-batch path
  measured 175.6 ms vs 2,690.8 ms for builder conversion on a
  synthetic 16-batch × 6,373-row table (101,968 rows, Node).

Honest reading: plain Arrow is still larger than gzipped NDJSON —
ship LZ4. Parse-wise Arrow now wins decisively because conversion
is memcpy-shaped, not per-cell. The 300 MB-class win remains
avoiding JSON parse of the full payload in the browser main thread
(Worker + streaming either way).

## Projection pushdown (column-level fetch)

A 100-column extract rarely pivots all 100 columns at once. Both
download endpoints accept `?columns=REGION,TXN_MONTH,PRICE`:

- Names are whitelist-validated against the extract's own schema
  (ResultSetMetaData labels) — never concatenated into SQL; unknown
  names get HTTP 400. The expensive SQL does not re-run: subsets are
  written lazily from the cached result file and cached beside it
  (`.cols-<hash>.ndjson` / `.cols-<hash>.arrow.lz4`).
- Response header `X-Columns` lists what was actually sent.
- Frontend flow: load dimensions + common measures first, declare
  the full schema with `table.withKnownFields(allFields)`, and when
  the user drags in an unloaded field, fetch just that column chunk
  (`?columns=PROFIT`) and `table.mergeColumns(chunk)` — row-aligned,
  no full refetch. A spec referencing a known-but-unloaded field
  fails validation with diagnostic **CC032** (hint includes the
  fetch), distinct from CC010 unknown field, so hosts and AI agents
  fetch-and-merge instead of "fixing" the spec.

Measured (2027-01-02, Node, synthetic 100,000 rows × 100 columns:
24 text dims + month + 35 ints + 40 NUMBER(20,6) decimal strings,
NDJSON uncompressed, parse median of 3):

| | bytes | parse | columnar |
| --- | ---: | ---: | ---: |
| Full 100 cols | 206,055,254 | ~7,736 ms | 60.77 MB |
| Subset 10 cols | 20,770,434 | ~634 ms | 5.39 MB |
| Late chunk 1 col | 2,688,580 | ~125 ms | 0.76 MB |

Subset load is ~10x fewer bytes, ~12x faster parse, ~11x less
retained memory; the late chunk then merges and pivots with exact
decimal totals. BFF demo check (2,517 rows): subset
`REGION,PRICE` NDJSON 104,610 B vs full 1,536,858 B; Arrow+LZ4
17,232 B vs 192,872 B; unknown column → HTTP 400.

## Not verified here

Real Oracle (ojdbc type mapping), a real k8s ingress, browser
Worker fetch of the Arrow endpoint, and OPFS rollup persistence in
real Chrome. The example runs on H2 simulating Oracle types; the
numbers above are local Node, not Chrome.
