import { describe, expect, it } from "vitest";
import {
  ColumnarTable,
  cellAt,
  deserializeTable,
  pivot,
  serializeTable,
  validatePivotSpec,
  type PivotSpec,
} from "../src/index.js";

const rows = [
  { Region: "North", Channel: "Online", Sales: 100, Profit: 30 },
  { Region: "North", Channel: "Retail", Sales: 50, Profit: 10 },
  { Region: "South", Channel: "Online", Sales: 200, Profit: 80 },
];
const full = ColumnarTable.fromRows(rows);
const spec: PivotSpec = {
  version: 1,
  rows: ["Region"],
  columns: [],
  values: [{ field: "Profit", agg: "sum", alias: "Profit" }],
};

describe("projection pushdown", () => {
  it("subset keeps known schema; unloaded field diagnoses CC032, unknown CC010", () => {
    const subset = full.selectColumns(["Region", "Sales"]);
    expect(subset.fieldNames).toEqual(["Region", "Sales"]);
    expect(subset.knownFieldNames).toEqual([
      "Region", "Channel", "Sales", "Profit",
    ]);
    expect(subset.isLoaded("Profit")).toBe(false);
    expect(subset.isKnownField("Profit")).toBe(true);
    expect(subset.missingFields(["Region", "Profit", "Profit"])).toEqual(["Profit"]);

    const diags = validatePivotSpec(spec, subset);
    expect(diags.map((d) => d.code)).toContain("CC032");
    expect(diags.find((d) => d.code === "CC032")!.hint).toContain("columns=Profit");
    expect(() => pivot(subset, spec)).toThrow(/CC032/);

    const unknown = validatePivotSpec(
      { ...spec, values: [{ field: "Nope", agg: "sum" }] },
      subset,
    );
    expect(unknown.map((d) => d.code)).toContain("CC010");
    expect(unknown.map((d) => d.code)).not.toContain("CC032");
  });

  it("mergeColumns late-fetches a column chunk without refetching the table", () => {
    const subset = full.selectColumns(["Region", "Sales"]);
    const chunk = full.selectColumns(["Profit"]);
    const merged = subset.mergeColumns(chunk);
    expect(merged.isLoaded("Profit")).toBe(true);
    // Original table is unchanged (immutable merge).
    expect(subset.isLoaded("Profit")).toBe(false);
    const result = pivot(merged, spec);
    expect(cellAt(result, 0, 0)).toBe(40); // North profit 30+10
    expect(cellAt(result, 1, 0)).toBe(80); // South
  });

  it("appendColumn from raw values; row misalignment is rejected", () => {
    const subset = full.selectColumns(["Region"]);
    const merged = subset.appendColumn("Profit", [30, 10, 80]);
    expect(cellAt(pivot(merged, spec), 0, 0)).toBe(40);
    expect(() => subset.appendColumn("Profit", [1, 2])).toThrow(/expected 3/);
    const wrongRows = ColumnarTable.fromRows([{ Profit: 1 }]);
    expect(() => subset.mergeColumns(wrongRows)).toThrow(/row-aligned/);
  });

  it("withKnownFields declares schema for a subset-loaded extract", () => {
    const subset = ColumnarTable.fromRows(
      rows.map(({ Region, Sales }) => ({ Region, Sales })),
    ).withKnownFields(["Region", "Channel", "Sales", "Profit"]);
    expect(validatePivotSpec(spec, subset).map((d) => d.code)).toContain("CC032");
  });

  it("known schema survives worker serialization", () => {
    const subset = full.selectColumns(["Region", "Sales"]);
    const { data } = serializeTable(subset);
    const back = deserializeTable(data);
    expect(back.knownFieldNames).toEqual(full.knownFieldNames);
    expect(back.isLoaded("Profit")).toBe(false);
    expect(validatePivotSpec(spec, back).map((d) => d.code)).toContain("CC032");
  });
});
