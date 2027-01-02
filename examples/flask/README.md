# Flask BFF example: Flask → mORMot → Oracle 19c

Bulk extract for complex, unpaginated Oracle SQL whose result is
200–300 MB before gzip, streamed to Chrome without any tier holding
the whole payload in memory.

```
Browser (Worker parse → columnar → Canvas pivot)
   │  NDJSON + gzip stream (or Arrow IPC + LZ4)
Flask BFF (this example: async job, param-hash file cache,
   │       ?columns= projection, streaming gzip generator)
   │  HTTP NDJSON stream
mORMot server (REST method running the complex SQL)
   │
Oracle 19c
```

## Run

```bash
pip install -r requirements.txt
flask --app app run -p 5001
# production:
gunicorn -w 2 --threads 8 --timeout 600 app:app
```

Without `MORMOT_BASE_URL`, a built-in simulator generates the
Oracle shape (24 text dimensions + TXN_MONTH + 35 integers +
40 NUMBER(20,6) pricing/cost + PRICE/COST, decimals as JSON
strings). With it set, rows stream from
`$MORMOT_BASE_URL/root/ExtractService/Run` (NDJSON response,
`Authorization` forwarded from `MORMOT_AUTH`).

## Endpoints

| Endpoint | Purpose |
| --- | --- |
| `POST /api/queries` | Start async job `{rows?, region?, columns?}` → `{jobId, cached}` |
| `GET /api/queries/<id>` | Job status |
| `GET /api/queries/<id>/result` | Gzipped NDJSON stream (file cache) |
| `GET /api/stream?rows=170000` | Direct stream; 170k × 102 cols ≈ 250 MB pre-gzip |
| `GET /api/stream?columns=DIM_00,TXN_MONTH,PRICE,COST` | Projection pushdown |
| `GET /api/arrow?rows=100000` | Arrow IPC + LZ4 stream (pyarrow; `?columns=` supported) |
| `GET /healthz` | Liveness + mode |

Frontend: `examples/nextjs/app/flask-bench` fetches the stream,
parses it with `tableFromJsonStream` (decimal fieldTypes declared),
pivots, and renders `CanvasPivotGrid`. See
`docs/flask-mormot-oracle.md` for the full architecture notes and
measured numbers.
