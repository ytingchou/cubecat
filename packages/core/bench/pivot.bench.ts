/**
 * Reproducible benchmark: `npm run bench`
 * Deterministic PRNG so numbers are comparable across machines/commits.
 */
import { ColumnarTable, pivot } from "../src/index.js";

function mulberry32(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const rand = mulberry32(42);
const regions = Array.from({ length: 20 }, (_, i) => `Region-${i}`);
const products = Array.from({ length: 200 }, (_, i) => `SKU-${i}`);
const channels = ["Online", "Retail", "Partner", "Direct"];
const months = Array.from({ length: 12 }, (_, i) => `2026-${String(i + 1).padStart(2, "0")}`);

for (const n of [100_000, 1_000_000]) {
  const rows = new Array<Record<string, unknown>>(n);
  for (let i = 0; i < n; i++) {
    rows[i] = {
      region: regions[Math.floor(rand() * regions.length)],
      product: products[Math.floor(rand() * products.length)],
      channel: channels[Math.floor(rand() * channels.length)],
      month: months[Math.floor(rand() * months.length)],
      amount: Math.round(rand() * 10_000),
      qty: 1 + Math.floor(rand() * 20),
    };
  }

  const t0 = performance.now();
  const table = ColumnarTable.fromRows(rows);
  const ingestMs = performance.now() - t0;

  const result = pivot(table, {
    version: 1,
    rows: ["region", "channel"],
    columns: ["month"],
    values: [
      { field: "amount", agg: "sum" },
      { field: "qty", agg: "sum" },
      { field: "*", agg: "count" },
    ],
  });

  const heapMb = process.memoryUsage().heapUsed / 1024 / 1024;
  console.log(
    [
      `rows=${n.toLocaleString()}`,
      `ingest=${ingestMs.toFixed(1)}ms`,
      `pivot=${result.stats.computeMs.toFixed(1)}ms`,
      `result=${result.rowCount}×${result.columnCount}`,
      `columnar=${(table.memoryBytes() / 1024 / 1024).toFixed(2)}MB`,
      `heapUsed=${heapMb.toFixed(1)}MB (includes source row objects)`,
    ].join("  "),
  );
}

// Streaming CSV ingest: 1M rows generated as chunks, never one string.
{
  const { parseCsvStream } = await import("../src/csv.js");
  const header = "region,product,channel,month,amount,qty\n";
  async function* csvChunks() {
    yield new TextEncoder().encode(header);
    const rand2 = mulberry32(7);
    let remaining = 1_000_000;
    while (remaining > 0) {
      const batch = Math.min(remaining, 20_000);
      let text = "";
      for (let i = 0; i < batch; i++) {
        text += `${regions[Math.floor(rand2() * 20)]},${products[Math.floor(rand2() * 200)]},${channels[Math.floor(rand2() * 4)]},${months[Math.floor(rand2() * 12)]},${Math.round(rand2() * 10000)},${1 + Math.floor(rand2() * 20)}\n`;
      }
      yield new TextEncoder().encode(text);
      remaining -= batch;
    }
  }
  const t0 = performance.now();
  const table = await parseCsvStream(csvChunks());
  const ms = performance.now() - t0;
  console.log(
    `csv-stream rows=1,000,000  parse+encode=${ms.toFixed(1)}ms  columnar=${(table.memoryBytes() / 1024 / 1024).toFixed(2)}MB`,
  );
}

// Oracle big-data demo: 100 columns × 100k rows, NUMBER(20,6) Price/Cost,
// double header (Price | Cost → 202501…202612).
{
  const { generateOracleTable } = await import(
    "../../../examples/nextjs/app/big-data/oracleData.js"
  );
  const { table, generateMs, estimatedRowObjectBytes } =
    await generateOracleTable(100_000);
  const result = pivot(table, {
    version: 1,
    rows: ["REGION", "PRODUCT_LINE"],
    columns: ["TXN_MONTH"],
    values: [
      { field: "PRICE", agg: "sum", alias: "Price" },
      { field: "COST", agg: "sum", alias: "Cost" },
    ],
    valuesPosition: "outer",
  });
  console.log(
    [
      "oracle-demo rows=100,000 cols=100",
      `generate+encode=${generateMs.toFixed(1)}ms`,
      `pivot=${result.stats.computeMs.toFixed(1)}ms`,
      `result=${result.rowCount}×${result.columnCount}`,
      `columnar=${(table.memoryBytes() / 1024 / 1024).toFixed(1)}MB`,
      `rowObjectsEst=${(estimatedRowObjectBytes / 1024 / 1024).toFixed(0)}MB`,
      `exactPriceTotal=${result.exactText?.[result.columnCount - 26] ?? "n/a"}`,
    ].join("  "),
  );
}
