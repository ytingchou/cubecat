import { useState } from "react";
import type { FieldType, FilterOp, FilterSpec } from "@cubecat/core";

export interface PivotFilterBarProps {
  fields: Array<{ name: string; type: FieldType; cardinality: number }>;
  filters: FilterSpec[];
  onChange: (filters: FilterSpec[]) => void;
}

const OPS: Array<{ op: FilterOp; label: string }> = [
  { op: "eq", label: "=" },
  { op: "neq", label: "≠" },
  { op: "gt", label: ">" },
  { op: "gte", label: "≥" },
  { op: "lt", label: "<" },
  { op: "lte", label: "≤" },
  { op: "contains", label: "contains" },
  { op: "startsWith", label: "starts with" },
  { op: "isNull", label: "is blank" },
  { op: "isNotNull", label: "is not blank" },
];

/**
 * Excel-style filter bar: build FilterSpec chips without writing JSON.
 * Every change emits a new immutable filters array for the PivotSpec.
 */
export function PivotFilterBar({ fields, filters, onChange }: PivotFilterBarProps) {
  const [field, setField] = useState(fields[0]?.name ?? "");
  const [op, setOp] = useState<FilterOp>("eq");
  const [value, setValue] = useState("");

  const needsValue = op !== "isNull" && op !== "isNotNull";
  const add = () => {
    if (!field || (needsValue && value === "")) return;
    const numeric = fields.find((f) => f.name === field)?.type === "number";
    onChange([
      ...filters,
      {
        field,
        op,
        ...(needsValue
          ? { value: numeric && !Number.isNaN(Number(value)) ? Number(value) : value }
          : {}),
      },
    ]);
    setValue("");
  };

  return (
    <div
      style={{
        display: "flex",
        gap: 8,
        flexWrap: "wrap",
        alignItems: "center",
        padding: "8px 10px",
        border: "1px solid #d9dee7",
        borderRadius: 10,
        background: "#f8fafc",
        fontSize: 13,
      }}
    >
      <strong>Filters</strong>
      {filters.map((filter, i) => (
        <span
          key={i}
          style={{
            background: "#e0e7ff",
            borderRadius: 999,
            padding: "3px 10px",
            display: "inline-flex",
            gap: 6,
            alignItems: "center",
          }}
        >
          {filter.field} {OPS.find((o) => o.op === filter.op)?.label ?? filter.op}{" "}
          {filter.value !== undefined ? String(filter.value) : ""}
          <button
            aria-label="Remove filter"
            onClick={() => onChange(filters.filter((_, j) => j !== i))}
            style={{ border: "none", background: "none", cursor: "pointer", fontWeight: 700 }}
          >
            ×
          </button>
        </span>
      ))}
      <select value={field} onChange={(e) => setField(e.target.value)}>
        {fields.map((f) => (
          <option key={f.name} value={f.name}>
            {f.name}
          </option>
        ))}
      </select>
      <select value={op} onChange={(e) => setOp(e.target.value as FilterOp)}>
        {OPS.map((o) => (
          <option key={o.op} value={o.op}>
            {o.label}
          </option>
        ))}
      </select>
      {needsValue && (
        <input
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && add()}
          placeholder="value"
          style={{ width: 120 }}
        />
      )}
      <button onClick={add}>Add</button>
      {filters.length > 0 && (
        <button onClick={() => onChange([])}>Clear all</button>
      )}
    </div>
  );
}
