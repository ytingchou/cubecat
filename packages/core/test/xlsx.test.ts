import { describe, expect, it } from "vitest";
import {
  ColumnarTable,
  TableBuilder,
  exportXlsx,
  pivot,
} from "../src/index.js";

function sheetText(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

describe("exportXlsx", () => {
  const table = ColumnarTable.fromRows([
    { region: "North", month: "202501", price: 100 },
    { region: "North", month: "202502", price: 200 },
    { region: "South & <Co>", month: "202501", price: 80 },
  ]);
  const result = pivot(table, {
    version: 1,
    rows: ["region"],
    columns: ["month"],
    values: [{ field: "price", agg: "sum", alias: "Price" }],
    valuesPosition: "outer",
  });

  it("writes a valid store-only ZIP with workbook parts", () => {
    const bytes = exportXlsx(result);
    // ZIP local-file-header magic PK\x03\x04
    expect([...bytes.slice(0, 4)]).toEqual([0x50, 0x4b, 0x03, 0x04]);
    const text = sheetText(bytes);
    expect(text).toContain("[Content_Types].xml");
    expect(text).toContain("xl/workbook.xml");
    expect(text).toContain("xl/worksheets/sheet1.xml");
    // End-of-central-directory record present.
    expect(text).toContain("PK\x05\x06");
  });

  it("sheet XML has multi-level headers, values, totals, escaping", () => {
    const text = sheetText(exportXlsx(result));
    expect(text).toContain("<t xml:space=\"preserve\">Price</t>");
    expect(text).toContain("<t xml:space=\"preserve\">202501</t>");
    expect(text).toContain("<t xml:space=\"preserve\">Grand Total</t>");
    expect(text).toContain("<t xml:space=\"preserve\">North</t>");
    expect(text).toContain("South &amp; &lt;Co&gt;");
    expect(text).toContain("<v>100</v>");
    expect(text).toContain("<v>300</v>"); // North total
    expect(text).toContain("<v>380</v>"); // grand total
  });

  it("exact decimal totals are written as precise numeric literals", () => {
    const builder = new TableBuilder(["region", "PRICE"], {
      fieldTypes: { PRICE: { type: "decimal", precision: 20, scale: 6 } },
    });
    builder.appendRow(["North", "12345678901234.123456"]);
    builder.appendRow(["North", "0.000001"]);
    const decimalResult = pivot(builder.build(), {
      version: 1,
      rows: ["region"],
      columns: [],
      values: [{ field: "PRICE", agg: "sum", alias: "Price" }],
    });
    const text = sheetText(exportXlsx(decimalResult));
    expect(text).toContain("<v>12345678901234.123457</v>");
  });
});
