import { describe, expect, it } from "vitest";
import { ColumnarTable, cellAt, exportCsv, pivot } from "../src/index.js";

const table = ColumnarTable.fromRows([
  { region: "North", cat: "A", month: "2026-01-15", price: 100, cost: 60 },
  { region: "North", cat: "B", month: "2026-01-20", price: 50, cost: 20 },
  { region: "North", cat: "A", month: "2026-02-10", price: 200, cost: 90 },
  { region: "South", cat: "A", month: "2026-01-05", price: 80, cost: 30 },
]);

describe("M3 pivot features", () => {
  it("subtotals per group with row kinds", () => {
    const result = pivot(table, {
      version: 1, rows: ["region", "cat"], columns: [],
      values: [{ field: "price", agg: "sum", alias: "Price" }],
      subtotals: true,
    });
    expect(result.rowKinds).toContain("subtotal");
    const subIndex = result.rowKeys.findIndex((k) => k[1] === "North Subtotal");
    expect(cellAt(result, subIndex, 0)).toBe(350);
    expect(result.rowKinds[result.rowCount - 1]).toBe("grandTotal");
  });

  it("collapsed groups hide detail, keep subtotal", () => {
    const result = pivot(table, {
      version: 1, rows: ["region", "cat"], columns: [],
      values: [{ field: "price", agg: "sum", alias: "Price" }],
      collapsedGroups: ["North"],
    });
    expect(result.rowKeys.some((k) => k[0] === "North" && k[1] === "A")).toBe(false);
    expect(result.rowKeys.some((k) => k[1] === "North Subtotal")).toBe(true);
    expect(result.rowKeys.some((k) => k[0] === "South")).toBe(true);
  });

  it("calculated fields from measure aliases", () => {
    const result = pivot(table, {
      version: 1, rows: ["region"], columns: [],
      values: [
        { field: "price", agg: "sum", alias: "Price" },
        { field: "cost", agg: "sum", alias: "Cost" },
      ],
      calculatedFields: [{ name: "Margin", expression: "(Price - Cost) / Price" }],
    });
    expect(result.measureNames).toContain("Margin");
    const north = result.rowKeys.findIndex((k) => k[0] === "North");
    expect(cellAt(result, north, 2)).toBeCloseTo(180 / 350, 10);
  });

  it("date-month grouping dimension", () => {
    const result = pivot(table, {
      version: 1, rows: [], columns: ["Month"],
      groups: [{ field: "month", as: "Month", kind: "date-month" }],
      values: [{ field: "price", agg: "sum", alias: "Price" }],
    });
    expect(result.columnKeys.flat()).toContain("2026-01");
    expect(result.columnKeys.flat()).toContain("2026-02");
  });

  it("number-bin grouping", () => {
    const result = pivot(table, {
      version: 1, rows: ["PriceBand"], columns: [],
      groups: [{ field: "price", as: "PriceBand", kind: "number-bin", binSize: 100 }],
      values: [{ field: "*", agg: "count", alias: "Rows" }],
    });
    expect(result.rowKeys.flat()).toContain("0–99");
    expect(result.rowKeys.flat()).toContain("200–299");
  });

  it("CSV export carries headers and totals", () => {
    const result = pivot(table, {
      version: 1, rows: ["region"], columns: [],
      values: [{ field: "price", agg: "sum", alias: "Price" }],
    });
    const csv = exportCsv(result);
    expect(csv).toContain("North,350");
    expect(csv).toContain("Grand Total,430");
  });
});
