import {
  columnHeaderLevelsExport,
  headerSpans,
} from "./headerExport.js";
import type { MeasureSpec, PivotResult } from "./types.js";

/**
 * Zero-dependency styled XLSX writer.
 *
 * An .xlsx is a ZIP of XML parts. This writes a small valid workbook
 * Excel/LibreOffice/Google Sheets accept: store-only ZIP entries (no
 * compression — pivot results are small; the source data never goes
 * through here), inline strings instead of a shared-string table,
 * numeric cells as numbers, plus a styles part (bold filled headers,
 * bold subtotal/grand-total rows, per-measure number formats),
 * merged multi-level header cells, freeze panes over the header rows
 * and row-header columns, and outline levels so subtotal groups
 * collapse/expand in Excel. Exact decimal text is written as the
 * numeric literal so NUMBER(20,6) totals keep their precision in the
 * file (Excel itself will display them as Float64 — that part is
 * Excel).
 *
 * Honest limits: one sheet, no formulas, store-only (file larger
 * than deflated), collapsed groups export without their detail rows
 * (the result matrix no longer contains them), number formats are
 * derived from the measure's Intl options, not full Excel format
 * codes.
 */
export function exportXlsx(result: PivotResult): Uint8Array {
  const styles = buildStyles(result);
  const sheet = sheetXml(result, styles);
  const files: Array<{ name: string; data: Uint8Array }> = [
    { name: "[Content_Types].xml", data: utf8(CONTENT_TYPES) },
    { name: "_rels/.rels", data: utf8(ROOT_RELS) },
    { name: "xl/workbook.xml", data: utf8(WORKBOOK) },
    { name: "xl/_rels/workbook.xml.rels", data: utf8(WORKBOOK_RELS) },
    { name: "xl/styles.xml", data: utf8(styles.xml) },
    { name: "xl/worksheets/sheet1.xml", data: utf8(sheet) },
  ];
  return zipStore(files);
}

const CONTENT_TYPES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`;

const ROOT_RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`;

const WORKBOOK = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Pivot" sheetId="1" r:id="rId1"/></sheets></workbook>`;

const WORKBOOK_RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`;

// ---------------------------------------------------------------------------
// Styles
//
// cellXfs layout (indices are referenced as s="…" on cells):
//   0 default
//   1 column header      (white bold on dark blue, centered)
//   2 row-header label   (plain)
//   3 subtotal label     (bold, light grey fill)
//   4 grand-total label  (bold, light blue fill, top border)
//   5… per number-format triples: data / subtotal / grand-total
// ---------------------------------------------------------------------------

const XF_DEFAULT = 0;
const XF_HEADER = 1;
const XF_ROW_LABEL = 2;
const XF_SUBTOTAL_LABEL = 3;
const XF_GRAND_LABEL = 4;
const XF_FIRST_NUMBER = 5;

interface Styles {
  xml: string;
  /** Style index for a numeric cell in `column` of a row of `kind`. */
  numberXf(column: number, kind: "data" | "subtotal" | "grandTotal"): number;
}

function buildStyles(result: PivotResult): Styles {
  // One Excel number format per output column, deduplicated. Custom
  // format ids start at 164 (below that are Excel built-ins).
  const formatByColumn: string[] = [];
  for (let c = 0; c < result.columnCount; c++) {
    formatByColumn.push(excelNumberFormat(measureForColumn(result, c)));
  }
  const uniqueFormats = [...new Set(formatByColumn)];
  const formatId = new Map(uniqueFormats.map((f, i) => [f, 164 + i]));

  const numFmts = uniqueFormats
    .map(
      (f) =>
        `<numFmt numFmtId="${formatId.get(f)}" formatCode="${escapeXml(f)}"/>`,
    )
    .join("");

  // fonts: 0 normal, 1 bold, 2 white bold (header)
  const fonts =
    `<fonts count="3">` +
    `<font><sz val="11"/><name val="Calibri"/></font>` +
    `<font><b/><sz val="11"/><name val="Calibri"/></font>` +
    `<font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font>` +
    `</fonts>`;
  // fills: 0 none, 1 gray125 (both mandatory), 2 header, 3 subtotal, 4 grand
  const fills =
    `<fills count="5">` +
    `<fill><patternFill patternType="none"/></fill>` +
    `<fill><patternFill patternType="gray125"/></fill>` +
    solidFill("FF4472C4") +
    solidFill("FFF2F2F2") +
    solidFill("FFDDEBF7") +
    `</fills>`;
  // borders: 0 none, 1 bottom (header), 2 top (grand total)
  const borders =
    `<borders count="3">` +
    `<border><left/><right/><top/><bottom/><diagonal/></border>` +
    `<border><left/><right/><top/><bottom style="thin"><color rgb="FFB4C6E7"/></bottom><diagonal/></border>` +
    `<border><left/><right/><top style="thin"><color rgb="FF808080"/></top><bottom style="double"><color rgb="FF808080"/></bottom><diagonal/></border>` +
    `</borders>`;

  const xfs: string[] = [
    `<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>`,
    // header
    `<xf numFmtId="0" fontId="2" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>`,
    // row label
    `<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>`,
    // subtotal label
    `<xf numFmtId="0" fontId="1" fillId="3" borderId="0" xfId="0" applyFont="1" applyFill="1"/>`,
    // grand-total label
    `<xf numFmtId="0" fontId="1" fillId="4" borderId="2" xfId="0" applyFont="1" applyFill="1" applyBorder="1"/>`,
  ];
  for (const format of uniqueFormats) {
    const id = formatId.get(format)!;
    xfs.push(
      `<xf numFmtId="${id}" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>`,
      `<xf numFmtId="${id}" fontId="1" fillId="3" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1"/>`,
      `<xf numFmtId="${id}" fontId="1" fillId="4" borderId="2" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1"/>`,
    );
  }

  const xml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
    `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
    (numFmts ? `<numFmts count="${uniqueFormats.length}">${numFmts}</numFmts>` : "") +
    fonts +
    fills +
    borders +
    `<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>` +
    `<cellXfs count="${xfs.length}">${xfs.join("")}</cellXfs>` +
    `<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>` +
    `</styleSheet>`;

  return {
    xml,
    numberXf(column, kind) {
      const formatIndex = uniqueFormats.indexOf(formatByColumn[column]!);
      const base = XF_FIRST_NUMBER + formatIndex * 3;
      return kind === "data" ? base : kind === "subtotal" ? base + 1 : base + 2;
    },
  };
}

function solidFill(rgb: string): string {
  return `<fill><patternFill patternType="solid"><fgColor rgb="${rgb}"/><bgColor rgb="${rgb}"/></patternFill></fill>`;
}

/** Measure spec behind an output column (undefined for calculated fields). */
function measureForColumn(
  result: PivotResult,
  column: number,
): MeasureSpec | undefined {
  const measures = result.measureNames.length;
  if (measures === 0) return undefined;
  const index =
    result.valuesPosition === "outer"
      ? Math.floor(column / (result.columnCount / measures))
      : column % measures;
  return result.spec.values[index];
}

/**
 * Derive an Excel number-format code from the measure's Intl format
 * options. Percent show-as transforms store fractions (0.25 = 25%),
 * so they must render with % or the sheet would misstate values.
 */
function excelNumberFormat(measure: MeasureSpec | undefined): string {
  const format = measure?.format;
  const decimals = Math.min(
    10,
    Math.max(
      0,
      format?.maximumFractionDigits ?? format?.minimumFractionDigits ?? 2,
    ),
  );
  const fraction = decimals > 0 ? `.${"0".repeat(decimals)}` : "";
  const grouped = format?.useGrouping === false ? "0" : "#,##0";
  const showAs = measure?.showAs ?? "value";
  if (
    format?.style === "percent" ||
    showAs === "percentOfGrandTotal" ||
    showAs === "percentOfRowTotal" ||
    showAs === "percentOfColumnTotal" ||
    showAs === "percentOfParentRowTotal" ||
    showAs === "percentOfParentColumnTotal" ||
    showAs === "percentDifferenceFromPreviousRow"
  ) {
    return `${grouped}${fraction}%`;
  }
  if (format?.style === "currency" && format.currency) {
    const symbol =
      { USD: "$", EUR: "€", GBP: "£", JPY: "¥", TWD: "NT$", CNY: "¥" }[
        format.currency
      ] ?? `${format.currency} `;
    return `"${symbol}"${grouped}${fraction}`;
  }
  return `${grouped}${fraction}`;
}

// ---------------------------------------------------------------------------
// Worksheet
// ---------------------------------------------------------------------------

function sheetXml(result: PivotResult, styles: Styles): string {
  const rowDepth = result.rowKeys[0]?.length ?? result.spec.rows.length;
  const headerLevels =
    result.columnCount > 0 ? columnHeaderLevelsExport(result, 0).length : 1;
  const rows: string[] = [];
  const merges: string[] = [];
  let rowNumber = 1;

  // Column widths: row headers wide, data columns uniform.
  const cols: string[] = [];
  if (rowDepth > 0) {
    cols.push(`<col min="1" max="${rowDepth}" width="24" customWidth="1"/>`);
  }
  if (result.columnCount > 0) {
    cols.push(
      `<col min="${rowDepth + 1}" max="${rowDepth + result.columnCount}" width="16" customWidth="1"/>`,
    );
  }

  // Header rows: merged spans per level, styled across the whole span
  // (continuation cells carry the style so fill/border cover the merge).
  for (let level = 0; level < headerLevels; level++, rowNumber++) {
    const cells: string[] = [];
    // Corner block above the row headers; dimension names on the last
    // header row, like Excel's pivot layout.
    for (let d = 0; d < rowDepth; d++) {
      const label =
        level === headerLevels - 1 ? (result.spec.rows[d] ?? "") : "";
      cells.push(
        label !== ""
          ? inlineStrCell(d, rowNumber, label, XF_HEADER)
          : styledEmptyCell(d, rowNumber, XF_HEADER),
      );
    }
    for (const span of headerSpans(result, level)) {
      const startCol = rowDepth + span.startColumn;
      cells.push(
        span.label !== ""
          ? inlineStrCell(startCol, rowNumber, span.label, XF_HEADER)
          : styledEmptyCell(startCol, rowNumber, XF_HEADER),
      );
      for (let c = 1; c < span.span; c++) {
        cells.push(styledEmptyCell(startCol + c, rowNumber, XF_HEADER));
      }
      if (span.span > 1) {
        merges.push(
          `<mergeCell ref="${cellRef(startCol, rowNumber)}:${cellRef(startCol + span.span - 1, rowNumber)}"/>`,
        );
      }
    }
    rows.push(`<row r="${rowNumber}">${cells.join("")}</row>`);
  }

  const subtotalLabels = new Set(
    result.rowKeys
      .filter((_, r) => result.rowKinds[r] === "subtotal")
      .map((key) => String(key[0] ?? "")),
  );
  const collapsed = new Set(result.spec.collapsedGroups ?? []);
  const hasSubtotals = subtotalLabels.size > 0;

  for (let r = 0; r < result.rowCount; r++, rowNumber++) {
    const kind = result.rowKinds[r] ?? "data";
    const labelXf =
      kind === "grandTotal"
        ? XF_GRAND_LABEL
        : kind === "subtotal"
          ? XF_SUBTOTAL_LABEL
          : XF_ROW_LABEL;
    const cells: string[] = [];
    for (let d = 0; d < rowDepth; d++) {
      const label =
        kind === "grandTotal" && d === 0
          ? "Grand Total"
          : String(result.rowKeys[r]?.[d] ?? "");
      cells.push(
        label !== ""
          ? inlineStrCell(d, rowNumber, label, labelXf)
          : styledEmptyCell(d, rowNumber, labelXf),
      );
    }
    for (let c = 0; c < result.columnCount; c++) {
      const exact = result.exactText?.[r * result.columnCount + c];
      const value = result.cells[r * result.columnCount + c]!;
      const literal = exact
        ? exact.replace(/,/g, "")
        : Number.isNaN(value)
          ? null
          : String(value);
      const xf = styles.numberXf(c, kind);
      if (literal !== null && /^-?\d+\.?\d*$/.test(literal)) {
        cells.push(
          `<c r="${cellRef(rowDepth + c, rowNumber)}" s="${xf}"><v>${literal}</v></c>`,
        );
      } else {
        // Blank intersection: keep the style so subtotal/grand-total
        // fills run unbroken across the row.
        cells.push(styledEmptyCell(rowDepth + c, rowNumber, xf));
      }
    }
    // Outline: detail rows sit one level deep under their subtotal;
    // a collapsed group's subtotal row carries collapsed="1".
    const groupLabel = String(result.rowKeys[r]?.[0] ?? "");
    const outline =
      kind === "data" && subtotalLabels.has(groupLabel)
        ? ` outlineLevel="1"`
        : kind === "subtotal" && collapsed.has(groupLabel)
          ? ` collapsed="1"`
          : "";
    rows.push(`<row r="${rowNumber}"${outline}>${cells.join("")}</row>`);
  }

  // Freeze panes: header rows + row-header columns stay put.
  const xSplit = rowDepth;
  const ySplit = headerLevels;
  const activePane =
    xSplit > 0 && ySplit > 0
      ? "bottomRight"
      : ySplit > 0
        ? "bottomLeft"
        : "topRight";
  const pane =
    `<pane${xSplit > 0 ? ` xSplit="${xSplit}"` : ""}` +
    `${ySplit > 0 ? ` ySplit="${ySplit}"` : ""}` +
    ` topLeftCell="${cellRef(xSplit, ySplit + 1)}" activePane="${activePane}" state="frozen"/>` +
    `<selection pane="${activePane}" activeCell="${cellRef(xSplit, ySplit + 1)}" sqref="${cellRef(xSplit, ySplit + 1)}"/>`;

  const summaryBelow = result.spec.subtotals === "top" ? 0 : 1;
  return (
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
    `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
    (hasSubtotals
      ? `<sheetPr><outlinePr summaryBelow="${summaryBelow}"/></sheetPr>`
      : "") +
    `<sheetViews><sheetView workbookViewId="0">${pane}</sheetView></sheetViews>` +
    (hasSubtotals ? `<sheetFormatPr outlineLevelRow="1"/>` : "") +
    (cols.length ? `<cols>${cols.join("")}</cols>` : "") +
    `<sheetData>${rows.join("")}</sheetData>` +
    (merges.length
      ? `<mergeCells count="${merges.length}">${merges.join("")}</mergeCells>`
      : "") +
    `</worksheet>`
  );
}

function inlineStrCell(
  col: number,
  row: number,
  text: string,
  xf: number = XF_DEFAULT,
): string {
  return `<c r="${cellRef(col, row)}" s="${xf}" t="inlineStr"><is><t xml:space="preserve">${escapeXml(text)}</t></is></c>`;
}

function styledEmptyCell(col: number, row: number, xf: number): string {
  return `<c r="${cellRef(col, row)}" s="${xf}"/>`;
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
