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

describe("arrow decimal128", () => {
  it("converts scaled words to exact decimal strings", async () => {
    const { decimalWordsToString } = await import("../src/index.js");
    // 9007199254740993.000001 scaled by 1e6, as 4 LE Uint32 words
    let scaled = 9007199254740993000001n;
    const words = new Uint32Array(4);
    for (let i = 0; i < 4; i++) {
      words[i] = Number(scaled & 0xffffffffn);
      scaled >>= 32n;
    }
    expect(decimalWordsToString(words, 6)).toBe("9007199254740993.000001");
    expect(decimalWordsToString(new Uint32Array([0xffffffff, 0xffffffff, 0xffffffff, 0xffffffff]), 6)).toBe("-0.000001");
    expect(decimalWordsToString(new Uint32Array([42, 0, 0, 0]), 0)).toBe("42");
  });
});
