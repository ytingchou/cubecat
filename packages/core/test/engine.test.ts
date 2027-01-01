import { describe, expect, it } from "vitest";
import {
  ColumnarTable,
  PivotEngine,
  drillThrough,
  pivot,
  type PivotResult,
  type PivotSpec,
} from "../src/index.js";

const table = ColumnarTable.fromRows([
  { region: "North", cat: "A", month: "202501", price: 100, cost: 60 },
  { region: "North", cat: "B", month: "202501", price: 50, cost: 20 },
  { region: "North", cat: "A", month: "202502", price: 200, cost: 90 },
  { region: "South", cat: "A", month: "202501", price: 80, cost: 30 },
  { region: "South", cat: "B", month: "202502", price: 40, cost: 10 },
  { region: "East", cat: "A", month: "202502", price: 10, cost: 5 },
]);

const baseSpec: PivotSpec = {
  version: 1,
  rows: ["region", "cat"],
  columns: ["month"],
  values: [
    { field: "price", agg: "sum", alias: "Price" },
    { field: "cost", agg: "sum", alias: "Cost" },
  ],
};

function expectSameResult(actual: PivotResult, expected: PivotResult) {
  expect(actual.rowKeys).toEqual(expected.rowKeys);
  expect(actual.columnKeys).toEqual(expected.columnKeys);
  expect(actual.measureNames).toEqual(expected.measureNames);
  expect(actual.rowCount).toBe(expected.rowCount);
  expect(actual.columnCount).toBe(expected.columnCount);
  expect(actual.rowKinds).toEqual(expected.rowKinds);
  expect(actual.hasRowGrandTotal).toBe(expected.hasRowGrandTotal);
  expect(actual.hasColumnGrandTotal).toBe(expected.hasColumnGrandTotal);
  expect(actual.valuesPosition).toBe(expected.valuesPosition);
  expect([...actual.cells]).toEqual([...expected.cells]);
}

describe("PivotEngine incremental recompute", () => {
  it("showAs-only change reuses aggregation and matches pivot()", () => {
    const engine = new PivotEngine(table);
    const first = engine.pivot(baseSpec);
    expectSameResult(first, pivot(table, baseSpec));
    expect(engine.stats.fullComputes).toBe(1);

    const percentSpec: PivotSpec = {
      ...baseSpec,
      values: [
        { field: "price", agg: "sum", alias: "Price", showAs: "percentOfGrandTotal" },
        { field: "cost", agg: "sum", alias: "Cost", showAs: "percentOfRowTotal" },
      ],
    };
    const second = engine.pivot(percentSpec);
    expect(engine.stats.fullComputes).toBe(1);
    expect(engine.stats.cacheHits).toBe(1);
    expectSameResult(second, pivot(table, percentSpec));

    const rankSpec: PivotSpec = {
      ...baseSpec,
      values: [
        { field: "price", agg: "sum", alias: "Price", showAs: "rankInColumn" },
        { field: "cost", agg: "sum", alias: "Cost", showAs: "runningTotalDown" },
      ],
    };
    expectSameResult(engine.pivot(rankSpec), pivot(table, rankSpec));
    expect(engine.stats.fullComputes).toBe(1);
  });

  it("sort/topN/layout/calc/subtotal/collapse changes stay cached", () => {
    const engine = new PivotEngine(table);
    engine.pivot(baseSpec);
    const variants: PivotSpec[] = [
      { ...baseSpec, rowSort: { by: "Price", direction: "desc" } },
      { ...baseSpec, rowSort: { by: "key", direction: "desc" } },
      { ...baseSpec, columnSort: { by: "key", direction: "desc" } },
      { ...baseSpec, topN: 2 },
      { ...baseSpec, valuesPosition: "outer" },
      {
        ...baseSpec,
        calculatedFields: [{ name: "Margin", expression: "(Price - Cost) / Price" }],
      },
      { ...baseSpec, subtotals: true },
      { ...baseSpec, subtotals: "top" },
      { ...baseSpec, collapsedGroups: ["North"] },
      { ...baseSpec, totals: { rowGrandTotal: false, columnGrandTotal: false } },
      {
        ...baseSpec,
        valuesPosition: "outer",
        subtotals: true,
        calculatedFields: [{ name: "Margin", expression: "Price - Cost" }],
      },
    ];
    for (const spec of variants) {
      expectSameResult(engine.pivot(spec), pivot(table, spec));
    }
    expect(engine.stats.fullComputes).toBe(1);
    expect(engine.stats.cacheHits).toBe(variants.length);
  });

  it("aggregation-key change recomputes", () => {
    const engine = new PivotEngine(table);
    engine.pivot(baseSpec);
    const filtered: PivotSpec = {
      ...baseSpec,
      filters: [{ field: "region", op: "neq", value: "East" }],
    };
    expectSameResult(engine.pivot(filtered), pivot(table, filtered));
    expect(engine.stats.fullComputes).toBe(2);
    // Back to the first key: still cached.
    engine.pivot(baseSpec);
    expect(engine.stats.fullComputes).toBe(2);
  });

  it("returned results are independent copies", () => {
    const engine = new PivotEngine(table);
    const a = engine.pivot(baseSpec);
    a.cells[0] = -999;
    const b = engine.pivot(baseSpec);
    expect(b.cells[0]).not.toBe(-999);
  });
});

describe("drillThrough", () => {
  it("returns detail rows behind a cell with total count", () => {
    const result = drillThrough(table, baseSpec, ["North", "A"], ["202501"]);
    expect(result.total).toBe(1);
    expect(result.rows[0]).toMatchObject({ region: "North", price: 100 });
  });

  it("subtotal key drills the whole group; limit caps rows not total", () => {
    const result = drillThrough(
      table,
      baseSpec,
      ["North", "North Subtotal"],
      ["Grand Total"],
      2,
    );
    expect(result.total).toBe(3);
    expect(result.rows).toHaveLength(2);
  });

  it("applies spec filters", () => {
    const spec: PivotSpec = {
      ...baseSpec,
      filters: [{ field: "cat", op: "eq", value: "A" }],
    };
    const result = drillThrough(table, spec, ["North"], ["202501"]);
    expect(result.total).toBe(1);
    expect(result.rows[0]!.cat).toBe("A");
  });

  it("outer layout column key with measure level works", () => {
    const spec: PivotSpec = { ...baseSpec, valuesPosition: "outer" };
    const result = drillThrough(table, spec, ["South", "B"], ["Price", "202502"]);
    expect(result.total).toBe(1);
    expect(result.rows[0]!.price).toBe(40);
  });
});
