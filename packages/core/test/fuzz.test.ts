import { describe, expect, it } from "vitest";
import {
  ColumnarTable,
  pivot,
  type PivotSpec,
  type Scalar,
} from "../src/index.js";

/**
 * Property/fuzz tests: random datasets + random PivotSpecs checked
 * against a deliberately naive row-object oracle (sum/count, value
 * mode). Deterministic seeded PRNG — a failure prints its seed and
 * spec so the case reproduces exactly.
 */
function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Row = Record<string, Scalar>;

function generateCase(seed: number): { rows: Row[]; spec: PivotSpec } {
  const rand = mulberry32(seed);
  const pick = <T,>(items: T[]): T => items[Math.floor(rand() * items.length)]!;
  const dimCardinality = () => 2 + Math.floor(rand() * 7); // 2..8
  const dims = ["d0", "d1", "d2"].map((name) => ({
    name,
    members: Array.from({ length: dimCardinality() }, (_, i) => `${name}-${i}`),
  }));
  const rowCount = 20 + Math.floor(rand() * 200);
  const rows: Row[] = Array.from({ length: rowCount }, () => ({
    d0: rand() < 0.05 ? null : pick(dims[0]!.members),
    d1: rand() < 0.05 ? null : pick(dims[1]!.members),
    d2: rand() < 0.05 ? null : pick(dims[2]!.members),
    v0: Math.round((rand() * 2000 - 1000) * 100) / 100,
    v1: Math.floor(rand() * 100) - 50,
  }));

  const shuffled = [...dims].sort(() => rand() - 0.5);
  const rowDimCount = Math.floor(rand() * 3); // 0..2
  const colDimCount = Math.floor(rand() * 3);
  const spec: PivotSpec = {
    version: 1,
    rows: shuffled.slice(0, rowDimCount).map((d) => d.name),
    columns: shuffled
      .slice(rowDimCount, rowDimCount + colDimCount)
      .map((d) => d.name),
    values: Array.from({ length: 1 + Math.floor(rand() * 3) }, (_, i) => ({
      field: pick(["v0", "v1"]),
      agg: pick(["sum", "count", "avg", "min", "max"] as const),
      alias: `M${i}`,
    })),
  };
  if (rand() < 0.4) {
    spec.filters = [
      { field: pick(dims).name, op: "neq", value: pick(dims[0]!.members) },
    ];
  }
  if (rand() < 0.3) {
    spec.values = spec.values.map((v) => ({
      ...v,
      showAs: pick([
        "value",
        "percentOfGrandTotal",
        "percentOfRowTotal",
        "rankInColumn",
      ] as const),
    }));
  }
  if (rand() < 0.3 && spec.rows.length > 1) spec.subtotals = true;
  if (rand() < 0.3 && spec.values.length >= 2) {
    spec.calculatedFields = [
      { name: "Ratio", expression: "M0 / M1" },
    ];
  }
  return { rows, spec };
}

/** Naive oracle: sum/count only, value mode, inner layout. */
function naiveCell(
  rows: Row[],
  spec: PivotSpec,
  rowKey: Scalar[],
  colKey: Scalar[],
  measureIndex: number,
): number {
  const measure = spec.values[measureIndex]!;
  let sum = 0;
  let count = 0;
  for (const row of rows) {
    if (
      spec.filters?.some(
        (f) => f.op === "neq" && row[f.field] === f.value,
      )
    ) {
      continue;
    }
    const rowMatch = spec.rows.every(
      (field, i) => row[field] === rowKey[i],
    );
    const colMatch = spec.columns.every(
      (field, i) => row[field] === colKey[i],
    );
    if (!rowMatch || !colMatch) continue;
    count++;
    sum += Number(row[measure.field] ?? 0);
  }
  if (count === 0) return Number.NaN;
  return measure.agg === "count" ? count : sum;
}

describe("fuzz: random specs vs naive oracle", () => {
  it("matches oracle on 240 seeded cases (sum/count, value mode)", () => {
    let compared = 0;
    for (let seed = 1; seed <= 240; seed++) {
      const { rows, spec } = generateCase(seed);
      const table = ColumnarTable.fromRows(rows);
      let result;
      try {
        result = pivot(table, spec);
      } catch (error) {
        throw new Error(
          `seed=${seed} spec=${JSON.stringify(spec)} threw: ${String(error)}`,
        );
      }

      const comparable =
        !spec.subtotals &&
        !spec.calculatedFields &&
        spec.values.every(
          (v) =>
            (v.agg === "sum" || v.agg === "count") &&
            (v.showAs === undefined || v.showAs === "value"),
        );
      if (!comparable) continue;

      const M = spec.values.length;
      const dataRows = result.hasColumnGrandTotal
        ? result.rowCount - 1
        : result.rowCount;
      const groups = result.columnCount / M;
      const dataGroups = result.hasRowGrandTotal ? groups - 1 : groups;
      for (let r = 0; r < dataRows; r++) {
        for (let g = 0; g < dataGroups; g++) {
          for (let m = 0; m < M; m++) {
            const actual = result.cells[r * result.columnCount + g * M + m]!;
            const expected = naiveCell(
              rows,
              spec,
              result.rowKeys[r]!,
              result.columnKeys[g]!,
              m,
            );
            const bothNaN = Number.isNaN(actual) && Number.isNaN(expected);
            const close =
              Math.abs(actual - expected) <=
              1e-6 * Math.max(1, Math.abs(expected));
            if (!bothNaN && !close) {
              throw new Error(
                `seed=${seed} spec=${JSON.stringify(spec)} ` +
                  `row=${JSON.stringify(result.rowKeys[r])} ` +
                  `col=${JSON.stringify(result.columnKeys[g])} measure=${m} ` +
                  `actual=${actual} expected=${expected}`,
              );
            }
            compared++;
          }
        }
      }
    }
    expect(compared).toBeGreaterThan(1000);
  });

  it("never crashes and keeps shape invariants on all random specs", () => {
    for (let seed = 1000; seed < 1200; seed++) {
      const { rows, spec } = generateCase(seed);
      const result = pivot(ColumnarTable.fromRows(rows), spec);
      expect(result.cells.length).toBe(
        result.rowCount * result.columnCount,
      );
      expect(result.rowKinds.length).toBe(result.rowCount);
      // Contract: rowKeys covers data/subtotal rows; the grand-total
      // row (when present) is addressed by rowKinds, not a key.
      expect(result.rowKeys.length).toBeGreaterThanOrEqual(
        result.rowCount - 1,
      );
      expect(result.rowKeys.length).toBeLessThanOrEqual(result.rowCount);
    }
  });
});
