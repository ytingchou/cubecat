/**
 * Compare NDJSON+gzip vs Arrow IPC for the same extract job.
 *
 * Usage (BFF running on localhost:8080, repo built):
 *   npm run build
 *   node examples/spring-boot/arrow-compare.mjs [baseUrl]
 *
 * Submits one job, downloads both formats, measures bytes and
 * frontend parse time in Node, and verifies both pivot to the
 * same exact PRICE total. Node numbers, not Chrome.
 */
import { gunzipSync, gzipSync } from "node:zlib";
import { pivot, tableFromJsonStream } from "../../packages/core/dist/index.js";
import { fromArrowIPC } from "../../packages/arrow/dist/index.js";

const base = process.argv[2] ?? "http://localhost:8080";
const params = { monthFrom: "202501", monthTo: "202612", region: "North", minQty: 1 };

const submit = await fetch(`${base}/api/queries`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(params),
});
const { jobId } = await submit.json();
let status;
do {
  await new Promise((r) => setTimeout(r, 200));
  status = await (await fetch(`${base}/api/queries/${jobId}`)).json();
} while (status.status === "RUNNING");
if (status.status !== "DONE") throw new Error(`job failed: ${status.error}`);
console.log(`job ${jobId}: ${status.rows} rows, cached=${status.cached}`);

const ndjson = new Uint8Array(
  await (await fetch(`${base}/api/queries/${jobId}/result`)).arrayBuffer(),
);
const arrow = new Uint8Array(
  await (await fetch(`${base}/api/queries/${jobId}/arrow?compress=none`)).arrayBuffer(),
);
const arrowLz4 = new Uint8Array(
  await (await fetch(`${base}/api/queries/${jobId}/arrow?compress=lz4`)).arrayBuffer(),
);
const ndjsonGzip = gzipSync(ndjson);
console.log(`NDJSON bytes:      ${ndjson.length.toLocaleString()}`);
console.log(`NDJSON gzip bytes: ${ndjsonGzip.length.toLocaleString()}`);
console.log(`Arrow bytes:       ${arrow.length.toLocaleString()}`);
console.log(`Arrow+LZ4 bytes:   ${arrowLz4.length.toLocaleString()}`);

const spec = {
  version: 1,
  rows: ["REGION"],
  columns: ["TXN_MONTH"],
  values: [{ field: "PRICE", agg: "sum" }],
  valuesPosition: "outer",
};
const decimalFields = {
  ORDER_ID: { type: "decimal", precision: 20, scale: 0 },
  CUSTOMER_ID: { type: "decimal", precision: 20, scale: 0 },
  UNIT_PRICE: { type: "decimal", precision: 20, scale: 6 },
  PRICE: { type: "decimal", precision: 20, scale: 6 },
  COST: { type: "decimal", precision: 20, scale: 6 },
  NET_AMOUNT: { type: "decimal", precision: 20, scale: 6 },
  MARGIN_AMOUNT: { type: "decimal", precision: 20, scale: 6 },
  DISCOUNT_AMOUNT: { type: "decimal", precision: 20, scale: 6 },
  TAX_AMOUNT: { type: "decimal", precision: 20, scale: 6 },
  FX_RATE: { type: "decimal", precision: 20, scale: 6 },
  REGION_TOTAL_PRICE: { type: "decimal", precision: 20, scale: 6 },
};

async function* chunks(bytes) {
  yield bytes;
}

const median = (xs) => xs.sort((a, b) => a - b)[Math.floor(xs.length / 2)];
async function measure(label, parse) {
  const times = [];
  let table;
  for (let i = 0; i < 5; i++) {
    const t0 = performance.now();
    table = await parse();
    times.push(performance.now() - t0);
  }
  console.log(`${label} parse: ${median(times).toFixed(1)} ms median of 5 (${table.rowCount} rows)`);
  return table;
}

const ndjsonTable = await measure("NDJSON", () =>
  tableFromJsonStream(chunks(ndjson), { fieldTypes: decimalFields }),
);
await measure("NDJSON+gzip", () =>
  tableFromJsonStream(chunks(gunzipSync(ndjsonGzip)), { fieldTypes: decimalFields }),
);
const arrowTable = await measure("Arrow", () => fromArrowIPC(chunks(arrow)));
const arrowLz4Table = await measure("Arrow+LZ4", () => fromArrowIPC(chunks(arrowLz4)));

const ndjsonResult = pivot(ndjsonTable, spec);
const arrowResult = pivot(arrowTable, spec);
const arrowLz4Result = pivot(arrowLz4Table, spec);
const grand = (r) =>
  r.exactText?.[(r.rowCount - 1) * r.columnCount + (r.columnCount - 1)];
console.log(`NDJSON exact PRICE grand total: ${grand(ndjsonResult)}`);
console.log(`Arrow  exact PRICE grand total: ${grand(arrowResult)}`);
console.log(`Arrow+LZ4 exact PRICE grand total: ${grand(arrowLz4Result)}`);
if (grand(ndjsonResult) !== grand(arrowResult) || grand(ndjsonResult) !== grand(arrowLz4Result)) {
  throw new Error("exact totals differ between NDJSON and Arrow");
}
console.log("exact totals match");
