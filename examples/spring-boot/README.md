# CubeCat Spring Boot example backend

Async extract jobs for the Next.js + Spring Boot + Oracle stack:
one complex SQL (CTE + joins, up to ~4 minutes, no pagination,
~100 columns, `NUMBER(20)` / `NUMBER(20,6)`), streamed as NDJSON.

Design rationale: `docs/backend-spring-boot.md` and
`docs/adr/0003-backend-bulk-extract.md` in the repo root.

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
- **Parameters** are always `PreparedStatement`-bound.
- **Statement timeout** 300s (`cubecat.query.timeout-seconds`), above
  the 4-minute worst case.
- **CORS** allows `http://localhost:3000` (Next.js dev). The browser
  downloads from Spring Boot directly; Next.js never relays payloads.

## Switching to real Oracle

1. In `pom.xml`: uncomment the `ojdbc11` dependency, remove H2.
2. In `application.yml`: set `spring.datasource.url` to
   `jdbc:oracle:thin:@//host:1521/service`, username/password via
   environment variables, driver `oracle.jdbc.OracleDriver`.
3. Delete `DemoDataInitializer` (or guard it behind a profile).
4. Replace `QueryJobService.EXTRACT_SQL` with the real CTE+join SQL
   and extend `QueryParams` with the real parameter set.
5. Size HikariCP for concurrent jobs (default here: 5), not users.
