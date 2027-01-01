import { useState } from "react";
import type { FilterOp, FilterSpec, Scalar } from "@cubecat/core";

export interface PrefilterDialogProps {
  fields: string[];
  filters: FilterSpec[];
  onChange: (filters: FilterSpec[]) => void;
  onClose?: () => void;
}

const OPS: Array<{ op: FilterOp; label: string }> = [
  { op: "eq", label: "=" },
  { op: "neq", label: "≠" },
  { op: "gt", label: ">" },
  { op: "gte", label: "≥" },
  { op: "lt", label: "<" },
  { op: "lte", label: "≤" },
  { op: "contains", label: "contains" },
  { op: "in", label: "in (comma-separated)" },
];

interface DraftRow {
  field: string;
  op: FilterOp;
  value: string;
}

const NUMERIC = /^-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

/** Numeric-looking text becomes a number; anything else stays text. */
function parseScalar(text: string): Scalar {
  const trimmed = text.trim();
  return NUMERIC.test(trimmed) ? Number(trimmed) : trimmed;
}

function toDraft(filter: FilterSpec): DraftRow {
  return {
    field: filter.field,
    op: filter.op,
    value: Array.isArray(filter.value)
      ? filter.value.map((v) => String(v ?? "")).join(", ")
      : filter.value === undefined
        ? ""
        : String(filter.value),
  };
}

function toFilter(row: DraftRow): FilterSpec | null {
  if (!row.field || row.value.trim() === "") return null;
  if (row.op === "in") {
    const values = row.value
      .split(",")
      .map((part) => part.trim())
      .filter((part) => part !== "")
      .map(parseScalar);
    return values.length > 0 ? { field: row.field, op: row.op, value: values } : null;
  }
  // "contains" is a text operator — never coerce its operand to a number.
  return {
    field: row.field,
    op: row.op,
    value: row.op === "contains" ? row.value.trim() : parseScalar(row.value),
  };
}

/**
 * DevExpress Prefilter-style dialog: edit the whole condition list,
 * nothing reaches the PivotSpec until Apply. Cancel discards the draft.
 * Conditions are ANDed by the kernel, matching FilterSpec semantics.
 */
export function PrefilterDialog({
  fields,
  filters,
  onChange,
  onClose,
}: PrefilterDialogProps) {
  const [rows, setRows] = useState<DraftRow[]>(() =>
    filters.length > 0
      ? filters.map(toDraft)
      : [{ field: fields[0] ?? "", op: "eq", value: "" }],
  );

  const update = (index: number, patch: Partial<DraftRow>) =>
    setRows(rows.map((row, i) => (i === index ? { ...row, ...patch } : row)));

  const apply = () => {
    onChange(
      rows
        .map(toFilter)
        .filter((filter): filter is FilterSpec => filter !== null),
    );
    onClose?.();
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Prefilter"
      style={{
        position: "fixed",
        inset: 0,
        background: "rgba(15, 23, 42, 0.45)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        zIndex: 1000,
      }}
      onClick={onClose}
    >
      <div
        style={{
          background: "#ffffff",
          border: "1px solid #d9dee7",
          borderRadius: 12,
          padding: 16,
          minWidth: 520,
          maxWidth: "92vw",
          maxHeight: "88vh",
          overflowY: "auto",
          fontSize: 13,
          boxShadow: "0 18px 50px rgba(15, 23, 42, 0.25)",
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <strong style={{ fontSize: 15 }}>Prefilter</strong>
        <p style={{ color: "#64748b", margin: "4px 0 12px" }}>
          All conditions must match (AND). Changes apply only on Apply.
        </p>
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          {rows.map((row, i) => (
            <div
              key={i}
              style={{ display: "flex", gap: 8, alignItems: "center" }}
            >
              <select
                aria-label="Field"
                value={row.field}
                onChange={(e) => update(i, { field: e.target.value })}
                style={{ flex: "1 1 160px" }}
              >
                {fields.map((field) => (
                  <option key={field} value={field}>
                    {field}
                  </option>
                ))}
                {/* Keep an incoming field selectable even if unlisted. */}
                {row.field && !fields.includes(row.field) && (
                  <option value={row.field}>{row.field}</option>
                )}
              </select>
              <select
                aria-label="Operator"
                value={row.op}
                onChange={(e) => update(i, { op: e.target.value as FilterOp })}
              >
                {OPS.map((o) => (
                  <option key={o.op} value={o.op}>
                    {o.label}
                  </option>
                ))}
                {/* Preserve ops outside this dialog's set (e.g. isNull). */}
                {!OPS.some((o) => o.op === row.op) && (
                  <option value={row.op}>{row.op}</option>
                )}
              </select>
              <input
                aria-label="Value"
                value={row.value}
                onChange={(e) => update(i, { value: e.target.value })}
                placeholder={row.op === "in" ? "a, b, c" : "value"}
                style={{ flex: "2 1 200px" }}
              />
              <button
                aria-label="Remove condition"
                onClick={() => setRows(rows.filter((_, j) => j !== i))}
                style={{
                  border: "none",
                  background: "none",
                  cursor: "pointer",
                  fontWeight: 700,
                }}
              >
                ×
              </button>
            </div>
          ))}
          {rows.length === 0 && (
            <p style={{ color: "#64748b", margin: 0 }}>
              No conditions — Apply clears all filters.
            </p>
          )}
        </div>
        <div
          style={{
            display: "flex",
            gap: 8,
            marginTop: 14,
            justifyContent: "space-between",
          }}
        >
          <button
            onClick={() =>
              setRows([...rows, { field: fields[0] ?? "", op: "eq", value: "" }])
            }
          >
            + Add condition
          </button>
          <span style={{ display: "flex", gap: 8 }}>
            <button onClick={onClose}>Cancel</button>
            <button
              onClick={apply}
              style={{
                background: "#2563eb",
                color: "#ffffff",
                border: "none",
                borderRadius: 6,
                padding: "4px 14px",
                cursor: "pointer",
                fontWeight: 600,
              }}
            >
              Apply
            </button>
          </span>
        </div>
      </div>
    </div>
  );
}
