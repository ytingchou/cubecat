"use client";

import { useMemo, useState } from "react";
import { ColumnarTable, parseCsvStream, pivot, type PivotSpec } from "@cubecat/core";
import { CanvasPivotGrid, PivotDesigner } from "@cubecat/next";
import "@cubecat/react/styles.css";

// Deterministic demo data: 200k rows generated in-browser.
function demoRows(n: number): Record<string, unknown>[] {
  const regions = ["North", "South", "East", "West", "Central"];
  const channels = ["Online", "Retail", "Partner"];
  const rows: Record<string, unknown>[] = [];
  let seed = 42;
  const rand = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  for (let i = 0; i < n; i++) {
    rows.push({
      region: regions[Math.floor(rand() * regions.length)],
      channel: channels[Math.floor(rand() * channels.length)],
      month: `2026-${String(1 + Math.floor(rand() * 12)).padStart(2, "0")}`,
      amount: Math.round(rand() * 10000),
      qty: 1 + Math.floor(rand() * 20),
    });
  }
  return rows;
}

export default function Page() {
  const [table, setTable] = useState(() =>
    ColumnarTable.fromRows(demoRows(200_000)),
  );
  const [status, setStatus] = useState("");
  const loadCsv = async (file: File) => {
    setStatus(`Parsing ${file.name}…`);
    const parsed = await parseCsvStream(file.stream(), {
      onProgress: ({ rows, bytes }) =>
        setStatus(
          `Parsing… ${rows.toLocaleString()} rows, ${(bytes / 1024 / 1024).toFixed(1)} MB`,
        ),
    });
    setTable(parsed);
    setStatus(
      `Loaded ${parsed.rowCount.toLocaleString()} rows from ${file.name}`,
    );
  };
  const [spec, setSpec] = useState<PivotSpec>({
    version: 1,
    rows: ["region", "channel"],
    columns: ["month"],
    values: [{ field: "amount", agg: "sum" }],
  });
  const result = useMemo(() => pivot(table, spec), [table, spec]);

  return (
    <main style={{ padding: 24, fontFamily: "system-ui" }}>
      <h1>CubeCat — 200k rows, drag the fields</h1>
      <p><a href="/big-data">→ Big-data demo: Oracle 100 columns × 100k rows, Price/Cost double header</a><br /><a href="/demos">→ Demo gallery: complex Excel sheet, DCF model, inventory, advanced pivot</a></p>
      <p>
        Retained columnar memory: {(table.memoryBytes() / 1024 / 1024).toFixed(1)} MB ·
        last pivot: {result.stats.computeMs.toFixed(1)} ms
      </p>
      <p>
        <label>
          Load your own CSV (streaming, try 300 MB):{" "}
          <input
            type="file"
            accept=".csv,text/csv"
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) void loadCsv(file);
            }}
          />
        </label>{" "}
        {status}
      </p>
      <PivotDesigner fields={table.describe()} spec={spec} onChange={setSpec} />
      <div style={{ height: 16 }} />
      <CanvasPivotGrid result={result} height={520} />
    </main>
  );
}
