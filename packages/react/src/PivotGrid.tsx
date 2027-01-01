import {
  useCallback,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
} from "react";
import { cellAt, type PivotResult, type PivotSpec } from "@cubecat/core";
import { headerLevelCount, headerSpans, rowHeaderLevels } from "./header.js";

export interface PivotGridProps {
  result: PivotResult;
  height?: number;
  rowHeight?: number;
  columnWidth?: number;
  rowHeaderWidth?: number;
  locale?: string;
  /** Custom number format (e.g. percent for show-as). */
  numberFormat?: Intl.NumberFormat;
  /** Excel conditional formatting over data cells. */
  conditionalFormat?: "dataBar" | "colorScale" | "iconSet";
  /** Called on double-click a data cell — wire to drill-through. */
  onDrillThrough?: (row: number, column: number) => void;
  /**
   * Excel-style cell editing (Enter / F2 / type-to-edit / double-click
   * when set). Pivot cells are aggregates, so the host decides what an
   * edit means: write back to source rows, adjust a delta layer, or
   * reject. Return false to veto the commit.
   */
  onCellEdit?: (row: number, column: number, value: number | string) => boolean | void;
  /**
   * In-cell editor type + validation (DevExpress editor parity):
   * number (min/max), select (dropdown of numeric options), with
   * error indication — invalid input shows a red border + message
   * and does not commit.
   */
  /**
   * Enables header interactions: click a row-field header to sort by
   * key (toggle asc/desc), click a column header to sort rows by
   * that measure, and the funnel button opens a member checklist
   * filter for the row field. Emits the next PivotSpec.
   */
  onSpecChange?: (spec: PivotSpec) => void;
  cellEditor?: {
    type: "number" | "select";
    options?: Array<{ value: number; label: string }>;
    min?: number;
    max?: number;
    validate?: (value: number) => string | null;
  };
}

interface Selection {
  row: number;
  column: number;
  anchorRow: number;
  anchorColumn: number;
}

/**
 * Virtualized pivot renderer.
 *
 * Only visible cells exist in the DOM (plus overscan), so a
 * 100,000 × 500 result scrolls like a 50 × 10 one. Headers are frozen
 * (Excel freeze-panes semantics), selection/keyboard/copy follow Excel:
 * arrows, Shift+arrows, PageUp/PageDown, Home/End, Ctrl+Home/End,
 * Ctrl+A, Ctrl+C copies TSV that pastes cleanly back into Excel.
 */
export function PivotGrid({
  result,
  height = 480,
  rowHeight = 28,
  columnWidth = 128,
  rowHeaderWidth = 220,
  locale,
  numberFormat,
  onDrillThrough,
  onCellEdit,
  cellEditor,
  onSpecChange,
  conditionalFormat,
}: PivotGridProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [scroll, setScroll] = useState({ top: 0, left: 0, width: 960 });
  const [editing, setEditing] = useState<{ row: number; column: number; draft: string; error?: string | undefined } | null>(null);
  const [filterField, setFilterField] = useState<string | null>(null);
  const [selection, setSelection] = useState<Selection>({
    row: 0,
    column: 0,
    anchorRow: 0,
    anchorColumn: 0,
  });

  const formatter = useMemo(
    () => numberFormat ?? new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }),
    [locale, numberFormat],
  );

  const headerLevels = headerLevelCount(result);
  const headerHeight = rowHeight * headerLevels;
  const totalWidth = rowHeaderWidth + result.columnCount * columnWidth;
  const totalHeight = headerHeight + result.rowCount * rowHeight;

  const firstRow = Math.max(0, Math.floor(scroll.top / rowHeight) - 4);
  const lastRow = Math.min(
    result.rowCount - 1,
    Math.ceil((scroll.top + height) / rowHeight) + 4,
  );
  const firstCol = Math.max(
    0,
    Math.floor(Math.max(0, scroll.left - rowHeaderWidth) / columnWidth) - 2,
  );
  const lastCol = Math.min(
    result.columnCount - 1,
    Math.ceil((scroll.left + scroll.width) / columnWidth) + 2,
  );

  const columnLabel = useCallback(
    (column: number): string => {
      const measure = result.measureNames[column % result.measureNames.length]!;
      const groupIndex = Math.floor(column / result.measureNames.length);
      if (result.hasRowGrandTotal && groupIndex === result.columnKeys.length) {
        return `Grand Total · ${measure}`;
      }
      const key = result.columnKeys[groupIndex]?.join(" / ") ?? "";
      return key ? `${key} · ${measure}` : measure;
    },
    [result],
  );

  const rowLabel = useCallback(
    (row: number): string => {
      if (result.hasColumnGrandTotal && row === result.rowCount - 1) {
        return "Grand Total";
      }
      return result.rowKeys[row]?.map((k) => String(k ?? "(blank)")).join(" / ") ?? "";
    },
    [result],
  );

  const moveSelection = useCallback(
    (row: number, column: number, extend: boolean) => {
      const nextRow = clamp(row, 0, result.rowCount - 1);
      const nextCol = clamp(column, 0, result.columnCount - 1);
      setSelection((prev) => ({
        row: nextRow,
        column: nextCol,
        anchorRow: extend ? prev.anchorRow : nextRow,
        anchorColumn: extend ? prev.anchorColumn : nextCol,
      }));
      const el = containerRef.current;
      if (el) {
        const y = headerHeight + nextRow * rowHeight;
        const x = rowHeaderWidth + nextCol * columnWidth;
        if (y < el.scrollTop + headerHeight) el.scrollTop = y - headerHeight;
        if (y + rowHeight > el.scrollTop + height)
          el.scrollTop = y + rowHeight - height;
        if (x < el.scrollLeft + rowHeaderWidth)
          el.scrollLeft = x - rowHeaderWidth;
        if (x + columnWidth > el.scrollLeft + el.clientWidth)
          el.scrollLeft = x + columnWidth - el.clientWidth;
      }
    },
    [result, headerHeight, rowHeight, rowHeaderWidth, columnWidth, height],
  );

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (editing) return; // the editor input owns the keyboard
    if (onCellEdit && (event.key === "Enter" || event.key === "F2")) {
      const current = cellAt(result, selection.row, selection.column);
      setEditing({
        row: selection.row,
        column: selection.column,
        draft: Number.isNaN(current) ? "" : String(current),
      });
      event.preventDefault();
      return;
    }
    if (
      onCellEdit &&
      event.key.length === 1 &&
      !event.ctrlKey &&
      !event.metaKey &&
      /[0-9.\-]/.test(event.key)
    ) {
      setEditing({ row: selection.row, column: selection.column, draft: event.key });
      event.preventDefault();
      return;
    }
    const page = Math.max(1, Math.floor(height / rowHeight) - 1);
    const { row, column } = selection;
    const extend = event.shiftKey;
    switch (event.key) {
      case "ArrowDown":
        moveSelection(row + 1, column, extend);
        break;
      case "ArrowUp":
        moveSelection(row - 1, column, extend);
        break;
      case "ArrowRight":
        moveSelection(row, column + 1, extend);
        break;
      case "ArrowLeft":
        moveSelection(row, column - 1, extend);
        break;
      case "PageDown":
        moveSelection(row + page, column, extend);
        break;
      case "PageUp":
        moveSelection(row - page, column, extend);
        break;
      case "Home":
        moveSelection(event.ctrlKey || event.metaKey ? 0 : row, 0, extend);
        break;
      case "End":
        moveSelection(
          event.ctrlKey || event.metaKey ? result.rowCount - 1 : row,
          result.columnCount - 1,
          extend,
        );
        break;
      case "a":
      case "A":
        if (event.ctrlKey || event.metaKey) {
          setSelection({
            row: result.rowCount - 1,
            column: result.columnCount - 1,
            anchorRow: 0,
            anchorColumn: 0,
          });
          break;
        }
        return;
      case "c":
      case "C":
        if (event.ctrlKey || event.metaKey) {
          void copySelection();
          break;
        }
        return;
      default:
        return;
    }
    event.preventDefault();
  };

  const copySelection = async (): Promise<void> => {
    const r0 = Math.min(selection.row, selection.anchorRow);
    const r1 = Math.max(selection.row, selection.anchorRow);
    const c0 = Math.min(selection.column, selection.anchorColumn);
    const c1 = Math.max(selection.column, selection.anchorColumn);
    const lines: string[] = [];
    for (let r = r0; r <= r1; r++) {
      const cells: string[] = [];
      for (let c = c0; c <= c1; c++) {
        const v = cellAt(result, r, c);
        cells.push(Number.isNaN(v) ? "" : String(v));
      }
      lines.push(cells.join("\t"));
    }
    await navigator.clipboard?.writeText(lines.join("\n"));
  };

  const inSelection = (r: number, c: number): boolean =>
    r >= Math.min(selection.row, selection.anchorRow) &&
    r <= Math.max(selection.row, selection.anchorRow) &&
    c >= Math.min(selection.column, selection.anchorColumn) &&
    c <= Math.max(selection.column, selection.anchorColumn);

  const cellStyle = (r: number, c: number): CSSProperties => ({
    position: "absolute",
    top: headerHeight + r * rowHeight,
    left: rowHeaderWidth + c * columnWidth,
    width: columnWidth,
    height: rowHeight,
  });

  const columnRanges = useMemo(() => {
    if (!conditionalFormat) return null;
    const ranges: Array<{ min: number; max: number; sorted: number[] }> = [];
    for (let c = 0; c < result.columnCount; c++) {
      let min = Number.POSITIVE_INFINITY;
      let max = Number.NEGATIVE_INFINITY;
      const values: number[] = [];
      for (let r = 0; r < result.rowCount; r++) {
        if (result.rowKinds[r] !== "data") continue;
        const v = cellAt(result, r, c);
        if (Number.isNaN(v)) continue;
        if (v < min) min = v;
        if (v > max) max = v;
        values.push(v);
      }
      values.sort((a, b) => a - b);
      ranges.push({ min, max, sorted: values });
    }
    return ranges;
  }, [result, conditionalFormat]);

  const rows: React.ReactNode[] = [];
  for (let r = firstRow; r <= lastRow; r++) {
    const isTotal = result.rowKinds[r] !== "data";
    const levels = rowHeaderLevels(result, r);
    const levelWidth = rowHeaderWidth / Math.max(1, levels.length);
    levels.forEach((label, level) => {
      const prev =
        r > 0 ? rowHeaderLevels(result, r - 1).slice(0, level + 1).join(" ") : "";
      const isSpanStart = prev !== levels.slice(0, level + 1).join(" ");
      rows.push(
        <div
          key={`rh-${r}-${level}`}
          className={`cc-row-header${isTotal ? " cc-total" : ""}`}
          style={{
            position: "absolute",
            top: headerHeight + r * rowHeight,
            left: scroll.left + level * levelWidth,
            width: levelWidth,
            height: rowHeight,
            zIndex: 3,
          }}
          title={label}
        >
          {isSpanStart ? label : ""}
        </div>,
      );
    });
    for (let c = firstCol; c <= lastCol; c++) {
      const value = cellAt(result, r, c);
      const isColTotal =
        result.hasRowGrandTotal &&
        (result.valuesPosition === "outer"
          ? c % (result.columnCount / result.measureNames.length) ===
            result.columnCount / result.measureNames.length - 1
          : Math.floor(c / result.measureNames.length) ===
            result.columnKeys.length);
      rows.push(
        <div
          key={`${r}-${c}`}
          role="gridcell"
          aria-selected={inSelection(r, c)}
          className={[
            "cc-cell",
            isTotal || isColTotal ? "cc-total" : "",
            inSelection(r, c) ? "cc-selected" : "",
            r === selection.row && c === selection.column ? "cc-active" : "",
          ].join(" ")}
          style={{
            ...cellStyle(r, c),
            ...(columnRanges && !isTotal && !Number.isNaN(value)
              ? conditionalStyle(conditionalFormat, value, columnRanges[c]!)
              : {}),
          }}
          onMouseDown={(e) => moveSelection(r, c, e.shiftKey)}
          onDoubleClick={() => onDrillThrough?.(r, c)}
        >
          {columnRanges && conditionalFormat === "iconSet" && !isTotal && !Number.isNaN(value)
            ? `${kpiIcon(value, columnRanges[c]!.sorted)} `
            : ""}
          {result.exactText?.[r * result.columnCount + c] ?? (Number.isNaN(value) ? "" : formatter.format(value))}
        </div>,
      );
    }
  }

  const headers: React.ReactNode[] = [];
  for (let level = 0; level < headerLevels; level++) {
    for (const span of headerSpans(result, level)) {
      if (span.startColumn + span.span - 1 < firstCol || span.startColumn > lastCol) {
        continue;
      }
      headers.push(
        <div
          key={`ch-${level}-${span.startColumn}`}
          className="cc-col-header"
          title={onSpecChange ? `${span.label} — click to sort` : span.label}
          onClick={() => {
            if (!onSpecChange) return;
            const measure =
              result.measureNames.find((m) => span.label === m) ??
              result.measureNames[0]!;
            const current = result.spec.rowSort;
            const direction =
              current?.by === measure && current.direction === "desc"
                ? "asc"
                : "desc";
            onSpecChange({
              ...result.spec,
              rowSort: { by: measure, direction },
            });
          }}
          style={{
            position: "absolute",
            top: scroll.top + level * rowHeight,
            left: rowHeaderWidth + span.startColumn * columnWidth,
            width: span.span * columnWidth,
            height: rowHeight,
            zIndex: 4,
            ...(onSpecChange ? { cursor: "pointer" } : {}),
          }}
        >
          {span.label}
          {result.spec.rowSort?.by === span.label
            ? result.spec.rowSort.direction === "desc"
              ? " ▼"
              : " ▲"
            : ""}
        </div>,
      );
    }
  }

  return (
    <div
      ref={containerRef}
      className="cc-grid"
      role="grid"
      aria-rowcount={result.rowCount}
      aria-colcount={result.columnCount}
      tabIndex={0}
      style={{ height, overflow: "auto", position: "relative" }}
      onScroll={(e) => {
        const el = e.currentTarget;
        setScroll({ top: el.scrollTop, left: el.scrollLeft, width: el.clientWidth });
      }}
      onKeyDown={onKeyDown}
    >
      <div style={{ width: totalWidth, height: totalHeight, position: "relative" }}>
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
        {headers}
        {rows}
        {editing && cellEditor?.type === "select" && (
          <select
            className="cc-editor"
            autoFocus
            value={editing.draft}
            style={{
              position: "absolute",
              top: headerHeight + editing.row * rowHeight,
              left: rowHeaderWidth + editing.column * columnWidth,
              width: columnWidth,
              height: rowHeight,
              zIndex: 6,
            }}
            onChange={(e) => {
              onCellEdit?.(editing.row, editing.column, Number(e.target.value));
              setEditing(null);
              containerRef.current?.focus();
            }}
            onBlur={() => setEditing(null)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                setEditing(null);
                containerRef.current?.focus();
              }
              e.stopPropagation();
            }}
          >
            {(cellEditor.options ?? []).map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        )}
        {editing && cellEditor?.type !== "select" && (
          <>
            <input
              className="cc-editor"
              autoFocus
              value={editing.draft}
              aria-invalid={Boolean(editing.error)}
              style={{
                position: "absolute",
                top: headerHeight + editing.row * rowHeight,
                left: rowHeaderWidth + editing.column * columnWidth,
                width: columnWidth,
                height: rowHeight,
                zIndex: 6,
                ...(editing.error
                  ? { border: "2px solid #dc2626", outline: "none" }
                  : {}),
              }}
              onChange={(e) =>
                setEditing({ ...editing, draft: e.target.value, error: undefined })
              }
              onBlur={() => setEditing(null)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  const value = Number(editing.draft);
                  const error =
                    editing.draft.trim() === "" || Number.isNaN(value)
                      ? "Enter a number"
                      : cellEditor?.min !== undefined && value < cellEditor.min
                        ? `Minimum is ${cellEditor.min}`
                        : cellEditor?.max !== undefined && value > cellEditor.max
                          ? `Maximum is ${cellEditor.max}`
                          : (cellEditor?.validate?.(value) ?? null);
                  if (error) {
                    setEditing({ ...editing, error });
                    e.stopPropagation();
                    return;
                  }
                  const vetoed =
                    onCellEdit?.(editing.row, editing.column, value) === false;
                  if (vetoed) {
                    setEditing({ ...editing, error: "Edit rejected" });
                    e.stopPropagation();
                    return;
                  }
                  setEditing(null);
                  moveSelection(editing.row + 1, editing.column, false);
                  containerRef.current?.focus();
                } else if (e.key === "Escape") {
                  setEditing(null);
                  containerRef.current?.focus();
                }
                e.stopPropagation();
              }}
            />
            {editing.error && (
              <div
                role="alert"
                style={{
                  position: "absolute",
                  top: headerHeight + (editing.row + 1) * rowHeight,
                  left: rowHeaderWidth + editing.column * columnWidth,
                  zIndex: 7,
                  background: "#dc2626",
                  color: "#fff",
                  fontSize: 12,
                  padding: "2px 8px",
                  borderRadius: 4,
                  whiteSpace: "nowrap",
                }}
              >
                {editing.error}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function conditionalStyle(
  format: "dataBar" | "colorScale" | "iconSet" | undefined,
  value: number,
  range: { min: number; max: number },
): CSSProperties {
  if (!format || format === "iconSet" || range.max <= range.min) return {};
  const ratio = (value - range.min) / (range.max - range.min);
  if (format === "dataBar") {
    return {
      background: `linear-gradient(to right, rgba(68,114,196,0.35) ${ratio * 100}%, transparent ${ratio * 100}%)`,
    };
  }
  const hue = ratio * 120;
  return { background: `hsl(${hue} 70% 88%)` };
}

function kpiIcon(value: number, sorted: number[]): string {
  if (sorted.length < 3) return "●";
  const p33 = sorted[Math.floor(sorted.length / 3)]!;
  const p66 = sorted[Math.floor((sorted.length * 2) / 3)]!;
  return value >= p66 ? "▲" : value >= p33 ? "●" : "▼";
}
