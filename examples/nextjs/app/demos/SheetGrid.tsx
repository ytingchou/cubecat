"use client";

import { useMemo, useState } from "react";
import {
  Sheet,
  colName,
  formatValue,
  refOf,
  type CellValue,
  type SheetData,
} from "./sheet";

export interface ColumnDef {
  width: number;
  format?: string;
  align?: "left" | "right" | "center";
}

interface Props {
  initialData: SheetData;
  columns: ColumnDef[];
  rowCount: number;
  /** Header rows frozen at top (Excel freeze panes). */
  frozenRows?: number;
  /** Per-cell style hook: conditional formatting lives here. */
  cellStyle?: (
    ref: string,
    value: CellValue,
    sheet: Sheet,
  ) => React.CSSProperties | undefined;
  /** Data-validation dropdowns: ref -> allowed values. */
  validations?: Record<string, string[]>;
  height?: number;
}

/**
 * Editable Excel-like sheet: click a cell, formula bar shows the raw
 * formula, double-click (or type) to edit, Enter commits and every
 * dependent formula recalculates — like the real thing.
 */
export function SheetGrid({
  initialData,
  columns,
  rowCount,
  frozenRows = 1,
  cellStyle,
  validations,
  height = 520,
}: Props) {
  const [data, setData] = useState<SheetData>(initialData);
  const [selected, setSelected] = useState("A1");
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const sheet = useMemo(() => new Sheet(data), [data]);

  const commit = (ref: string, value: string) => {
    setData((prev) => ({ ...prev, [ref]: value }));
    setEditing(null);
  };

  const renderCell = (col: number, row: number) => {
    const ref = refOf(col, row);
    const value = sheet.value(ref);
    const isHeader = row < frozenRows;
    const isSelected = selected === ref;
    const style: React.CSSProperties = {
      width: columns[col]!.width,
      minWidth: columns[col]!.width,
      padding: "4px 8px",
      borderRight: "1px solid #e2e8f0",
      borderBottom: "1px solid #e2e8f0",
      fontSize: 13,
      whiteSpace: "nowrap",
      overflow: "hidden",
      textOverflow: "ellipsis",
      textAlign:
        columns[col]!.align ?? (typeof value === "number" ? "right" : "left"),
      background: isHeader ? "#1e3a5f" : undefined,
      color: isHeader ? "#fff" : undefined,
      fontWeight: isHeader ? 600 : undefined,
      outline: isSelected ? "2px solid #2563eb" : undefined,
      outlineOffset: -2,
      cursor: "cell",
      ...cellStyle?.(ref, value, sheet),
    };
    if (editing === ref) {
      const options = validations?.[ref];
      if (options) {
        return (
          <td key={ref} style={style}>
            <select
              autoFocus
              defaultValue={data[ref] ?? ""}
              onChange={(e) => commit(ref, e.target.value)}
              onBlur={() => setEditing(null)}
              style={{ width: "100%" }}
            >
              {options.map((option) => (
                <option key={option}>{option}</option>
              ))}
            </select>
          </td>
        );
      }
      return (
        <td key={ref} style={style}>
          <input
            autoFocus
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={() => commit(ref, draft)}
            onKeyDown={(e) => {
              if (e.key === "Enter") commit(ref, draft);
              if (e.key === "Escape") setEditing(null);
            }}
            style={{ width: "100%", border: "none", outline: "none", font: "inherit" }}
          />
        </td>
      );
    }
    return (
      <td
        key={ref}
        style={style}
        title={data[ref] ?? ""}
        onClick={() => setSelected(ref)}
        onDoubleClick={() => {
          setDraft(data[ref] ?? "");
          setEditing(ref);
        }}
      >
        {formatValue(value, columns[col]!.format)}
      </td>
    );
  };

  return (
    <div>
      <div
        style={{
          display: "flex",
          gap: 8,
          alignItems: "center",
          padding: "6px 10px",
          background: "#f1f5f9",
          border: "1px solid #d9dee7",
          borderBottom: "none",
          borderRadius: "10px 10px 0 0",
          fontFamily: "ui-monospace, monospace",
          fontSize: 13,
        }}
      >
        <strong style={{ minWidth: 48 }}>{selected}</strong>
        <span style={{ color: "#64748b" }}>ƒx</span>
        <input
          value={editing === selected ? draft : (data[selected] ?? "")}
          onChange={(e) => {
            setDraft(e.target.value);
            setEditing(selected);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") commit(selected, draft);
          }}
          onBlur={() => {
            if (editing === selected) commit(selected, draft);
          }}
          style={{
            flex: 1,
            border: "1px solid #cbd5e1",
            borderRadius: 6,
            padding: "4px 8px",
            font: "inherit",
          }}
        />
      </div>
      <div
        style={{
          overflow: "auto",
          height,
          border: "1px solid #d9dee7",
          borderRadius: "0 0 10px 10px",
        }}
      >
        <table style={{ borderCollapse: "collapse", tableLayout: "fixed" }}>
          <thead>
            <tr>
              <th style={cornerStyle} />
              {columns.map((column, col) => (
                <th
                  key={col}
                  style={{ ...cornerStyle, width: column.width, minWidth: column.width }}
                >
                  {colName(col)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {Array.from({ length: rowCount }, (_, row) => (
              <tr key={row}>
                <td style={cornerStyle}>{row + 1}</td>
                {columns.map((_, col) => renderCell(col, row))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

const cornerStyle: React.CSSProperties = {
  background: "#f1f5f9",
  color: "#64748b",
  fontSize: 11,
  fontWeight: 600,
  textAlign: "center",
  padding: "3px 6px",
  borderRight: "1px solid #e2e8f0",
  borderBottom: "1px solid #e2e8f0",
  position: "sticky",
  top: 0,
  zIndex: 1,
};
