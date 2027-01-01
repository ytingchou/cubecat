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
import { gzipSync } from "node:zlib";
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
  await (await fetch(`${base}/api/queries/${jobId}/arrow`)).arrayBuffer(),
);
console.log(`NDJSON bytes:      ${ndjson.length.toLocaleString()}`);
console.log(`NDJSON gzip bytes: ${gzipSync(ndjson).length.toLocaleString()}`);
console.log(`Arrow bytes:       ${arrow.length.toLocaleString()}`);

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

let t0 = performance.now();
const ndjsonTable = await tableFromJsonStream(chunks(ndjson), {
  fieldTypes: decimalFields,
});
const ndjsonParseMs = performance.now() - t0;

t0 = performance.now();
const arrowTable = await fromArrowIPC(chunks(arrow));
const arrowParseMs = performance.now() - t0;

console.log(`NDJSON parse: ${ndjsonParseMs.toFixed(1)} ms (${ndjsonTable.rowCount} rows)`);
console.log(`Arrow parse:  ${arrowParseMs.toFixed(1)} ms (${arrowTable.rowCount} rows)`);

const ndjsonResult = pivot(ndjsonTable, spec);
const arrowResult = pivot(arrowTable, spec);
const grand = (r) =>
  r.exactText?.[(r.rowCount - 1) * r.columnCount + (r.columnCount - 1)];
console.log(`NDJSON exact PRICE grand total: ${grand(ndjsonResult)}`);
console.log(`Arrow  exact PRICE grand total: ${grand(arrowResult)}`);
if (grand(ndjsonResult) !== grand(arrowResult)) {
  throw new Error("exact totals differ between NDJSON and Arrow");
}
console.log("exact totals match");
