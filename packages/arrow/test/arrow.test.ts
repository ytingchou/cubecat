import { describe, expect, it } from "vitest";
import { tableFromArrays, tableToIPC } from "apache-arrow";
import { cellAt, pivot } from "@cubecat/core";
import { fromArrowIPC, fromArrowTable } from "../src/index.js";

describe("arrow adapter", () => {
  it("converts an Arrow table and pivots it", () => {
    const arrow = tableFromArrays({
      region: ["N", "N", "S"],
      amount: Float64Array.from([10, 5, 7]),
    });
    const table = fromArrowTable(arrow);
    const result = pivot(table, {
      version: 1,
      rows: ["region"],
      columns: [],
      values: [{ field: "amount", agg: "sum" }],
    });
    expect(cellAt(result, 0, 0)).toBe(15);
    expect(cellAt(result, 1, 0)).toBe(7);
  });

  it("round-trips Arrow IPC bytes", async () => {
    const arrow = tableFromArrays({
      region: ["N", "S"],
      amount: Float64Array.from([3, 4]),
    });
    const bytes = tableToIPC(arrow, "stream");
    const table = await fromArrowIPC(
      (async function* () {
        yield bytes;
      })(),
    );
    expect(table.rowCount).toBe(2);
    expect(table.column("amount").type).toBe("number");
  });
});

describe("arrow zero-copy", () => {
  it("adopts numeric buffers without copying", () => {
    const arrow = tableFromArrays({
      region: ["N", "N", "S"],
      amount: Float64Array.from([10, 5, 7]),
    });
    const table = fromArrowTable(arrow);
    const arrowBuffer = arrow.getChild("amount")!.data[0]!.values.buffer;
    expect(table.column("amount").values.buffer).toBe(arrowBuffer);
    const result = pivot(table, {
      version: 1,
      rows: ["region"],
      columns: [],
      values: [{ field: "amount", agg: "sum" }],
    });
    expect(cellAt(result, 0, 0)).toBe(15);
  });
});
