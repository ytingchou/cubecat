# CubeCat Spring Boot example backend

Async extract jobs for the Next.js + Spring Boot + Oracle stack:
one complex SQL (CTE + joins, up to ~4 minutes, no pagination,
~100 columns, `NUMBER(20)` / `NUMBER(20,6)`), streamed as NDJSON
or Arrow IPC.

Design rationale: `docs/backend-spring-boot.md`,
`docs/adr/0003-backend-bulk-extract.md`, and for the k8s
Next.js + BFF topology `docs/arrow-k8s.md` in the repo root.

## Run

```bash
cd examples/spring-boot
mvn spring-boot:run
# or: mvn package && java -jar target/cubecat-spring-boot-example-0.1.0.jar
```

Starts on http://localhost:8080 with an H2 in-memory table simulating
Oracle (`ORDER_LINES`, 24 columns, 50,000 rows by default;
`--cubecat.demo.rows=200000` to change).

## API

```bash
# Submit (202 + jobId). All params optional; null = no filter.
curl -s -X POST localhost:8080/api/queries \
  -H 'Content-Type: application/json' \
  -d '{"monthFrom":"202501","monthTo":"202612","region":"North","minQty":1}'

# Poll status: RUNNING | DONE | FAILED, with rows + elapsedMs
curl -s localhost:8080/api/queries/<jobId>

# Download NDJSON (gzip when the client sends Accept-Encoding: gzip)
curl -s localhost:8080/api/queries/<jobId>/result | head -2

# Download the same extract as an Arrow IPC stream
# (dictionary-encoded dimensions, Decimal128 NUMBER(20)/(20,6),
#  LZ4_FRAME compression by default; ?compress=none to disable)
curl -s localhost:8080/api/queries/<jobId>/arrow -o extract.arrow
curl -s "localhost:8080/api/queries/<jobId>/arrow?compress=none" -o extract-plain.arrow

# Projection pushdown: only these columns (whitelist-validated
# against the extract schema, unknown name -> HTTP 400; subsets are
# cached beside the full result, SQL never re-runs). Load dimensions
# + common measures first, late-fetch the rest and mergeColumns().
curl -s "localhost:8080/api/queries/<jobId>/arrow?columns=REGION,TXN_MONTH,PRICE" -o subset.arrow
curl -s "localhost:8080/api/queries/<jobId>/result?columns=REGION,PRICE" | head -2
```

Compare both formats (bytes, Node parse time, exact-total check)
with the BFF running and the repo built:

```bash
npm run build   # repo root
node examples/spring-boot/arrow-compare.mjs
```

Submitting identical parameters again returns a DONE job instantly
from the parameter-hash result cache (`"cached": true`) — the SQL
does not re-run.

## How it works

- **Async job, bounded executor** (`queryExecutor`, core 2 / max 4 /
  queue 20): a 4-minute query never occupies an HTTP thread, and
  excess submissions queue instead of hammering Oracle.
- **JDBC streaming**: `fetchSize=1000`, cursor rows written straight
  to an NDJSON result file. Heap is O(fetchSize), not O(result).
- **Precision**: `NUMBER(20)` / `NUMBER(20,6)` come back from JDBC as
  `BigDecimal` and are serialized as JSON **strings**, never
  `doubleValue()`. CubeCat parses them exactly via `fieldTypes`.
- **Arrow output** (`/{jobId}/arrow`): dictionary-encoded text
  dimensions, Decimal128 decimals, 65,536-row batches
  (`cubecat.arrow.batch-size`) with LZ4_FRAME IPC compression by
  default (`cubecat.arrow.compression`, per-request
  `?compress=lz4|none`; the other variant is written lazily and
  cached) written by `ArrowExtractWriter`. Dictionaries are collected during the JDBC
  pass and Arrow is written in a second pass over the local result
  file (dictionary encoding needs complete dictionaries before the
  first batch). Needs `--add-opens=java.base/java.nio=ALL-UNNAMED`
  on JDK 21 — set in the spring-boot plugin for `mvn spring-boot:run`;
  add it to the `java -jar` command / container entrypoint too.
- **Parameters** are always `PreparedStatement`-bound.
- **Statement timeout** 300s (`cubecat.query.timeout-seconds`), above
  the 4-minute worst case.
- **CORS** allows `http://localhost:3000` (Next.js dev). In k8s the
  browser reaches the BFF via an ingress path (recommended) or the
  Next.js streaming proxy route — never cluster DNS directly.
  See `docs/arrow-k8s.md`.

## Switching to real Oracle

1. In `pom.xml`: uncomment the `ojdbc11` dependency, remove H2.
2. In `application.yml`: set `spring.datasource.url` to
   `jdbc:oracle:thin:@//host:1521/service`, username/password via
   environment variables, driver `oracle.jdbc.OracleDriver`.
3. Delete `DemoDataInitializer` (or guard it behind a profile).
4. Replace `QueryJobService.EXTRACT_SQL` with the real CTE+join SQL
   and extend `QueryParams` with the real parameter set.
5. Size HikariCP for concurrent jobs (default here: 5), not users.
