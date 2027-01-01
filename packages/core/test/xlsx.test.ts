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

  it("writes styles.xml: header fill/bold, number format, registered part", () => {
    const text = sheetText(exportXlsx(result));
    expect(text).toContain("xl/styles.xml");
    expect(text).toContain("spreadsheetml.styles+xml");
    expect(text).toContain('formatCode="#,##0.00"');
    expect(text).toContain("<b/>"); // bold fonts for header/totals
    expect(text).toContain('patternType="solid"');
    expect(text).toContain('fgColor rgb="FF4472C4"'); // header fill
    // Header cells reference the header xf (index 1).
    expect(text).toMatch(/<c r="B1" s="1" t="inlineStr">/);
    // Data cells reference a number-format xf (>= 5).
    expect(text).toMatch(/<c r="B3" s="[5-9]\d*"><v>100<\/v><\/c>/);
  });

  it("merges multi-level header spans and freezes panes", () => {
    const text = sheetText(exportXlsx(result));
    // Outer layout: "Price" spans 202501, 202502 and the grand total.
    expect(text).toContain('<mergeCells count="1">');
    expect(text).toContain('<mergeCell ref="B1:D1"/>');
    // Freeze 2 header rows + 1 row-header column.
    expect(text).toContain(
      '<pane xSplit="1" ySplit="2" topLeftCell="B3" activePane="bottomRight" state="frozen"/>',
    );
  });

  it("percent show-as measures get a percent number format", () => {
    const pct = pivot(table, {
      version: 1,
      rows: ["region"],
      columns: ["month"],
      values: [
        { field: "price", agg: "sum", alias: "Share", showAs: "percentOfGrandTotal" },
      ],
    });
    const text = sheetText(exportXlsx(pct));
    expect(text).toContain('formatCode="#,##0.00%"');
  });

  it("subtotal groups export outline levels; collapsed groups marked", () => {
    const grouped = ColumnarTable.fromRows([
      { region: "North", city: "A", sales: 10 },
      { region: "North", city: "B", sales: 20 },
      { region: "South", city: "C", sales: 5 },
      { region: "South", city: "D", sales: 7 },
    ]);
    const withSubtotals = pivot(grouped, {
      version: 1,
      rows: ["region", "city"],
      columns: [],
      values: [{ field: "sales", agg: "sum", alias: "Sales" }],
      subtotals: true,
      collapsedGroups: ["South"],
    });
    const text = sheetText(exportXlsx(withSubtotals));
    expect(text).toContain('<sheetFormatPr outlineLevelRow="1"/>');
    expect(text).toContain('<outlinePr summaryBelow="1"/>');
    // North detail rows are one outline level deep.
    expect(text).toMatch(/<row r="\d+" outlineLevel="1">/);
    // South detail rows are absent (collapsed in the result); its
    // subtotal row carries collapsed="1".
    expect(text).toMatch(/<row r="\d+" collapsed="1">/);
    expect(text).toContain("North Subtotal");
    expect(text).toContain("South Subtotal");
    // Subtotal/grand-total label cells use their bold label xfs.
    expect(text).toMatch(/s="3" t="inlineStr"><is><t[^>]*>North Subtotal<\/t>/);
    expect(text).toMatch(/s="4" t="inlineStr"><is><t[^>]*>Grand Total<\/t>/);
  });
});
