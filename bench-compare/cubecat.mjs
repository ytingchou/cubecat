/**
 * Contender 1: CubeCat @cubecat/core (workspace dist build).
 * Ingest = ColumnarTable.fromRows(rowObjects). After ingest the source
 * row objects are dropped, exactly as a real app would do.
 */
import { ColumnarTable, TableBuilder, pivot } from "../packages/core/dist/index.js";
import { generateRows, retainedBytes, median, emit } from "./data.mjs";

const baseline = retainedBytes();

const mode = process.argv[2] ?? "fromRows";
let rows = generateRows();
const t0 = performance.now();
let table;
if (mode === "builder") {
  // Streaming-builder ingest (the CSV/JSON/NDJSON path): drops
  // dictionaries for high-cardinality numeric measures.
  table = (() => {
    const builder = new TableBuilder(Object.keys(rows[0]));
    builder.appendRows(rows);
    return builder.build();
  })();
} else {
  table = ColumnarTable.fromRows(rows);
}
const ingestMs = performance.now() - t0;
rows = null; // source objects no longer needed

const spec = {
  version: 1,
  rows: ["region", "category"],
  columns: ["quarter"],
  values: [
    { field: "sales", agg: "sum" },
    { field: "profit", agg: "sum" },
  ],
};

// Warmup, then timed runs.
let result = pivot(table, spec);
result = pivot(table, spec);
const times = [];
for (let i = 0; i < 7; i++) {
  const start = performance.now();
  result = pivot(table, spec);
  times.push(performance.now() - start);
}

const retained = retainedBytes() - baseline;

// Grand totals for cross-checking against the naive implementation.
// Last row = column grand total; last measure block = row grand total.
const cols = result.columnCount;
const grandSales = result.cells[(result.rowCount - 1) * cols + (cols - 2)];
const grandProfit = result.cells[(result.rowCount - 1) * cols + (cols - 1)];

emit({
  contender: `CubeCat @cubecat/core (${mode})`,
  ingestMs,
  pivotMsMedian: median(times),
  pivotMsRuns: times.map((t) => Math.round(t * 10) / 10),
  retainedMB: retained / 1024 / 1024,
  columnarMB: table.memoryBytes() / 1024 / 1024,
  resultShape: `${result.rowCount}x${result.columnCount}`,
  grandSales: Math.round(grandSales * 100) / 100,
  grandProfit: Math.round(grandProfit * 100) / 100,
});
