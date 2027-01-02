# Flask → mORMot → Oracle 19c bulk extract

Scenario: complex Oracle 19c SQL, no pagination, 200–300 MB result
before gzip, must scroll smoothly in Chrome. Same bulk-extract
architecture as the Spring Boot path (ADR-0003); only the BFF
language and the middle tier change.

```
Browser ── NDJSON+gzip stream ──> Flask BFF ── HTTP NDJSON ──> mORMot ──> Oracle 19c
  Worker/main stream parse          async job + param-hash       REST method
  → columnar (typed arrays)         file cache, ?columns=        running the
  → Canvas virtualized pivot        projection, streaming        complex SQL
                                    gzip generator
```

No tier holds the whole payload: mORMot streams rows, Flask yields
~256 KB gzipped chunks from a generator, the browser parses
incrementally into dictionary-encoded columnar storage, and the
Canvas grid renders O(viewport) DOM. Scrolling smoothness comes
from virtualization + columnar pivot (~100–200 ms at this scale),
not from the payload size.

## Flask streaming rules

- Generator + `Response(stream)`: never `jsonify(rows)` or
  `b"".join(...)` for extracts. Memory is O(chunk).
- Gzip in the generator (`gzip.GzipFile` over a BytesIO, flush per
  chunk) or let nginx/ingress compress; do both and you pay twice.
- gunicorn: `-w 2 --threads 8 --timeout 600` (long extracts must
  outlive the default 30 s worker timeout); behind nginx set
  `proxy_buffering off` or the stream is buffered at the proxy.
- Async job + parameter-hash file cache (example implements it):
  the expensive SQL runs once per parameter set; repeat downloads
  stream the cached `.ndjson.gz` file.
- `?columns=` projection pushdown with a schema whitelist —
  column names never enter SQL, unknown names are HTTP 400.

## mORMot interface notes

- Expose the query as a REST method returning NDJSON (one object
  per line). If mORMot returns a JSON array instead, Flask must
  stream-parse it (ijson) — an array forces whole-payload parsing
  somewhere; NDJSON avoids it everywhere.
- Auth: forward a service token header from Flask
  (`MORMOT_AUTH` in the example); the browser never sees mORMot.
- Type mapping is the correctness-critical part:

| Oracle 19c | JSON on the wire | CubeCat fieldTypes |
| --- | --- | --- |
| VARCHAR2 dimension | string | (dictionary-encoded) |
| `NUMBER(20)` | **string** | `{type:"decimal",precision:20,scale:0}` |
| `NUMBER(20,6)` | **string**, 6 decimals | `{type:"decimal",precision:20,scale:6}` |
| NUMBER integer | number | `{type:"number"}` |
| DATE | ISO string | string dimension / grouping |

  NUMBER through a JSON float silently loses precision beyond
  2^53 — mORMot must serialize NUMBER as string (or use the Arrow
  path with Decimal128). Declaring decimal/number fieldTypes on
  the frontend also matters for memory: undeclared decimal-string
  columns dictionary-encode every distinct value.

## Measured (2027-01-02, local simulator, Node parse)

Flask simulator, 170,000 rows × 102 columns:

| | value |
| --- | ---: |
| NDJSON before gzip | 352.9 MB |
| gzipped on the wire | 71.7 MB |
| Flask stream time | 31 s (Python row generation bound; real mORMot/Oracle differs) |
| Flask RSS during stream | ~33 MB |
| Frontend stream parse+encode (Node) | 16.2 s |
| Columnar retained | 81.2 MB (declared types) |
| Pivot (Price/Cost outer, subtotals) | ~120–200 ms |
| JS heap after parse (Node) | 52 MB |

Exactness check: PRICE grand total over 20,000 rows —
Python `Decimal` 29,941,910.330000 = CubeCat `exactText`
29,941,910.33. Job/projection/400-on-unknown-column and the
optional Arrow 501 (pyarrow absent) were exercised live.

Honest reading: at 200–300 MB pre-gzip, parse+encode (~16 s Node)
is the user-visible cost, paid once per extract, ideally in a
Worker with progress; after that, pivot and scroll are fast.
Projection (`?columns=`) and the job cache are the levers that
avoid paying it repeatedly. Arrow+LZ4 (optional pyarrow) cuts
both wire bytes and parse where the backend can produce it.

## Not verified

Real mORMot server, real Oracle 19c type mapping, and a real
300 MB Chrome run (Node + simulator numbers above; the
`/flask-bench` page runs the same flow in Chrome against a local
Flask, with a labeled local-simulation fallback).
