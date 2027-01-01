import { describe, expect, it } from "vitest";
import {
  TableBuilder,
  formatDecimal,
  parseCsvText,
  parseDecimal,
  pivot,
} from "../src/index.js";

describe("Oracle NUMBER(p,s) decimal", () => {
  it("parses and formats exactly beyond Float64 precision", () => {
    const spec = { type: "decimal" as const, precision: 20, scale: 6 };
    const scaled = parseDecimal("12345678901234.123456", spec);
    expect(formatDecimal(scaled, 6)).toBe("12,345,678,901,234.123456");
    // NUMBER(20) integer beyond 2^53
    const id = parseDecimal("9007199254740993", {
      type: "decimal",
      precision: 20,
      scale: 0,
    });
    expect(id).toBe(9007199254740993n);
    expect(formatDecimal(id, 0)).toBe("9,007,199,254,740,993");
  });

  it("sums PRICE exactly where Float64 would drift", () => {
    const builder = new TableBuilder(["region", "PRICE"], {
      fieldTypes: { PRICE: { type: "decimal", precision: 20, scale: 6 } },
    });
    // 0.1-style values: float sum drifts, decimal sum is exact.
    for (let i = 0; i < 100_000; i++) builder.appendRow(["N", "0.100001"]);
    const table = builder.build();
    expect(table.column("PRICE").type).toBe("decimal");
    const result = pivot(table, {
      version: 1,
      rows: ["region"],
      columns: [],
      values: [{ field: "PRICE", agg: "sum", alias: "Price" }],
    });
    expect(result.exactText?.[0]).toBe("10,000.1");
  });

  it("CSV ingest parses decimal columns from text exactly", () => {
    const table = parseCsvText(
      "ORDER_ID,PRICE\n9007199254740993,99999999999999.999999\n9007199254740994,0.000001",
      {
        fieldTypes: {
          ORDER_ID: { type: "decimal", precision: 20, scale: 0 },
          PRICE: { type: "decimal", precision: 20, scale: 6 },
        },
      },
    );
    expect((table.column("ORDER_ID").values as BigInt64Array)[0]).toBe(9007199254740993n);
    const result = pivot(table, {
      version: 1,
      rows: [],
      columns: [],
      values: [{ field: "PRICE", agg: "sum" }],
    });
    expect(result.exactText?.[0]).toBe("100,000,000,000,000");
  });
});
