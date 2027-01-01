import {
  columnHeaderLevelsExport,
  headerLevelCount,
  headerSpans,
  rowHeaderLevels,
} from "./headerExport.js";
import type { PivotResult, PivotSpec } from "./types.js";

/**
 * HTML / XML / plain-text export of a pivot result — the remaining
 * DevExpress export formats next to CSV/TSV (export.ts) and XLSX
 * (xlsx.ts). Exact decimal text is preferred over the Float64 cell
 * everywhere, so NUMBER(20,6) totals survive export auditable.
 */

function cellText(result: PivotResult, row: number, column: number): string {
  const exact = result.exactText?.[row * result.columnCount + column];
  if (exact) return exact;
  const value = result.cells[row * result.columnCount + column]!;
  return Number.isNaN(value) ? "" : String(value);
}

function rowDepth(result: PivotResult): number {
  return result.rowKeys[0]?.length ?? 0;
}

const escapeHtml = (text: string): string =>
  text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

const escapeXml = escapeHtml;

/**
 * Standalone HTML table fragment with merged multi-level headers
 * (colspan spans, like the grid). Wrap it in a document or drop it
 * into an email/report; styling is left to the host via class hooks.
 */
export function exportHtml(result: PivotResult, spec?: PivotSpec): string {
  const depth = rowDepth(result);
  const levels = headerLevelCount(result);
  const lines: string[] = ['<table class="cubecat-pivot">'];
  const effectiveSpec = spec ?? result.spec;
  if (effectiveSpec.rows.length > 0 || effectiveSpec.columns.length > 0) {
    lines.push(
      `  <caption>${escapeHtml(effectiveSpec.rows.join(" / "))}` +
        `${effectiveSpec.columns.length > 0 ? ` × ${escapeHtml(effectiveSpec.columns.join(" / "))}` : ""}</caption>`,
    );
  }
  lines.push("  <thead>");
  for (let level = 0; level < levels; level++) {
    const cells: string[] = [];
    if (depth > 0) cells.push(`<th colspan="${depth}"></th>`);
    for (const span of headerSpans(result, level)) {
      cells.push(
        `<th${span.span > 1 ? ` colspan="${span.span}"` : ""}>${escapeHtml(span.label)}</th>`,
      );
    }
    lines.push(`    <tr>${cells.join("")}</tr>`);
  }
  lines.push("  </thead>", "  <tbody>");
  for (let r = 0; r < result.rowCount; r++) {
    const kind = result.rowKinds[r] ?? "data";
    const cells = rowHeaderLevels(result, r).map(
      (label) => `<th scope="row">${escapeHtml(label)}</th>`,
    );
    for (let c = 0; c < result.columnCount; c++) {
      cells.push(`<td>${escapeHtml(cellText(result, r, c))}</td>`);
    }
    lines.push(`    <tr class="cubecat-${kind}">${cells.join("")}</tr>`);
  }
  lines.push("  </tbody>", "</table>");
  return lines.join("\n");
}

/**
 * Structured XML: column definitions carry their full header tuple,
 * each row carries its kind, key tuple, and one <cell> per column.
 * Empty intersections are empty <cell/> elements (Excel blank).
 */
export function exportXml(result: PivotResult): string {
  const lines: string[] = ['<?xml version="1.0" encoding="UTF-8"?>'];
  lines.push(
    `<pivotResult rowCount="${result.rowCount}" columnCount="${result.columnCount}">`,
  );
  lines.push("  <columns>");
  for (let c = 0; c < result.columnCount; c++) {
    const headers = columnHeaderLevelsExport(result, c)
      .map((label) => `<header>${escapeXml(label)}</header>`)
      .join("");
    lines.push(`    <column index="${c}">${headers}</column>`);
  }
  lines.push("  </columns>", "  <rows>");
  for (let r = 0; r < result.rowCount; r++) {
    const kind = result.rowKinds[r] ?? "data";
    const keys = rowHeaderLevels(result, r)
      .map((label) => `<key>${escapeXml(label)}</key>`)
      .join("");
    const cells: string[] = [];
    for (let c = 0; c < result.columnCount; c++) {
      const text = cellText(result, r, c);
      cells.push(text === "" ? "<cell/>" : `<cell>${escapeXml(text)}</cell>`);
    }
    lines.push(
      `    <row index="${r}" kind="${kind}">${keys}${cells.join("")}</row>`,
    );
  }
  lines.push("  </rows>", "</pivotResult>");
  return lines.join("\n");
}

/**
 * Fixed-width plain text: row-key columns left-aligned, value
 * columns right-aligned, one header line per header level.
 */
export function exportText(result: PivotResult): string {
  const depth = rowDepth(result);
  const levels = headerLevelCount(result);
  const headerRows: string[][] = [];
  for (let level = 0; level < levels; level++) {
    const row = Array.from({ length: depth }, () => "");
    for (let c = 0; c < result.columnCount; c++) {
      row.push(columnHeaderLevelsExport(result, c)[level] ?? "");
    }
    headerRows.push(row);
  }
  const bodyRows: string[][] = [];
  for (let r = 0; r < result.rowCount; r++) {
    const row = [...rowHeaderLevels(result, r)];
    while (row.length < depth) row.push("");
    for (let c = 0; c < result.columnCount; c++) {
      row.push(cellText(result, r, c));
    }
    bodyRows.push(row);
  }
  const widths: number[] = [];
  for (const row of [...headerRows, ...bodyRows]) {
    row.forEach((text, i) => {
      widths[i] = Math.max(widths[i] ?? 0, text.length);
    });
  }
  const format = (row: string[]): string =>
    row
      .map((text, i) =>
        i < depth ? text.padEnd(widths[i]!) : text.padStart(widths[i]!),
      )
      .join("  ")
      .trimEnd();
  const separator = widths.map((w) => "-".repeat(w)).join("  ");
  return [...headerRows.map(format), separator, ...bodyRows.map(format)].join(
    "\n",
  );
}
