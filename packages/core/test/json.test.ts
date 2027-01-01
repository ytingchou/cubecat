import { describe, expect, it } from "vitest";
import { pivot, tableFromJsonStream } from "../src/index.js";

async function* chunks(text: string, size: number) {
  for (let i = 0; i < text.length; i += size) yield text.slice(i, i + size);
}

describe("streaming JSON ingest", () => {
  const payload = JSON.stringify([
    { REGION: "North", TXN_MONTH: "202501", PRICE: "1234.567891", QTY: 3, NOTE: 'a"b,c{d}' },
    { REGION: "South", TXN_MONTH: "202502", PRICE: "0.000001", QTY: null, NOTE: null },
    { REGION: "North", TXN_MONTH: "202501", PRICE: "10", QTY: 5, NOTE: "line\nbreak" },
  ]);

  it.each([1, 3, 7, 64, 100000])("chunk size %i parses identically", async (size) => {
    const table = await tableFromJsonStream(chunks(payload, size), {
      fieldTypes: { PRICE: { type: "decimal", precision: 20, scale: 6 } },
    });
    expect(table.rowCount).toBe(3);
    expect(table.column("TXN_MONTH").dictionary).toContain("202501");
    const result = pivot(table, {
      version: 1, rows: ["REGION"], columns: [],
      values: [{ field: "PRICE", agg: "sum", alias: "Price" }],
    });
    expect(result.exactText).toContain("1,244.567891");
  });

  it("empty array yields empty table with declared fields", async () => {
    const table = await tableFromJsonStream(chunks("[]", 1), { fields: ["A"] });
    expect(table.rowCount).toBe(0);
    expect(table.fieldNames).toEqual(["A"]);
  });
});

describe("NDJSON ingest", () => {
  it("parses newline-delimited rows", async () => {
    async function* chunks() {
      yield '{"A":1,"B":"x"}\n{"A":2,';
      yield '"B":"y"}\n';
    }
    const table = await tableFromJsonStream(chunks());
    expect(table.rowCount).toBe(2);
  });
});
