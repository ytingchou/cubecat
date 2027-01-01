/**
 * Contender 2: naive row-object pivot — the straightforward
 * implementation a competent JS developer writes without a library:
 * one pass over the row objects, a Map keyed by the composite
 * dimension string, accumulating sums in a plain object per cell.
 * Not deliberately pessimised: keys are built once per row, the
 * inner cell lookup is a plain object property access, and row /
 * column / grand totals are accumulated in the same pass.
 *
 * There is no ingest step: row objects are its native format, so
 * ingest is reported as 0 — but the row objects must stay alive
 * for every re-pivot, which is where its memory cost shows.
 */
import { generateRows, retainedBytes, median, emit } from "./data.mjs";

const baseline = retainedBytes();
const rows = generateRows();

function naivePivot(rows) {
  const cells = new Map(); // "region|category" -> { quarter: {sales, profit} }
  const rowTotals = new Map();
  const colTotals = {};
  let grandSales = 0;
  let grandProfit = 0;

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const rowKey = row.region + "|" + row.category;

    let byQuarter = cells.get(rowKey);
    if (byQuarter === undefined) {
      byQuarter = {};
      cells.set(rowKey, byQuarter);
      rowTotals.set(rowKey, { sales: 0, profit: 0 });
    }
    let cell = byQuarter[row.quarter];
    if (cell === undefined) {
      cell = { sales: 0, profit: 0 };
      byQuarter[row.quarter] = cell;
    }
    cell.sales += row.sales;
    cell.profit += row.profit;

    const rt = rowTotals.get(rowKey);
    rt.sales += row.sales;
    rt.profit += row.profit;

    let ct = colTotals[row.quarter];
    if (ct === undefined) {
      ct = { sales: 0, profit: 0 };
      colTotals[row.quarter] = ct;
    }
    ct.sales += row.sales;
    ct.profit += row.profit;

    grandSales += row.sales;
    grandProfit += row.profit;
  }

  // Materialise a sorted matrix, like a grid would consume.
  const rowKeys = [...cells.keys()].sort();
  const colKeys = Object.keys(colTotals).sort();
  const matrix = rowKeys.map((rowKey) => {
    const byQuarter = cells.get(rowKey);
    const out = [];
    for (const q of colKeys) {
      const cell = byQuarter[q];
      out.push(cell ? cell.sales : NaN, cell ? cell.profit : NaN);
    }
    const rt = rowTotals.get(rowKey);
    out.push(rt.sales, rt.profit);
    return out;
  });
  const totalRow = [];
  for (const q of colKeys) totalRow.push(colTotals[q].sales, colTotals[q].profit);
  totalRow.push(grandSales, grandProfit);
  matrix.push(totalRow);

  return { matrix, grandSales, grandProfit };
}

let result = naivePivot(rows);
result = naivePivot(rows);
const times = [];
for (let i = 0; i < 7; i++) {
  const start = performance.now();
  result = naivePivot(rows);
  times.push(performance.now() - start);
}

const retained = retainedBytes() - baseline;

emit({
  contender: "Naive row-object pivot",
  ingestMs: 0,
  pivotMsMedian: median(times),
  pivotMsRuns: times.map((t) => Math.round(t * 10) / 10),
  retainedMB: retained / 1024 / 1024,
  resultShape: `${result.matrix.length}x${result.matrix[0].length}`,
  grandSales: Math.round(result.grandSales * 100) / 100,
  grandProfit: Math.round(result.grandProfit * 100) / 100,
});
