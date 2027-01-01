import { describe, expect, it } from "vitest";
import { ColumnarTable, cellAt, pivot, validatePivotSpec } from "../src/index.js";

const sales = [
  { region: "North", product: "A", channel: "Online", amount: 100, qty: 2 },
  { region: "North", product: "B", channel: "Online", amount: 50, qty: 1 },
  { region: "North", product: "A", channel: "Retail", amount: 30, qty: 1 },
  { region: "South", product: "A", channel: "Online", amount: 200, qty: 4 },
  { region: "South", product: "B", channel: "Retail", amount: 20, qty: 1 },
];

describe("pivot kernel", () => {
  it("aggregates rows × columns with grand totals", () => {
    const table = ColumnarTable.fromRows(sales);
    const result = pivot(table, {
      version: 1,
      rows: ["region"],
      columns: ["product"],
      values: [{ field: "amount", agg: "sum" }],
    });
    expect(result.rowKeys).toEqual([["North"], ["South"]]);
    expect(result.columnKeys).toEqual([["A"], ["B"]]);
    // North: A=130 B=50 total=180 ; South: A=200 B=20 total=220 ; grand=400
    expect(cellAt(result, 0, 0)).toBe(130);
    expect(cellAt(result, 0, 1)).toBe(50);
    expect(cellAt(result, 0, 2)).toBe(180);
    expect(cellAt(result, 1, 0)).toBe(200);
    expect(cellAt(result, 2, 2)).toBe(400);
    expect(result.cells).toBeInstanceOf(Float64Array);
  });

  it("keeps empty intersections as NaN, not 0 (Excel blank semantics)", () => {
    const table = ColumnarTable.fromRows(sales);
    const result = pivot(table, {
      version: 1,
      rows: ["region", "channel"],
      columns: ["product"],
      values: [{ field: "amount", agg: "sum" }],
    });
    const southRetail = result.rowKeys.findIndex(
      (k) => k[0] === "South" && k[1] === "Retail",
    );
    expect(Number.isNaN(cellAt(result, southRetail, 0))).toBe(true); // no A
    expect(cellAt(result, southRetail, 1)).toBe(20);
  });

  it("supports avg, countDistinct, filters and percentOfGrandTotal", () => {
    const table = ColumnarTable.fromRows(sales);
    const result = pivot(table, {
      version: 1,
      rows: ["region"],
      columns: [],
      values: [
        { field: "amount", agg: "avg", alias: "Avg amount" },
        { field: "product", agg: "countDistinct", alias: "Products" },
        { field: "amount", agg: "sum", alias: "Share", showAs: "percentOfGrandTotal" },
      ],
      filters: [{ field: "channel", op: "eq", value: "Online" }],
    });
    expect(cellAt(result, 0, 0)).toBe(75); // North online avg (100+50)/2
    expect(cellAt(result, 0, 1)).toBe(2);
    expect(cellAt(result, 0, 2)).toBeCloseTo(150 / 350);
    expect(result.stats.filteredRows).toBe(3);
  });

  it("sorts by measure and applies Top N", () => {
    const table = ColumnarTable.fromRows(sales);
    const result = pivot(table, {
      version: 1,
      rows: ["region"],
      columns: [],
      values: [{ field: "amount", agg: "sum", alias: "Total" }],
      rowSort: { by: "Total", direction: "desc" },
      topN: 1,
    });
    expect(result.rowKeys).toEqual([["South"]]);
  });

  it("dictionary-encodes dimensions (memory contract)", () => {
    const rows = Array.from({ length: 100_000 }, (_, i) => ({
      region: ["N", "S", "E", "W"][i % 4],
      amount: i % 97,
    }));
    const table = ColumnarTable.fromRows(rows);
    expect(table.column("region").dictionary).toHaveLength(4);
    // 100k rows × (4B code + 8B value + 1B null) × 2 cols ≈ 2.6 MB ceiling
    expect(table.memoryBytes()).toBeLessThan(3_000_000);
  });

  it("validates specs with agent-actionable diagnostics", () => {
    const table = ColumnarTable.fromRows(sales);
    const diagnostics = validatePivotSpec(
      {
        version: 1,
        rows: ["nope"],
        columns: [],
        values: [{ field: "region", agg: "sum" }],
      },
      table,
    );
    expect(diagnostics.map((d) => d.code)).toContain("CC010");
    expect(diagnostics.map((d) => d.code)).toContain("CC022");
    expect(diagnostics[0]?.hint).toContain("region");
  });
});

describe("valuesPosition outer (double header)", () => {
  it("lays out Measure → Month blocks with per-measure totals", () => {
    const table = ColumnarTable.fromRows([
      { region: "N", month: "202501", price: 10, cost: 6 },
      { region: "N", month: "202502", price: 20, cost: 9 },
      { region: "S", month: "202501", price: 5, cost: 2 },
    ]);
    const result = pivot(table, {
      version: 1,
      rows: ["region"],
      columns: ["month"],
      values: [
        { field: "price", agg: "sum", alias: "Price" },
        { field: "cost", agg: "sum", alias: "Cost" },
      ],
      valuesPosition: "outer",
    });
    // Columns: Price[202501,202502,Total] Cost[202501,202502,Total]
    expect(result.columnCount).toBe(6);
    expect(result.columnKeys[0]).toEqual(["Price", "202501"]);
    expect(result.columnKeys[2]).toEqual(["Cost", "202501"]);
    expect(cellAt(result, 0, 0)).toBe(10);
    expect(cellAt(result, 0, 1)).toBe(20);
    expect(cellAt(result, 0, 2)).toBe(30); // Price total
    expect(cellAt(result, 0, 3)).toBe(6);
    expect(cellAt(result, 0, 5)).toBe(15); // Cost total
    expect(Number.isNaN(cellAt(result, 1, 1))).toBe(true); // S has no 202502
  });
});
