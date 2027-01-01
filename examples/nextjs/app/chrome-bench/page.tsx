"use client";

import { useEffect, useState } from "react";
import { pivot, tableFromJsonStream } from "@cubecat/core";

/**
 * Chrome-scale validation: streams a simulated Oracle NDJSON extract
 * (100 columns, decimal-as-string) through tableFromJsonStream and
 * pivots it, reporting parse time, pivot time, columnar bytes and
 * JS heap (performance.memory, Chrome only). Results are also written
 * to window.__cubecatBench for headless measurement.
 *
 * Query params: ?rows=170000 (default 100000 ≈ 150 MB JSON,
 * roughly the gzip-50 MB scenario at ~5x compression... measure the
 * actual bytes reported below rather than trusting the estimate).
 */
export default function ChromeBenchPage() {
  const [lines, setLines] = useState<string[]>(["running…"]);

  useEffect(() => {
    void (async () => {
      const params = new URLSearchParams(location.search);
      const rows = Number(params.get("rows") ?? 100000);
      const regions = ["North", "South", "East", "West", "Central"];
      const lines: string[] = [];
      const log = (line: string) => {
        lines.push(line);
        setLines([...lines]);
      };

      let bytes = 0;
      async function* ndjson(): AsyncGenerator<Uint8Array> {
        const encoder = new TextEncoder();
        let chunk = "";
        for (let i = 0; i < rows; i++) {
          const row: Record<string, unknown> = {
            REGION: regions[i % regions.length],
            PRODUCT_LINE: `Line-${i % 12}`,
            TXN_MONTH: `2026${String((i % 12) + 1).padStart(2, "0")}`,
            PRICE: (1000 + (i % 997) * 1.234567).toFixed(6),
            COST: (600 + (i % 991) * 0.987654).toFixed(6),
          };
          for (let c = 0; c < 95; c++) {
            row[`COL_${c}`] = c % 3 === 0 ? `V${i % 50}` : i % 10000;
          }
          chunk += `${JSON.stringify(row)}\n`;
          if (chunk.length > 1_000_000) {
            const encoded = encoder.encode(chunk);
            bytes += encoded.byteLength;
            yield encoded;
            chunk = "";
          }
        }
        if (chunk) {
          const encoded = encoder.encode(chunk);
          bytes += encoded.byteLength;
          yield encoded;
        }
      }

      const heap = () =>
        (performance as unknown as { memory?: { usedJSHeapSize: number } })
          .memory?.usedJSHeapSize;

      const heapBefore = heap();
      const started = performance.now();
      const table = await tableFromJsonStream(ndjson(), {
        fieldTypes: {
          PRICE: { type: "decimal", precision: 20, scale: 6 },
          COST: { type: "decimal", precision: 20, scale: 6 },
        },
      });
      const parseMs = performance.now() - started;
      log(
        `streamed ${(bytes / 1024 / 1024).toFixed(1)} MB NDJSON, ` +
          `${rows.toLocaleString()} rows × ${table.fieldNames.length} cols`,
      );
      log(`parse+encode: ${parseMs.toFixed(0)} ms`);
      log(
        `columnar: ${(table.memoryBytes() / 1024 / 1024).toFixed(1)} MB`,
      );

      const result = pivot(table, {
        version: 1,
        rows: ["REGION", "PRODUCT_LINE"],
        columns: ["TXN_MONTH"],
        values: [
          { field: "PRICE", agg: "sum", alias: "Price" },
          { field: "COST", agg: "sum", alias: "Cost" },
        ],
        valuesPosition: "outer",
        subtotals: true,
      });
      log(
        `pivot: ${result.stats.computeMs.toFixed(1)} ms, ` +
          `result ${result.rowCount}×${result.columnCount}`,
      );
      const heapAfter = heap();
      if (heapBefore && heapAfter) {
        log(
          `JS heap: ${(heapBefore / 1024 / 1024).toFixed(1)} → ` +
            `${(heapAfter / 1024 / 1024).toFixed(1)} MB`,
        );
      }
      log("done");
      (window as unknown as { __cubecatBench?: unknown }).__cubecatBench = {
        rows,
        bytes,
        parseMs,
        pivotMs: result.stats.computeMs,
        columnarBytes: table.memoryBytes(),
        heapBefore,
        heapAfter,
        resultRows: result.rowCount,
        resultColumns: result.columnCount,
      };
    })();
  }, []);

  return (
    <main style={{ padding: 24, fontFamily: "ui-monospace, monospace" }}>
      <h1>Chrome scale bench</h1>
      {lines.map((line, i) => (
        <p key={i}>{line}</p>
      ))}
    </main>
  );
}
