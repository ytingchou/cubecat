import { columnHeaderLevelsExport } from "./headerExport.js";
import type { PivotResult } from "./types.js";

/**
 * Zero-dependency XLSX writer.
 *
 * An .xlsx is a ZIP of XML parts. This writes the smallest valid
 * workbook Excel/LibreOffice/Google Sheets accept: store-only ZIP
 * entries (no compression — pivot results are small; the source data
 * never goes through here), inline strings instead of a shared-string
 * table, numeric cells as numbers. Multi-level headers become
 * multiple header rows; exact decimal text is written as the numeric
 * literal so NUMBER(20,6) totals keep their precision in the file
 * (Excel itself will display them as Float64 — that part is Excel).
 *
 * Honest limits: no styles/fonts/fills, no merged header cells, no
 * formulas, one sheet, store-only (file larger than deflated).
 */
export function exportXlsx(result: PivotResult): Uint8Array {
  const sheet = sheetXml(result);
  const files: Array<{ name: string; data: Uint8Array }> = [
    { name: "[Content_Types].xml", data: utf8(CONTENT_TYPES) },
    { name: "_rels/.rels", data: utf8(ROOT_RELS) },
    { name: "xl/workbook.xml", data: utf8(WORKBOOK) },
    { name: "xl/_rels/workbook.xml.rels", data: utf8(WORKBOOK_RELS) },
    { name: "xl/worksheets/sheet1.xml", data: utf8(sheet) },
  ];
  return zipStore(files);
}

const CONTENT_TYPES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`;

const ROOT_RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`;

const WORKBOOK = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Pivot" sheetId="1" r:id="rId1"/></sheets></workbook>`;

const WORKBOOK_RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`;

function sheetXml(result: PivotResult): string {
  const rowDepth = result.rowKeys[0]?.length ?? result.spec.rows.length;
  const headerLevels =
    result.columnCount > 0
      ? columnHeaderLevelsExport(result, 0).length
      : 1;
  const rows: string[] = [];
  let rowNumber = 1;

  for (let level = 0; level < headerLevels; level++, rowNumber++) {
    const cells: string[] = [];
    for (let c = 0; c < result.columnCount; c++) {
      const label = columnHeaderLevelsExport(result, c)[level] ?? "";
      if (label !== "") {
        cells.push(inlineStrCell(rowDepth + c, rowNumber, label));
      }
    }
    rows.push(`<row r="${rowNumber}">${cells.join("")}</row>`);
  }

  for (let r = 0; r < result.rowCount; r++, rowNumber++) {
    const cells: string[] = [];
    const isGrandTotal = result.rowKinds[r] === "grandTotal";
    for (let d = 0; d < rowDepth; d++) {
      const label =
        isGrandTotal && d === 0
          ? "Grand Total"
          : String(result.rowKeys[r]?.[d] ?? "");
      if (label !== "") cells.push(inlineStrCell(d, rowNumber, label));
    }
    for (let c = 0; c < result.columnCount; c++) {
      const exact = result.exactText?.[r * result.columnCount + c];
      const value = result.cells[r * result.columnCount + c]!;
      const literal = exact
        ? exact.replace(/,/g, "")
        : Number.isNaN(value)
          ? null
          : String(value);
      if (literal !== null && /^-?\d+\.?\d*$/.test(literal)) {
        cells.push(
          `<c r="${cellRef(rowDepth + c, rowNumber)}"><v>${literal}</v></c>`,
        );
      }
    }
    rows.push(`<row r="${rowNumber}">${cells.join("")}</row>`);
  }

  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rows.join("")}</sheetData></worksheet>`;
}

function inlineStrCell(col: number, row: number, text: string): string {
  return `<c r="${cellRef(col, row)}" t="inlineStr"><is><t xml:space="preserve">${escapeXml(text)}</t></is></c>`;
}

function cellRef(col: number, row: number): string {
  let name = "";
  let n = col;
  do {
    name = String.fromCharCode(65 + (n % 26)) + name;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return `${name}${row}`;
}

function escapeXml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function utf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

/** Store-only ZIP: local headers + central directory + EOCD. */
function zipStore(files: Array<{ name: string; data: Uint8Array }>): Uint8Array {
  const chunks: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;

  for (const file of files) {
    const nameBytes = utf8(file.name);
    const crc = crc32(file.data);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true); // local file header
    local.setUint16(4, 20, true); // version needed
    local.setUint16(6, 0x0800, true); // UTF-8 filename flag
    local.setUint16(8, 0, true); // store
    local.setUint16(10, 0, true); // mod time
    local.setUint16(12, 0x21, true); // mod date 1980-01-01
    local.setUint32(14, crc, true);
    local.setUint32(18, file.data.length, true);
    local.setUint32(22, file.data.length, true);
    local.setUint16(26, nameBytes.length, true);
    local.setUint16(28, 0, true);
    chunks.push(new Uint8Array(local.buffer), nameBytes, file.data);

    const entry = new DataView(new ArrayBuffer(46));
    entry.setUint32(0, 0x02014b50, true); // central directory
    entry.setUint16(4, 20, true);
    entry.setUint16(6, 20, true);
    entry.setUint16(8, 0x0800, true);
    entry.setUint16(10, 0, true);
    entry.setUint16(12, 0, true);
    entry.setUint16(14, 0x21, true);
    entry.setUint32(16, crc, true);
    entry.setUint32(20, file.data.length, true);
    entry.setUint32(24, file.data.length, true);
    entry.setUint16(28, nameBytes.length, true);
    entry.setUint32(42, offset, true);
    central.push(new Uint8Array(entry.buffer), nameBytes);

    offset += 30 + nameBytes.length + file.data.length;
  }

  const centralSize = central.reduce((sum, c) => sum + c.length, 0);
  const eocd = new DataView(new ArrayBuffer(22));
  eocd.setUint32(0, 0x06054b50, true);
  eocd.setUint16(8, files.length, true);
  eocd.setUint16(10, files.length, true);
  eocd.setUint32(12, centralSize, true);
  eocd.setUint32(16, offset, true);

  const all = [...chunks, ...central, new Uint8Array(eocd.buffer)];
  const out = new Uint8Array(all.reduce((sum, c) => sum + c.length, 0));
  let pos = 0;
  for (const chunk of all) {
    out.set(chunk, pos);
    pos += chunk.length;
  }
  return out;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}
