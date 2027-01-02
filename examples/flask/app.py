"""CubeCat Flask BFF example: Browser -> Flask -> mORMot -> Oracle 19c.

Bulk-extract pattern for complex, unpaginated SQL whose result is
200-300 MB before gzip. Flask never holds the whole result in
memory: rows stream mORMot -> Flask generator -> gzip -> browser,
where a Worker parses NDJSON into CubeCat columnar storage.

Without a real mORMot server (MORMOT_BASE_URL unset) a built-in
simulated generator produces the same shape as the Oracle demo:
24 text dimensions + TXN_MONTH + integer fields + NUMBER(20,6)
pricing/cost fields serialized as JSON strings (exactness: never
route Oracle NUMBER through a float).

Run:  pip install -r requirements.txt && flask --app app run -p 5001
Prod: gunicorn -w 2 --threads 8 --timeout 600 app:app
"""
from __future__ import annotations

import gzip
import hashlib
import io
import json
import os
import threading
import time
import urllib.request
import uuid
from pathlib import Path
from typing import Iterator, Optional

from flask import Flask, Response, jsonify, request

app = Flask(__name__)


@app.after_request
def cors(response):
    # Dev only: lets the Next.js bench pages (different localhost
    # port) fetch this BFF directly from the browser, the way prod
    # same-origin ingress would. Tighten/remove behind real auth.
    response.headers["Access-Control-Allow-Origin"] = "*"
    return response

MORMOT_BASE_URL = os.environ.get("MORMOT_BASE_URL", "")  # e.g. http://mormot-svc:8080
MORMOT_AUTH = os.environ.get("MORMOT_AUTH", "")  # forwarded as Authorization header
CACHE_DIR = Path(os.environ.get("CUBECAT_CACHE_DIR", ".cache"))
CACHE_DIR.mkdir(parents=True, exist_ok=True)

REGIONS = ["North", "South", "East", "West", "Central"]
DIMS = [f"DIM_{i:02d}" for i in range(24)]
INTS = [f"INT_{i:02d}" for i in range(35)]
PRICING = [f"PRICE_{i:02d}" for i in range(20)]
COSTS = [f"COST_{i:02d}" for i in range(20)]
FIELDS = DIMS + ["TXN_MONTH"] + INTS + PRICING + COSTS + ["PRICE", "COST"]
assert len(FIELDS) == 102  # 24 dims + month + 35 int + 40 decimal + PRICE/COST


def simulated_rows(rows: int, region: Optional[str] = None) -> Iterator[dict]:
    """Deterministic Oracle-shaped rows, generated one at a time.

    Decimal fields are strings with 6 fractional digits, exactly how
    mORMot/Oracle NUMBER(20,6) must cross JSON to stay exact.
    """
    for i in range(rows):
        r = REGIONS[i % len(REGIONS)]
        if region and r != region:
            continue
        row: dict = {d: f"{d}-V{i % (7 + n)}" for n, d in enumerate(DIMS)}
        row["DIM_00"] = r
        row["TXN_MONTH"] = f"2026{(i % 12) + 1:02d}"
        for n, f in enumerate(INTS):
            row[f] = (i * (n + 3)) % 100_000
        for n, f in enumerate(PRICING):
            row[f] = f"{(i % 997) * (n + 1) + 100}.{(i * 123457) % 1_000_000:06d}"
        for n, f in enumerate(COSTS):
            row[f] = f"{(i % 991) * (n + 1) + 60}.{(i * 98765) % 1_000_000:06d}"
        row["PRICE"] = f"{1000 + (i % 997) * 1}.{(i * 234567) % 1_000_000:06d}"
        row["COST"] = f"{600 + (i % 991) * 1}.{(i * 876543) % 1_000_000:06d}"
        yield row


def mormot_rows(params: dict) -> Iterator[dict]:
    """Stream rows from a mORMot REST service (NDJSON response).

    mORMot side: expose the complex Oracle query as a REST method
    returning NDJSON (one JSON object per line, NUMBER as string).
    urllib streams the body; we never read it whole.
    """
    url = f"{MORMOT_BASE_URL}/root/ExtractService/Run"
    body = json.dumps(params).encode()
    req = urllib.request.Request(url, data=body, method="POST")
    req.add_header("Content-Type", "application/json")
    if MORMOT_AUTH:
        req.add_header("Authorization", MORMOT_AUTH)
    with urllib.request.urlopen(req, timeout=900) as resp:
        for line in resp:
            line = line.strip()
            if line:
                yield json.loads(line)


def source_rows(params: dict) -> Iterator[dict]:
    if MORMOT_BASE_URL:
        yield from mormot_rows(params)
    else:
        yield from simulated_rows(
            int(params.get("rows", 100_000)), params.get("region")
        )


def project(row: dict, columns: Optional[list[str]]) -> dict:
    if not columns:
        return row
    return {c: row.get(c) for c in columns}


def ndjson_gzip_stream(params: dict, columns: Optional[list[str]]) -> Iterator[bytes]:
    """Yield gzipped NDJSON in ~256 KB chunks; O(chunk) memory."""
    buf = io.BytesIO()
    gz = gzip.GzipFile(fileobj=buf, mode="wb", compresslevel=6)
    pending = 0
    for row in source_rows(params):
        line = (json.dumps(project(row, columns), separators=(",", ":")) + "\n").encode()
        gz.write(line)
        pending += len(line)
        if pending >= 262_144:
            gz.flush()
            data = buf.getvalue()
            buf.seek(0)
            buf.truncate(0)
            pending = 0
            if data:
                yield data
    gz.close()
    data = buf.getvalue()
    if data:
        yield data


# --- async job + parameter-hash file cache (same shape as Spring Boot) ---
_jobs: dict[str, dict] = {}
_lock = threading.Lock()


def _cache_key(params: dict, columns: Optional[list[str]]) -> str:
    raw = json.dumps({"p": params, "c": columns}, sort_keys=True).encode()
    return hashlib.sha256(raw).hexdigest()[:24]


@app.post("/api/queries")
def create_query():
    params = request.get_json(force=True, silent=True) or {}
    columns = params.pop("columns", None)
    if columns:
        bad = [c for c in columns if c not in FIELDS]
        if bad:
            return jsonify(error=f"unknown columns: {bad}"), 400
    key = _cache_key(params, columns)
    cache_file = CACHE_DIR / f"{key}.ndjson.gz"
    job_id = uuid.uuid4().hex[:12]
    with _lock:
        _jobs[job_id] = {
            "status": "DONE" if cache_file.exists() else "RUNNING",
            "cached": cache_file.exists(),
            "params": params,
            "columns": columns,
            "file": str(cache_file),
            "started": time.time(),
        }
    if not cache_file.exists():
        def run() -> None:
            tmp = cache_file.with_suffix(".tmp")
            with open(tmp, "wb") as fh:
                for chunk in ndjson_gzip_stream(params, columns):
                    fh.write(chunk)
            tmp.rename(cache_file)
            with _lock:
                _jobs[job_id]["status"] = "DONE"
                _jobs[job_id]["bytes"] = cache_file.stat().st_size

        threading.Thread(target=run, daemon=True).start()
    return jsonify(jobId=job_id, cached=cache_file.exists())


@app.get("/api/queries/<job_id>")
def query_status(job_id: str):
    job = _jobs.get(job_id)
    if not job:
        return jsonify(error="unknown job"), 404
    return jsonify(status=job["status"], cached=job["cached"],
                   bytes=job.get("bytes"))


@app.get("/api/queries/<job_id>/result")
def query_result(job_id: str):
    job = _jobs.get(job_id)
    if not job:
        return jsonify(error="unknown job"), 404
    if job["status"] != "DONE":
        return jsonify(error="not ready"), 409

    def file_stream() -> Iterator[bytes]:
        with open(job["file"], "rb") as fh:
            while chunk := fh.read(262_144):
                yield chunk

    return Response(file_stream(), mimetype="application/x-ndjson",
                    headers={"Content-Encoding": "gzip",
                             "X-Columns": ",".join(job["columns"] or FIELDS)})


@app.get("/api/stream")
def stream_direct():
    """Direct streaming extract (no job): ?rows=170000&columns=A,B

    rows=170000 x 102 cols is roughly 250 MB before gzip — the
    200-300 MB scenario. Generated and compressed on the fly.
    """
    rows = int(request.args.get("rows", 100_000))
    columns = request.args.get("columns")
    cols = columns.split(",") if columns else None
    if cols:
        bad = [c for c in cols if c not in FIELDS]
        if bad:
            return jsonify(error=f"unknown columns: {bad}"), 400
    params = {"rows": rows, "region": request.args.get("region")}
    return Response(ndjson_gzip_stream(params, cols),
                    mimetype="application/x-ndjson",
                    headers={"Content-Encoding": "gzip",
                             "X-Columns": ",".join(cols or FIELDS)})


DECIMAL_FIELDS = set(PRICING + COSTS + ["PRICE", "COST"])
DIM_FIELDS = set(DIMS + ["TXN_MONTH"])


def arrow_schema(pa, columns):
    fields = []
    for c in columns:
        if c in DIM_FIELDS:
            fields.append(pa.field(c, pa.dictionary(index_type=pa.int32(),
                                                     value_type=pa.string())))
        elif c in DECIMAL_FIELDS:
            # Oracle NUMBER(20,6) -> Decimal128(20,6): exact, no float.
            fields.append(pa.field(c, pa.decimal128(20, 6)))
        else:
            fields.append(pa.field(c, pa.int64()))
    return pa.schema(fields)


def arrow_ipc_stream(params, columns, batch_size=16_384):
    """Yield Arrow IPC (LZ4) bytes batch by batch; O(batch) memory.

    Same contract as the Java BFF: dictionary dimensions,
    Decimal128(20,6) measures, 16,384-row batches (Python row lists are heavy; Java BFF uses 65,536) so the frontend
    adopts typed arrays instead of converting row by row.
    """
    import pyarrow as pa
    import pyarrow.ipc as ipc
    from decimal import Decimal

    cols = columns or FIELDS
    schema = arrow_schema(pa, cols)
    sink = io.BytesIO()
    options = ipc.IpcWriteOptions(compression="lz4")
    writer = ipc.new_stream(sink, schema, options=options)

    def drain():
        data = sink.getvalue()
        sink.seek(0)
        sink.truncate(0)
        return data

    batch: dict[str, list] = {c: [] for c in cols}
    count = 0

    def flush():
        arrays = []
        for c in cols:
            values = batch[c]
            if c in DIM_FIELDS:
                arrays.append(pa.array(values, type=pa.string()).dictionary_encode())
            elif c in DECIMAL_FIELDS:
                arrays.append(pa.array([Decimal(v) for v in values],
                                       type=pa.decimal128(20, 6)))
            else:
                arrays.append(pa.array(values, type=pa.int64()))
        writer.write_batch(pa.RecordBatch.from_arrays(arrays, schema=schema))
        for c in cols:
            batch[c] = []

    for row in source_rows(params):
        for c in cols:
            batch[c].append(row.get(c))
        count += 1
        if count >= batch_size:
            flush()
            count = 0
            data = drain()
            if data:
                yield data
    if count:
        flush()
    writer.close()
    data = drain()
    if data:
        yield data


@app.get("/api/arrow")
def arrow_stream():
    """Arrow IPC + LZ4 stream: ?rows=170000&columns=A,B&region=North"""
    try:
        import pyarrow  # noqa: F401
    except ImportError:
        return jsonify(
            error="pyarrow not installed; Arrow endpoint is optional. "
                  "pip install pyarrow to enable."), 501
    rows = int(request.args.get("rows", 100_000))
    columns = request.args.get("columns")
    cols = columns.split(",") if columns else None
    if cols:
        bad = [c for c in cols if c not in FIELDS]
        if bad:
            return jsonify(error=f"unknown columns: {bad}"), 400
    params = {"rows": rows, "region": request.args.get("region")}
    return Response(arrow_ipc_stream(params, cols),
                    mimetype="application/vnd.apache.arrow.stream",
                    headers={"X-Columns": ",".join(cols or FIELDS)})


@app.get("/healthz")
def healthz():
    return jsonify(ok=True, mormot=bool(MORMOT_BASE_URL), fields=len(FIELDS))


if __name__ == "__main__":
    app.run(host="0.0.0.0", port=int(os.environ.get("PORT", 5001)), threaded=True)
