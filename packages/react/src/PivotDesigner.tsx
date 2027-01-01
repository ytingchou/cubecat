import type { DragEvent } from "react";
import type { FieldType, PivotSpec } from "@cubecat/core";

export interface DesignerField {
  name: string;
  type: FieldType;
  cardinality: number;
}

export interface PivotDesignerProps {
  fields: DesignerField[];
  spec: PivotSpec;
  onChange: (spec: PivotSpec) => void;
}

type Zone = "rows" | "columns" | "values" | "filters";

/**
 * DevExpress / Excel-style field designer: drag fields into
 * Rows / Columns / Values / Filters. Every change emits a new
 * immutable PivotSpec — the same object an AI agent would generate.
 */
export function PivotDesigner({ fields, spec, onChange }: PivotDesignerProps) {
  const placed = new Set([
    ...spec.rows,
    ...spec.columns,
    ...spec.values.map((v) => v.field),
    ...(spec.filters ?? []).map((f) => f.field),
  ]);
  const available = fields.filter((f) => !placed.has(f.name));

  const drop = (zone: Zone) => (event: DragEvent) => {
    event.preventDefault();
    const name = event.dataTransfer.getData("text/cubecat-field");
    const field = fields.find((f) => f.name === name);
    if (!field) return;
    const next: PivotSpec = {
      ...spec,
      rows: spec.rows.filter((f) => f !== name),
      columns: spec.columns.filter((f) => f !== name),
      values: spec.values.filter((v) => v.field !== name),
      filters: (spec.filters ?? []).filter((f) => f.field !== name),
    };
    if (zone === "rows") next.rows = [...next.rows, name];
    if (zone === "columns") next.columns = [...next.columns, name];
    if (zone === "values") {
      next.values = [
        ...next.values,
        { field: name, agg: field.type === "number" ? "sum" : "count" },
      ];
    }
    if (zone === "filters") {
      next.filters = [...(next.filters ?? []), { field: name, op: "isNotNull" }];
    }
    onChange(next);
  };

  const remove = (zone: Zone, name: string): void => {
    onChange({
      ...spec,
      rows: zone === "rows" ? spec.rows.filter((f) => f !== name) : spec.rows,
      columns:
        zone === "columns" ? spec.columns.filter((f) => f !== name) : spec.columns,
      values:
        zone === "values" ? spec.values.filter((v) => v.field !== name) : spec.values,
      filters:
        zone === "filters"
          ? (spec.filters ?? []).filter((f) => f.field !== name)
          : (spec.filters ?? []),
    });
  };

  const chip = (zone: Zone, label: string, name: string) => (
    <span key={`${zone}-${name}`} className="cc-chip">
      {label}
      <button
        type="button"
        aria-label={`Remove ${label}`}
        onClick={() => remove(zone, name)}
      >
        ×
      </button>
    </span>
  );

  const zoneBox = (zone: Zone, title: string, children: React.ReactNode) => (
    <div
      className="cc-zone"
      onDragOver={(e) => e.preventDefault()}
      onDrop={drop(zone)}
    >
      <div className="cc-zone-title">{title}</div>
      <div className="cc-zone-body">{children}</div>
    </div>
  );

  return (
    <div className="cc-designer">
      <div className="cc-field-list">
        <div className="cc-zone-title">Fields</div>
        {available.map((field) => (
          <div
            key={field.name}
            className="cc-field"
            draggable
            onDragStart={(e) =>
              e.dataTransfer.setData("text/cubecat-field", field.name)
            }
            title={`${field.type} · ${field.cardinality.toLocaleString()} distinct`}
          >
            <span className="cc-field-type">{field.type === "number" ? "Σ" : "≡"}</span>
            {field.name}
          </div>
        ))}
        {available.length === 0 && <div className="cc-empty">All fields placed</div>}
      </div>
      <div className="cc-zones">
        {zoneBox("filters", "Filters", (spec.filters ?? []).map((f) => chip("filters", f.field, f.field)))}
        {zoneBox("columns", "Columns", spec.columns.map((f) => chip("columns", f, f)))}
        {zoneBox("rows", "Rows", spec.rows.map((f) => chip("rows", f, f)))}
        {zoneBox(
          "values",
          "Values",
          spec.values.map((v) =>
            chip("values", v.alias ?? `${v.agg} of ${v.field}`, v.field),
          ),
        )}
      </div>
    </div>
  );
}
