import { describe, expect, it } from "vitest";
import { ColumnarTable, pivot, type PivotSpec } from "../src/index.js";

const table = ColumnarTable.fromRows([
  { region: "North", city: "A", month: "2026-01-05", sales: 100 },
  { region: "North", city: "B", month: "2026-01-20", sales: 300 },
  { region: "South", city: "C", month: "2026-04-10", sales: 200 },
  { region: "East", city: "D", month: "2026-04-11", sales: 50 },
  { region: "West", city: "E", month: "2026-07-01", sales: 25 },
]);
const base: PivotSpec = {
  version: 1, rows: ["region", "city"], columns: [],
  values: [{ field: "sales", agg: "sum", alias: "Sales" }],
};

describe("VCL parity semantics", () => {
  it("percentOfParentRowTotal shares within parent group", () => {
    const r = pivot(table, { ...base, values: [{ ...base.values[0]!, showAs: "percentOfParentRowTotal" }] });
    const northA = r.rowKeys.findIndex((k) => k[1] === "A");
    expect(r.cells[northA * r.columnCount]).toBeCloseTo(0.25);
  });
  it("index show-as", () => {
    const r = pivot(table, { version: 1, rows: ["region"], columns: ["city"],
      values: [{ field: "sales", agg: "sum", alias: "Sales", showAs: "index" }] });
    const north = r.rowKeys.findIndex((k) => k[0] === "North");
    const a = r.columnKeys.findIndex((k) => k[0] === "A");
    expect(r.cells[north * r.columnCount + a]).toBeCloseTo(1.6875);
  });
  it("topN Others merges dropped rows", () => {
    const r = pivot(table, { version: 1, rows: ["region"], columns: [],
      values: base.values, topN: 2, topNOthers: true });
    const others = r.rowKeys.findIndex((k) => k[0] === "Others");
    expect(others).toBeGreaterThan(-1);
    expect(r.cells[others * r.columnCount]).toBe(75);
  });
  it("summaryFilter keeps groups by total", () => {
    const r = pivot(table, { version: 1, rows: ["region"], columns: [],
      values: base.values, summaryFilter: { measure: "Sales", op: "gte", value: 200 } });
    expect(r.rowKeys.map((k) => k[0])).toEqual(expect.arrayContaining(["North", "South"]));
    expect(r.rowKeys.map((k) => k[0])).not.toContain("East");
  });
  it("date-quarter and date-week grouping", () => {
    const q = pivot(table, { version: 1, rows: ["Q"], columns: [], values: base.values,
      groups: [{ field: "month", as: "Q", kind: "date-quarter" }] });
    expect(q.rowKeys.map((k) => k[0])).toContain("2026-Q2");
    const w = pivot(table, { version: 1, rows: ["W"], columns: [], values: base.values,
      groups: [{ field: "month", as: "W", kind: "date-week" }] });
    expect(w.rowKeys[0]![0]).toMatch(/2026-W\d{2}/);
  });
});

describe("VCL parity batch 2", () => {
  it("custom summary via registered function", () => {
    const r = pivot(table, { version: 1, rows: ["region"], columns: [],
      values: [{ field: "sales", agg: "sum", alias: "Range", customAgg: "range" }] },
      { customAggregators: { range: (v) => Math.max(...v) - Math.min(...v) } });
    const north = r.rowKeys.findIndex((k) => k[0] === "North");
    expect(r.cells[north * r.columnCount]).toBe(200);
  });
  it("custom totals: subtotal uses avg instead of sum", () => {
    const r = pivot(table, { ...base, subtotals: true, subtotalAgg: { Sales: "avg" } });
    const sub = r.rowKeys.findIndex((k) => k[1] === "North Subtotal");
    expect(r.cells[sub * r.columnCount]).toBe(200); // avg(100,300)
  });
  it("multi-level subtotals for three row dimensions", () => {
    const t = ColumnarTable.fromRows([
      { a: "X", b: "P", c: "1", v: 10 }, { a: "X", b: "P", c: "2", v: 20 },
      { a: "X", b: "Q", c: "1", v: 5 }, { a: "Y", b: "P", c: "1", v: 7 },
    ]);
    const r = pivot(t, { version: 1, rows: ["a", "b", "c"], columns: [],
      values: [{ field: "v", agg: "sum", alias: "V" }], subtotals: true });
    const subs = r.rowKeys.filter((_, i) => r.rowKinds[i] === "subtotal");
    expect(subs.length).toBeGreaterThanOrEqual(3);
    expect(r.rowKeys.some((k) => k[2] === "P Subtotal")).toBe(true);
    expect(r.rowKeys.some((k) => k[1] === "X Subtotal")).toBe(true);
  });
  it("measure-in-rows", () => {
    const r = pivot(table, { version: 1, rows: ["region"], columns: [],
      values: [{ field: "sales", agg: "sum", alias: "Sales" },
               { field: "sales", agg: "avg", alias: "Avg" }],
      valuesPosition: "rows" });
    expect(r.rowKeys.some((k) => k[1] === "Avg")).toBe(true);
    expect(r.columnCount).toBe(2); // value + row grand total
  });
});
