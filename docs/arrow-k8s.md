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
GET  /api/queries/{jobId}/arrow   → Arrow IPC stream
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

Batches of 8,192 rows via `ArrowStreamWriter`; vectors are
off-heap (`RootAllocator`), reused per batch, so BFF memory is
O(batch), not O(result).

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
  not just `-Xmx`. A batch of 8,192 × ~100 columns is a few MB;
  concurrent jobs multiply it.
- No gzip on the Arrow endpoint: Arrow is already binary
  columnar. (Arrow IPC supports LZ4 frame compression if the
  network is the bottleneck; measure first.)
- Result cache stores `.ndjson` and `.arrow` side by side keyed
  by parameter hash; serve from PVC/object storage with a TTL and
  show data age in the UI. Production may write only the format
  it serves.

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

`fromArrowIPC` adopts dictionary/numeric buffers zero-copy when
the table is single-batch with no nulls; multi-batch streams
(the BFF writes 8,192-row batches) fall back to builder
conversion, with Decimal128 columns declared as CubeCat decimals
so `NUMBER(20,6)` sums stay exact (`exactText`).

## Measured comparison (2027-01-02, Node, local H2 demo)

Region=North extract, 6,373 rows × 26 columns, via
`examples/spring-boot/arrow-compare.mjs`:

| | bytes | frontend parse |
| --- | ---: | ---: |
| NDJSON | 3,896,884 | ~162 ms |
| NDJSON + gzip | 528,867 | (gunzip + above) |
| Arrow IPC stream | 1,586,040 | ~163 ms |

Exact `PRICE` grand total identical in both formats
(117,206,480.441562). Honest reading: at this shape Arrow is
**larger than gzipped NDJSON** (Int32 dictionary codes +
Decimal128 at 16 bytes/value, uncompressed) and parse time is
**at parity**, because the multi-batch fallback converts row by
row. Arrow's wins here are typed/exact transport and no JSON
string escaping; size/parse wins need LZ4 frame compression
and/or single-batch zero-copy adoption (larger BFF batches) —
measure with your real column mix before choosing. The
300 MB-class win remains avoiding JSON parse of the full
payload in the browser main thread (Worker + streaming either
way).

## Not verified here

Real Oracle (ojdbc type mapping), a real k8s ingress, and
browser Worker fetch of the Arrow endpoint. The example runs on
H2 simulating Oracle types; the numbers above are local.
