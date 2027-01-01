import { useState, type DragEvent } from "react";
import {
  parseCsvText,
  type ColumnarTable,
} from "@cubecat/core";

export interface PastePivotProps {
  onTable: (table: ColumnarTable) => void;
}

/**
 * Paste-from-Excel entry point: paste a copied range (TSV, first row
 * is the header) or drop a .csv/.tsv file, and get a ColumnarTable
 * ready to pivot. Numeric cells are inferred by the core builder.
 */
export function PastePivot({ onTable }: PastePivotProps) {
  const [status, setStatus] = useState(
    "Paste an Excel range here, or drop a .csv / .tsv file.",
  );
  const [error, setError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);

  const ingest = (text: string, source: string) => {
    try {
      const delimiter = text.includes("\t") ? "\t" : ",";
      const table = parseCsvText(text, { delimiter });
      if (table.rowCount === 0) {
        throw new Error("No data rows found — include a header row plus data.");
      }
      setError(null);
      setStatus(
        `${source}: ${table.rowCount.toLocaleString()} rows × ` +
          `${table.fieldNames.length} columns (${table.fieldNames.join(", ")})`,
      );
      onTable(table);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const onDrop = async (event: DragEvent) => {
    event.preventDefault();
    setDragging(false);
    const file = event.dataTransfer.files[0];
    if (!file) return;
    if (!/\.(csv|tsv|txt)$/i.test(file.name)) {
      setError(`Unsupported file "${file.name}" — drop a .csv or .tsv file.`);
      return;
    }
    ingest(await file.text(), file.name);
  };

  return (
    <div
      onDragOver={(event) => {
        event.preventDefault();
        setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={onDrop}
      style={{
        border: dragging ? "2px dashed #2563eb" : "2px dashed #cbd5e1",
        borderRadius: 12,
        background: dragging ? "#eff6ff" : "#f8fafc",
        padding: 16,
        fontSize: 13,
      }}
    >
      <textarea
        aria-label="Paste Excel data"
        placeholder="Select cells in Excel, copy, then paste here (Ctrl+V)…"
        rows={4}
        style={{
          width: "100%",
          boxSizing: "border-box",
          border: "1px solid #d9dee7",
          borderRadius: 8,
          padding: 10,
          fontFamily: "ui-monospace, monospace",
          resize: "vertical",
        }}
        onPaste={(event) => {
          const text = event.clipboardData.getData("text/plain");
          if (text) {
            event.preventDefault();
            ingest(text, "Pasted range");
          }
        }}
      />
      <p style={{ margin: "8px 0 0", color: "#334155" }}>{status}</p>
      {error && (
        <p role="alert" style={{ margin: "4px 0 0", color: "#b91c1c" }}>
          {error}
        </p>
      )}
    </div>
  );
}
