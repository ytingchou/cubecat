import { useState } from "react";
import type { PivotResult, PivotSpec } from "@cubecat/core";

/** Corner header: row-field sort buttons + member filter dropdown. */
export function CornerControls({
  result,
  onSpecChange,
  top,
  left,
  width,
  height,
}: {
  result: PivotResult;
  onSpecChange?: ((spec: PivotSpec) => void) | undefined;
  top: number;
  left: number;
  width: number;
  height: number;
}) {
  const [filterField, setFilterField] = useState<string | null>(null);
  const scroll = { top, left };
  const rowHeaderWidth = width;
  const headerHeight = height;
  return (
    <>
          <div
            className="cc-corner"
            style={{
              position: "absolute",
              top: scroll.top,
              left: scroll.left,
              width: rowHeaderWidth,
              height: headerHeight,
              zIndex: 5,
            }}
          >
            {onSpecChange && result.spec.rows.length > 0 ? (
              <span style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
                {result.spec.rows.map((field) => (
                  <span key={field} style={{ display: "inline-flex", gap: 2 }}>
                    <button
                      type="button"
                      title={`Sort by ${field}`}
                      onClick={() => {
                        const current = result.spec.rowSort;
                        const direction =
                          current?.by === "key" && current.direction === "asc"
                            ? "desc"
                            : "asc";
                        onSpecChange({
                          ...result.spec,
                          rowSort: { by: "key", direction },
                        });
                      }}
                    >
                      {field}
                      {result.spec.rowSort?.by === "key"
                        ? result.spec.rowSort.direction === "asc"
                          ? " ▲"
                          : " ▼"
                        : ""}
                    </button>
                    <button
                      type="button"
                      aria-label={`Filter ${field}`}
                      title={`Filter ${field}`}
                      onClick={() =>
                        setFilterField(filterField === field ? null : field)
                      }
                    >
                      ⏷
                    </button>
                  </span>
                ))}
              </span>
            ) : (
              result.spec.rows.join(" / ") || "Σ Values"
            )}
          </div>
          {onSpecChange && filterField && (
            <div
              style={{
                position: "absolute",
                top: scroll.top + headerHeight,
                left: scroll.left,
                zIndex: 8,
                background: "var(--cc-bg, #fff)",
                border: "1px solid #d9dee7",
                borderRadius: 6,
                padding: 8,
                maxHeight: 240,
                overflow: "auto",
                minWidth: 180,
                boxShadow: "0 4px 16px rgba(0,0,0,0.15)",
              }}
            >
              {(() => {
                const level = result.spec.rows.indexOf(filterField);
                const members = [
                  ...new Set(
                    result.rowKeys
                      .map((k) => k[level])
                      .filter((v) => v !== null && v !== undefined)
                      .map(String),
                  ),
                ];
                const active = (result.spec.filters ?? []).find(
                  (f) => f.field === filterField && f.op === "in",
                );
                const selected = new Set(
                  active && Array.isArray(active.value)
                    ? active.value.map(String)
                    : members,
                );
                const apply = (next: Set<string>) => {
                  const rest = (result.spec.filters ?? []).filter(
                    (f) => !(f.field === filterField && f.op === "in"),
                  );
                  onSpecChange({
                    ...result.spec,
                    filters:
                      next.size === members.length
                        ? rest
                        : [
                            ...rest,
                            { field: filterField, op: "in", value: [...next] },
                          ],
                  });
                };
                return (
                  <>
                    <div style={{ fontWeight: 600, marginBottom: 4 }}>
                      {filterField}
                    </div>
                    {members.map((member) => (
                      <label
                        key={member}
                        style={{ display: "flex", gap: 6, padding: "2px 0" }}
                      >
                        <input
                          type="checkbox"
                          checked={selected.has(member)}
                          onChange={(e) => {
                            const next = new Set(selected);
                            if (e.target.checked) next.add(member);
                            else next.delete(member);
                            apply(next);
                          }}
                        />
                        {member}
                      </label>
                    ))}
                    <button
                      type="button"
                      onClick={() => setFilterField(null)}
                      style={{ marginTop: 6 }}
                    >
                      Close
                    </button>
                  </>
                );
              })()}
            </div>
          )}
    </>
  );
}
