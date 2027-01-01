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
