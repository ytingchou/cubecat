import { describe, expect, it } from "vitest";
import {
  ColumnarTable,
  TableBuilder,
  pivot,
  type PivotResult,
  type PivotSpec,
  type ShowAs,
} from "../src/index.js";

/**
 * Memory-budget guard + sparse aggregation (external review P0):
 * dense state is O(measures x rowGroups x colGroups), so a few
 * hundred KB of high-cardinality data used to allocate gigabytes.
 * Over the state budget the kernel aggregates sparsely (Map of
 * non-empty cells); over the result budget it throws CC033 with a
 * repair hint instead of crashing the tab.
 */

function expectSameResult(actual: PivotResult, expected: PivotResult, label = "") {
  expect(actual.rowKeys, label).toEqual(expected.rowKeys);
  expect(actual.columnKeys, label).toEqual(expected.columnKeys);
  expect(actual.rowKinds, label).toEqual(expected.rowKinds);
  expect(actual.exactText ?? null, label).toEqual(expected.exactText ?? null);
  expect(actual.cells.length, label).toBe(expected.cells.length);
  for (let i = 0; i < expected.cells.length; i++) {
    const a = actual.cells[i]!;
    const e = expected.cells[i]!;
    if (!(Object.is(a, e) || (Number.isNaN(a) && Number.isNaN(e)))) {
      throw new Error(`cells[${i}] [${label}]: sparse=${a} dense=${e}`);
    }
  }
}

describe("sparse aggregation + memory guard", () => {
  it("review case: 10k x 10k high-cardinality throws CC033, no GB allocation", () => {
    const rows = Array.from({ length: 10_000 }, (_, i) => ({
      a: `A${i}`,
      b: `B${i}`,
      v: 1,
    }));
    const table = ColumnarTable.fromRows(rows);
    const spec: PivotSpec = {
      version: 1,
      rows: ["a"],
      columns: ["b"],
      values: [{ field: "v", agg: "sum" }],
    };
    const started = performance.now();
    let message = "";
    try {
      pivot(table, spec);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
      expect((error as { code?: string }).code).toBe("CC033");
    }
    expect(message).toContain("[CC033]");
    expect(message).toContain("Hint:");
    expect(message).toContain("topN");
    // Guard fires before aggregation: milliseconds, not an OOM.
    expect(performance.now() - started).toBeLessThan(5_000);
  });

  it("review case with topN: sparse path returns correct result", () => {
    const rows = Array.from({ length: 10_000 }, (_, i) => ({
      a: `A${i}`,
      b: `B${i}`,
      v: 1,
    }));
    const table = ColumnarTable.fromRows(rows);
    const result = pivot(table, {
      version: 1,
      rows: ["a"],
      columns: ["b"],
      values: [{ field: "v", agg: "sum" }],
      topN: 10,
      topNOthers: true,
    });
    expect(result.stats.execution).toBe("sparse");
    expect(result.rowCount).toBe(12); // 10 + Others + grand total
    expect(result.columnCount).toBe(10_001);
    // Grand total and Others row total are exact.
    const lastCol = result.columnCount - 1;
    expect(result.cells[(result.rowCount - 1) * result.columnCount + lastCol]).toBe(
      10_000,
    );
    expect(result.cells[10 * result.columnCount + lastCol]).toBe(9_990);
    expect(result.rowKeys[10]).toEqual(["Others"]);
    // Diagonal cells of kept rows are 1, off-diagonal blank (NaN).
    const kept = result.rowKeys[0]![0] as string;
    const diagCol = Number(kept.slice(1));
    expect(result.cells[diagCol]).toBe(1);
    expect(Number.isNaN(result.cells[(diagCol + 1) % 10_000]!)).toBe(true);
  });

  it("summaryFilter that does not shrink enough still throws CC033", () => {
    const rows = Array.from({ length: 3_000 }, (_, i) => ({
      a: `A${i}`,
      b: `B${i}`,
      v: 1,
    }));
    const table = ColumnarTable.fromRows(rows);
    expect(() =>
      pivot(
        table,
        {
          version: 1,
          rows: ["a"],
          columns: ["b"],
          values: [{ field: "v", agg: "sum", alias: "V" }],
          summaryFilter: { measure: "V", op: "gte", value: 1 },
        },
        { maxResultBytes: 1024 * 1024 },
      ),
    ).toThrow(/CC033/);
  });

  it("raising maxResultBytes allows a large-but-affordable result", () => {
    const rows = Array.from({ length: 2_000 }, (_, i) => ({
      a: `A${i}`,
      b: `B${i}`,
      v: 2,
    }));
    const table = ColumnarTable.fromRows(rows);
    const spec: PivotSpec = {
      version: 1,
      rows: ["a"],
      columns: ["b"],
      values: [{ field: "v", agg: "sum" }],
    };
    // 2001x2001 result = ~32 MiB cells; state estimate ~48 MiB.
    const sparseResult = pivot(table, spec, {
      maxStateBytes: 1024 * 1024,
      maxResultBytes: 64 * 1024 * 1024,
    });
    expect(sparseResult.stats.execution).toBe("sparse");
    expect(sparseResult.cells[0]).toBe(2);
    expect(
      sparseResult.cells[
        (sparseResult.rowCount - 1) * sparseResult.columnCount +
          sparseResult.columnCount -
          1
      ],
    ).toBe(4_000);
    const denseResult = pivot(table, spec, {
      maxResultBytes: 64 * 1024 * 1024,
    });
    expect(denseResult.stats.execution).toBe("dense");
    expectSameResult(sparseResult, denseResult, "2k-diagonal");
  });

  it("forced sparse equals dense across aggregators and show-as", () => {
    const rows = Array.from({ length: 2_000 }, (_, i) => ({
      r: `R${i % 37}`,
      c: `C${(i * 7) % 23}`,
      v: (i * 37) % 91,
      w: (i * 13) % 53,
    }));
    const table = ColumnarTable.fromRows(rows);
    const aggs = [
      "sum",
      "count",
      "countDistinct",
      "avg",
      "min",
      "max",
      "median",
      "stddev",
      "variance",
      "first",
      "last",
    ] as const;
    for (const agg of aggs) {
      const spec: PivotSpec = {
        version: 1,
        rows: ["r"],
        columns: ["c"],
        values: [{ field: "v", agg, alias: "V" }],
      };
      const dense = pivot(table, spec);
      const sparse = pivot(table, spec, { maxStateBytes: 1 });
      expect(sparse.stats.execution).toBe("sparse");
      expectSameResult(sparse, dense, `agg-${agg}`);
    }
    const showAsList: ShowAs[] = [
      "value",
      "percentOfGrandTotal",
      "percentOfRowTotal",
      "percentOfColumnTotal",
      "runningTotalDown",
      "runningTotalAcross",
      "differenceFromPreviousRow",
      "percentDifferenceFromPreviousRow",
      "rankInColumn",
      "rankInRow",
      "percentOfParentRowTotal",
      "percentOfParentColumnTotal",
      "index",
    ];
    for (const showAs of showAsList) {
      const spec: PivotSpec = {
        version: 1,
        rows: ["r"],
        columns: ["c"],
        values: [
          { field: "v", agg: "sum", alias: "V", showAs },
          { field: "w", agg: "avg", alias: "W", showAs },
        ],
      };
      expectSameResult(
        pivot(table, spec, { maxStateBytes: 1 }),
        pivot(table, spec),
        `showAs-${showAs}`,
      );
    }
    // Layout / ordering / reduction variants on the sparse path.
    const variants: Array<[string, PivotSpec]> = [
      [
        "outer",
        {
          version: 1,
          rows: ["r"],
          columns: ["c"],
          valuesPosition: "outer",
          values: [
            { field: "v", agg: "sum", alias: "V" },
            { field: "w", agg: "sum", alias: "W" },
          ],
        },
      ],
      [
        "topNOthers",
        {
          version: 1,
          rows: ["r"],
          columns: ["c"],
          topN: 5,
          topNOthers: true,
          values: [{ field: "v", agg: "sum", alias: "V" }],
        },
      ],
      [
        "topNOthers-showAs",
        {
          version: 1,
          rows: ["r"],
          columns: ["c"],
          topN: 5,
          topNOthers: true,
          values: [
            { field: "v", agg: "sum", alias: "V", showAs: "percentOfGrandTotal" },
          ],
        },
      ],
      [
        "summaryFilter",
        {
          version: 1,
          rows: ["r"],
          columns: ["c"],
          summaryFilter: { measure: "V", op: "gt", value: 2000 },
          values: [{ field: "v", agg: "sum", alias: "V" }],
        },
      ],
      [
        "rowSort+colSort",
        {
          version: 1,
          rows: ["r"],
          columns: ["c"],
          rowSort: { by: "V", direction: "desc" },
          columnSort: { by: "key", direction: "desc" },
          values: [{ field: "v", agg: "sum", alias: "V" }],
        },
      ],
      [
        "totals-off",
        {
          version: 1,
          rows: ["r"],
          columns: ["c"],
          totals: { rowGrandTotal: false, columnGrandTotal: false },
          values: [{ field: "v", agg: "sum", alias: "V" }],
        },
      ],
      [
        "subtotals",
        {
          version: 1,
          rows: ["r", "c"],
          columns: [],
          subtotals: true,
          values: [{ field: "v", agg: "sum", alias: "V" }],
        },
      ],
    ];
    for (const [label, spec] of variants) {
      expectSameResult(
        pivot(table, spec, { maxStateBytes: 1 }),
        pivot(table, spec),
        label,
      );
    }
  });

  it("sparse decimal exactText matches dense", () => {
    const builder = new TableBuilder(["r", "c", "PRICE"], {
      fieldTypes: { PRICE: { type: "decimal", precision: 20, scale: 6 } },
    });
    for (let i = 0; i < 1_000; i++) {
      builder.appendRow([
        `R${i % 29}`,
        `C${i % 17}`,
        `${i * 12345}.${String(i % 1_000_000).padStart(6, "0")}`,
      ]);
    }
    const table = builder.build();
    const spec: PivotSpec = {
      version: 1,
      rows: ["r"],
      columns: ["c"],
      values: [{ field: "PRICE", agg: "sum", alias: "Price" }],
    };
    const sparse = pivot(table, spec, { maxStateBytes: 1 });
    expect(sparse.stats.execution).toBe("sparse");
    expectSameResult(sparse, pivot(table, spec), "decimal-sparse");
  });

  it("dense path unchanged under default budgets (stats report dense)", () => {
    const table = ColumnarTable.fromRows([
      { r: "A", c: "x", v: 1 },
      { r: "B", c: "y", v: 2 },
    ]);
    const result = pivot(table, {
      version: 1,
      rows: ["r"],
      columns: ["c"],
      values: [{ field: "v", agg: "sum" }],
    });
    expect(result.stats.execution).toBe("dense");
    expect(result.stats.estimatedStateBytes).toBeGreaterThan(0);
  });
});
