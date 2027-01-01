import type { FilterSpec, Scalar } from "@cubecat/core";

export interface SlicerField {
  name: string;
  members: Scalar[];
}

export interface PivotSlicersProps {
  fields: SlicerField[];
  filters: FilterSpec[];
  onChange: (filters: FilterSpec[]) => void;
}

/**
 * Excel slicers: one button group per field. Clicking toggles a
 * member; the selection becomes an `eq` filter (one member), an `in`
 * filter (several), or no filter for that field (none). Filters for
 * other fields — slicer or not — are preserved untouched.
 */
export function PivotSlicers({ fields, filters, onChange }: PivotSlicersProps) {
  const selectedFor = (field: string): Scalar[] => {
    const filter = filters.find(
      (f) => f.field === field && (f.op === "eq" || f.op === "in"),
    );
    if (!filter) return [];
    return filter.op === "in"
      ? [...(filter.value as Scalar[])]
      : [filter.value as Scalar];
  };

  const setSelection = (field: string, selected: Scalar[]) => {
    const rest = filters.filter(
      (f) => !(f.field === field && (f.op === "eq" || f.op === "in")),
    );
    if (selected.length === 0) {
      onChange(rest);
    } else if (selected.length === 1) {
      onChange([...rest, { field, op: "eq", value: selected[0]! }]);
    } else {
      onChange([...rest, { field, op: "in", value: selected }]);
    }
  };

  const toggle = (field: string, member: Scalar) => {
    const selected = selectedFor(field);
    setSelection(
      field,
      selected.includes(member)
        ? selected.filter((value) => value !== member)
        : [...selected, member],
    );
  };

  return (
    <div style={{ display: "flex", gap: 12, flexWrap: "wrap", fontSize: 13 }}>
      {fields.map((field) => {
        const selected = selectedFor(field.name);
        return (
          <div
            key={field.name}
            role="group"
            aria-label={`${field.name} slicer`}
            style={{
              border: "1px solid #d9dee7",
              borderRadius: 10,
              background: "#f8fafc",
              padding: "8px 10px",
              minWidth: 160,
            }}
          >
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                marginBottom: 6,
              }}
            >
              <strong>{field.name}</strong>
              {selected.length > 0 && (
                <button
                  onClick={() => setSelection(field.name, [])}
                  style={{
                    border: "none",
                    background: "none",
                    cursor: "pointer",
                    color: "#2563eb",
                    fontSize: 12,
                  }}
                >
                  Clear
                </button>
              )}
            </div>
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              {field.members.map((member, i) => {
                const active = selected.includes(member);
                return (
                  <button
                    key={i}
                    aria-pressed={active}
                    onClick={() => toggle(field.name, member)}
                    style={{
                      border: active
                        ? "1px solid #2563eb"
                        : "1px solid #cbd5e1",
                      background: active ? "#2563eb" : "#ffffff",
                      color: active ? "#ffffff" : "#0f172a",
                      borderRadius: 8,
                      padding: "5px 12px",
                      cursor: "pointer",
                      fontWeight: active ? 600 : 400,
                    }}
                  >
                    {member === null ? "(blank)" : String(member)}
                  </button>
                );
              })}
            </div>
          </div>
        );
      })}
    </div>
  );
}
