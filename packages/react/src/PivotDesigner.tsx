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
  /**
   * Field groups (DevExpress): bundles dragged together in order,
   * e.g. { name: "Date", fields: ["Year", "Quarter", "Month"] }.
   * The emitted PivotSpec is unchanged — groups are designer UX.
   */
  fieldGroups?: Array<{ name: string; fields: string[] }>;
}

type Zone = "rows" | "columns" | "values" | "filters";

/**
 * DevExpress / Excel-style field designer: drag fields into
 * Rows / Columns / Values / Filters. Every change emits a new
 * immutable PivotSpec — the same object an AI agent would generate.
 */
export function PivotDesigner({ fields, spec, onChange, fieldGroups }: PivotDesignerProps) {
  const placed = new Set([
    ...spec.rows,
    ...spec.columns,
    ...spec.values.map((v) => v.field),
    ...(spec.filters ?? []).map((f) => f.field),
  ]);
  const available = fields.filter((f) => !placed.has(f.name));

  const drop = (zone: Zone) => (event: DragEvent) => {
    event.preventDefault();
    const groupName = event.dataTransfer.getData("text/cubecat-group");
    const group = fieldGroups?.find((g) => g.name === groupName);
    const names = group
      ? group.fields.filter((n) => fields.some((f) => f.name === n))
      : [event.dataTransfer.getData("text/cubecat-field")];
    if (names.length === 0 || names[0] === "") return;
    const nameSet = new Set(names);
    const next: PivotSpec = {
      ...spec,
      rows: spec.rows.filter((f) => !nameSet.has(f)),
      columns: spec.columns.filter((f) => !nameSet.has(f)),
      values: spec.values.filter((v) => !nameSet.has(v.field)),
      filters: (spec.filters ?? []).filter((f) => !nameSet.has(f.field)),
    };
    if (zone === "rows") next.rows = [...next.rows, ...names];
    if (zone === "columns") next.columns = [...next.columns, ...names];
    if (zone === "values") {
      next.values = [
        ...next.values,
        ...names.map((name) => ({
          field: name,
          agg: (fields.find((f) => f.name === name)?.type === "number"
            ? "sum"
            : "count") as "sum" | "count",
        })),
      ];
    }
    if (zone === "filters") {
      next.filters = [
        ...(next.filters ?? []),
        ...names.map((name) => ({ field: name, op: "isNotNull" as const })),
      ];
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
        {(fieldGroups ?? []).map((group) => (
          <div
            key={group.name}
            className="cc-field cc-field-group"
            draggable
            onDragStart={(e) =>
              e.dataTransfer.setData("text/cubecat-group", group.name)
            }
            title={`Drag together: ${group.fields.join(" → ")}`}
          >
            <span className="cc-field-type">⛓</span>
            {group.name}
            <span style={{ opacity: 0.6, fontSize: 11 }}>
              {" "}
              {group.fields.join(" → ")}
            </span>
          </div>
        ))}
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
