"use client";

import { useMemo, useState } from "react";
import {
  isOpfsAvailable,
  openFromOpfs,
  pivot,
  saveToOpfs,
  tableFromJsonStream,
  type ColumnarTable,
  type PivotSpec,
} from "@cubecat/core";
import { CanvasPivotGrid } from "@cubecat/next";
import "@cubecat/react/styles.css";

/**
 * Async-job extract demo against the Spring Boot example backend
 * (examples/spring-boot, default http://localhost:8080).
 *
 * Flow: submit params → poll job → stream NDJSON result into
 * columnar → cache the raw extract in OPFS keyed by param hash.
 * Re-running with the same params serves from OPFS instantly and
 * never re-runs the 4-minute Oracle query.
 */
const API = process.env.NEXT_PUBLIC_CUBECAT_API ?? "http://localhost:8080";

async function paramHash(params: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(params));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 24);
}

export default function AsyncJobPage() {
  const [region, setRegion] = useState("ALL");
  const [status, setStatus] = useState("Idle. Start the Spring Boot example, then run a query.");
  const [table, setTable] = useState<ColumnarTable | null>(null);
  const [busy, setBusy] = useState(false);

  const spec: PivotSpec = {
    version: 1,
    rows: ["REGION", "PRODUCT_LINE"],
    columns: ["TXN_MONTH"],
    values: [
      { field: "PRICE", agg: "sum", alias: "Price" },
      { field: "COST", agg: "sum", alias: "Cost" },
    ],
    valuesPosition: "outer",
    subtotals: true,
  };
  const result = useMemo(
    () => (table ? pivot(table, spec) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [table],
  );

  const run = async () => {
    setBusy(true);
    const params = { region, monthFrom: "202501", monthTo: "202612" };
    const hash = await paramHash(params);
    const cacheName = `extract-${hash}.ndjson`;
    try {
      if (isOpfsAvailable()) {
        try {
          const cached = await openFromOpfs(cacheName);
          setStatus(`Serving cached extract from OPFS (${cacheName}) — no backend query.`);
          setTable(
            await tableFromJsonStream(cached.stream() as unknown as AsyncIterable<Uint8Array>, {
              fieldTypes: {
                PRICE: { type: "decimal", precision: 20, scale: 6 },
                COST: { type: "decimal", precision: 20, scale: 6 },
              },
            }),
          );
          return;
        } catch {
          // No cache yet — fall through to the backend job.
        }
      }

      setStatus("Submitting query job…");
      const submit = await fetch(`${API}/api/queries`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(params),
      });
      if (!submit.ok) throw new Error(`submit failed: ${submit.status}`);
      const { jobId } = (await submit.json()) as { jobId: string };

      for (;;) {
        const poll = await fetch(`${API}/api/queries/${jobId}`);
        const job = (await poll.json()) as {
          status: string;
          rows?: number;
          elapsedMs?: number;
          error?: string;
        };
        setStatus(
          `Job ${jobId}: ${job.status}` +
            (job.rows ? ` · ${job.rows.toLocaleString()} rows` : "") +
            (job.elapsedMs ? ` · ${(job.elapsedMs / 1000).toFixed(1)}s` : ""),
        );
        if (job.status === "DONE") break;
        if (job.status === "FAILED") throw new Error(job.error ?? "job failed");
        await new Promise((r) => setTimeout(r, 500));
      }

      setStatus("Streaming result into columnar…");
      const download = await fetch(`${API}/api/queries/${jobId}/result`);
      if (!download.body) throw new Error("no response body");
      const [forParse, forCache] = download.body.tee();
      if (isOpfsAvailable()) {
        void new Response(forCache).blob().then((blob) => saveToOpfs(cacheName, blob)).catch(() => undefined);
      }
      setTable(
        await tableFromJsonStream(forParse as unknown as AsyncIterable<Uint8Array>, {
          fieldTypes: {
            PRICE: { type: "decimal", precision: 20, scale: 6 },
            COST: { type: "decimal", precision: 20, scale: 6 },
          },
          onProgress: ({ rows }) =>
            setStatus(`Streaming… ${rows.toLocaleString()} rows parsed`),
        }),
      );
      setStatus("Done. Same params again will hit the OPFS cache.");
    } catch (error) {
      setStatus(
        `Error: ${error instanceof Error ? error.message : String(error)} ` +
          `(is the Spring Boot example running at ${API}?)`,
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <main style={{ padding: 24, fontFamily: "system-ui", maxWidth: 1400 }}>
      <h1>Async job extract — Spring Boot + Oracle shape</h1>
      <p>
        Submit → poll → stream NDJSON → columnar pivot, with OPFS cache
        keyed by parameter hash. Backend: <code>examples/spring-boot</code>{" "}
        at <code>{API}</code>.
      </p>
      <p>
        <label>
          Region:{" "}
          <select value={region} onChange={(e) => setRegion(e.target.value)}>
            <option>ALL</option>
            <option>North</option>
            <option>South</option>
            <option>East</option>
            <option>West</option>
          </select>
        </label>{" "}
        <button onClick={run} disabled={busy}>
          {busy ? "Running…" : "Run query"}
        </button>
      </p>
      <p style={{ color: "#334155" }}>{status}</p>
      {table && result && (
        <>
          <p>
            {table.rowCount.toLocaleString()} rows × {table.fieldNames.length}{" "}
            columns · {(table.memoryBytes() / 1024 / 1024).toFixed(1)} MB
            columnar · pivot {result.stats.computeMs.toFixed(1)} ms
          </p>
          <CanvasPivotGrid
            result={result}
            height={520}
            columnWidth={150}
            rowHeaderWidth={280}
            conditionalFormat="dataBar"
          />
        </>
      )}
    </main>
  );
}
