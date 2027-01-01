import type { PivotResult } from "./types.js";
import { columnHeaderLevelsExport } from "./headerExport.js";

/** Export a pivot result as CSV (Excel-openable, exact decimals kept). */
export function exportCsv(result: PivotResult): string {
  return exportDelimited(result, ",");
}

/** Export as TSV — pastes into Excel as cells, not one column. */
export function exportTsv(result: PivotResult): string {
  return exportDelimited(result, "\t");
}

function exportDelimited(result: PivotResult, delimiter: string): string {
  const escape = (text: string): string =>
    delimiter === "," && /[",\n]/.test(text)
      ? `"${text.replace(/"/g, '""')}"`
      : text.replace(/[\t\n]/g, " ");
  const rowDepth = result.rowKeys[0]?.length ?? 0;
  const lines: string[] = [];

  const headerLevels =
    result.columnCount > 0
      ? columnHeaderLevelsExport(result, 0).length
      : 1;
  for (let level = 0; level < headerLevels; level++) {
    const cells = Array.from({ length: rowDepth }, () => "");
    for (let c = 0; c < result.columnCount; c++) {
      cells.push(columnHeaderLevelsExport(result, c)[level] ?? "");
    }
    lines.push(cells.map(escape).join(delimiter));
  }

  for (let r = 0; r < result.rowCount; r++) {
    const cells: string[] = [];
    const isGrandTotal = result.rowKinds[r] === "grandTotal";
    for (let d = 0; d < rowDepth; d++) {
      cells.push(
        isGrandTotal && d === 0
          ? "Grand Total"
          : String(result.rowKeys[r]?.[d] ?? ""),
      );
    }
    for (let c = 0; c < result.columnCount; c++) {
      const exact = result.exactText?.[r * result.columnCount + c];
      const value = result.cells[r * result.columnCount + c]!;
      cells.push(
        exact
          ? exact.replace(/,/g, "")
          : Number.isNaN(value)
            ? ""
            : String(value),
      );
    }
    lines.push(cells.map(escape).join(delimiter));
  }
  return lines.join("\n");
}
