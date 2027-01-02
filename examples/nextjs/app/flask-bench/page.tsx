"use client";

import { useEffect, useState } from "react";
import { pivot, tableFromJsonStream, type PivotResult } from "@cubecat/core";
import { CanvasPivotGrid } from "@cubecat/next";
import "@cubecat/react/styles.css";

/**
 * Flask BFF bench: Browser -> Flask -> mORMot -> Oracle 19c shape.
 * Streams NDJSON+gzip from the Flask example (examples/flask),
 * parses incrementally into columnar storage, pivots Price/Cost
 * outer by month, renders the virtualized Canvas grid.
 *
 * Query params: ?rows=170000 (default; ~250 MB pre-gzip at 102
 * cols) &flask=http://localhost:5001 (default) &columns=DIM_00,...
 * If Flask is unreachable, falls back to a local simulated stream
 * with the same shape and says so on the page.
 */
export default function FlaskBenchPage() {
  const [lines, setLines] = useState<string[]>(["running…"]);
  const [result, setResult] = useState<PivotResult | null>(null);

  useEffect(() => {
    void (async () => {
      const params = new URLSearchParams(location.search);
      const rows = Number(params.get("rows") ?? 170000);
      const flask = params.get("flask") ?? "http://localhost:5001";
      const columns = params.get("columns");
      const out: string[] = [];
      const log = (line: string) => {
        out.push(line);
        setLines([...out]);
      };
      const heap = () =>
        (performance as unknown as { memory?: { usedJSHeapSize: number } })
          .memory?.usedJSHeapSize;
      const heapBefore = heap();

      let bytes = 0;
      let source = "";
      async function* counted(
        stream: AsyncIterable<Uint8Array>,
      ): AsyncGenerator<Uint8Array> {
        for await (const chunk of stream) {
          bytes += chunk.byteLength;
          yield chunk;
        }
      }
      async function* localSim(): AsyncGenerator<Uint8Array> {
        const encoder = new TextEncoder();
        const regions = ["North", "South", "East", "West", "Central"];
        let chunk = "";
        for (let i = 0; i < rows; i++) {
          const row: Record<string, unknown> = {
            DIM_00: regions[i % regions.length],
            TXN_MONTH: `2026${String((i % 12) + 1).padStart(2, "0")}`,
            PRICE: `${1000 + (i % 997)}.${String((i * 234567) % 1_000_000).padStart(6, "0")}`,
            COST: `${600 + (i % 991)}.${String((i * 876543) % 1_000_000).padStart(6, "0")}`,
          };
          for (let c = 0; c < 98; c++) row[`COL_${c}`] = c % 3 === 0 ? `V${i % 50}` : i % 10000;
          chunk += `${JSON.stringify(row)}\n`;
          if (chunk.length > 1_000_000) {
            yield encoder.encode(chunk);
            chunk = "";
          }
        }
        if (chunk) yield encoder.encode(chunk);
      }

      let stream: AsyncIterable<Uint8Array>;
      try {
        const url = `${flask}/api/stream?rows=${rows}${columns ? `&columns=${columns}` : ""}`;
        const resp = await fetch(url);
        if (!resp.ok || !resp.body) throw new Error(`HTTP ${resp.status}`);
        source = `Flask stream ${url} (gzip decoded by browser)`;
        stream = resp.body as unknown as AsyncIterable<Uint8Array>;
      } catch {
        source = "LOCAL SIMULATED stream (Flask unreachable — fallback)";
        stream = localSim();
      }
      log(`source: ${source}`);

      const started = performance.now();
      const table = await tableFromJsonStream(counted(stream), {
        fieldTypes: {
          ...Object.fromEntries(
            [...Array(20)].flatMap((_, i) => [
              [`PRICE_${String(i).padStart(2, "0")}`, { type: "decimal", precision: 20, scale: 6 }],
              [`COST_${String(i).padStart(2, "0")}`, { type: "decimal", precision: 20, scale: 6 }],
            ]),
          ),
          ...Object.fromEntries(
            [...Array(35)].map((_, i) => [
              `INT_${String(i).padStart(2, "0")}`,
              { type: "number" },
            ]),
          ),
          PRICE: { type: "decimal", precision: 20, scale: 6 },
          COST: { type: "decimal", precision: 20, scale: 6 },
        },
      });
      const parseMs = performance.now() - started;
      log(
        `streamed ${(bytes / 1024 / 1024).toFixed(1)} MB NDJSON (post-gzip-decode), ` +
          `${table.rowCount.toLocaleString()} rows × ${table.fieldNames.length} cols`,
      );
      log(`parse+encode: ${parseMs.toFixed(0)} ms`);
      log(`columnar: ${(table.memoryBytes() / 1024 / 1024).toFixed(1)} MB`);

      const pivotResult = pivot(table, {
        version: 1,
        rows: ["DIM_00"],
        columns: ["TXN_MONTH"],
        values: [
          { field: "PRICE", agg: "sum", alias: "Price" },
          { field: "COST", agg: "sum", alias: "Cost" },
        ],
        valuesPosition: "outer",
        subtotals: true,
      });
      log(
        `pivot: ${pivotResult.stats.computeMs.toFixed(1)} ms, ` +
          `result ${pivotResult.rowCount}×${pivotResult.columnCount} — scroll the grid below`,
      );
      const heapAfter = heap();
      if (heapBefore && heapAfter) {
        log(
          `JS heap: ${(heapBefore / 1024 / 1024).toFixed(1)} → ` +
            `${(heapAfter / 1024 / 1024).toFixed(1)} MB`,
        );
      }
      log("done");
      setResult(pivotResult);
      (window as unknown as { __cubecatBench?: unknown }).__cubecatBench = {
        rows: table.rowCount, bytes, parseMs,
        pivotMs: pivotResult.stats.computeMs,
        columnarBytes: table.memoryBytes(), heapBefore, heapAfter, source,
      };
    })();
  }, []);

  return (
    <main style={{ padding: 24, fontFamily: "ui-monospace, monospace" }}>
      <h1>Flask → mORMot → Oracle bench</h1>
      {lines.map((line, i) => (
        <p key={i}>{line}</p>
      ))}
      {result && (
        <CanvasPivotGrid result={result} height={420} columnWidth={130} rowHeaderWidth={220} />
      )}
    </main>
  );
}
