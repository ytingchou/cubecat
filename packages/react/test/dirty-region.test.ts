import { describe, expect, it } from "vitest";
import { ColumnarTable, pivot, type PivotResult, type PivotSpec } from "@cubecat/core";
import { diffPivotResults } from "../src/dirtyRegion.js";

const spec: PivotSpec = {
  version: 1,
  rows: ["region"],
  columns: ["month"],
  values: [{ field: "price", agg: "sum" }],
};
const make = (rows: Array<Record<string, unknown>>): PivotResult =>
  pivot(ColumnarTable.fromRows(rows), spec);
const base = [
  { region: "N", month: "202501", price: 10 },
  { region: "N", month: "202502", price: 20 },
  { region: "S", month: "202501", price: 7 },
  { region: "S", month: "202502", price: 8 },
];

describe("diffPivotResults", () => {
  it("reports no dirty cells for identical results", () => {
    const diff = diffPivotResults(make(base), make(base));
    expect(diff).toMatchObject({ changedCells: 0, full: false });
  });

  it("bounds the dirty region to changed cells (incl. totals)", () => {
    const changed = base.map((r, i) => (i === 0 ? { ...r, price: 11 } : r));
    const diff = diffPivotResults(make(base), make(changed));
    expect(diff.full).toBe(false);
    // N/202501 cell + its row/column/grand totals move.
    expect(diff.changedCells).toBeGreaterThanOrEqual(1);
    expect(diff.rowStart).toBe(0);
    expect(diff.columnStart).toBe(0);
    // Rects stay tight around the changed cell + totals instead of
    // one bounding box spanning the whole matrix.
    const rectCells = diff.rects.reduce(
      (n, r) => n + (r.rowEnd - r.rowStart + 1) * (r.columnEnd - r.columnStart + 1),
      0,
    );
    expect(rectCells).toBe(diff.changedCells);
  });

  it("forces full repaint on structural change", () => {
    const wider = [...base, { region: "E", month: "202501", price: 1 }];
    expect(diffPivotResults(make(base), make(wider)).full).toBe(true);
  });

  it("treats NaN blanks as equal", () => {
    const sparse = base.slice(0, 3);
    const diff = diffPivotResults(make(sparse), make(sparse));
    expect(diff.changedCells).toBe(0);
  });
});
