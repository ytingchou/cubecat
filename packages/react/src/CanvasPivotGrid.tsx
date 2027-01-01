import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
} from "react";
import { cellAt, type PivotResult } from "@cubecat/core";
import type { PivotGridProps } from "./PivotGrid.js";
import {
  headerLevelCount,
  headerSpans,
  rowHeaderLevels,
} from "./header.js";
import { computeColumnRanges, kpiIcon } from "./conditional.js";
import { diffPivotResults } from "./dirtyRegion.js";

export interface CanvasPivotGridProps
  extends Omit<PivotGridProps, "conditionalFormat"> {
  /**
   * Excel conditional formatting over data cells. "iconSet" is the
   * KPI variant: ▲ (top tertile, green) / ● (middle, amber) /
   * ▼ (bottom tertile, red) by percentile within each result
   * column, drawn at the cell's left; the value stays right-aligned.
   */
  conditionalFormat?: "dataBar" | "colorScale" | "iconSet";
  theme?: {
    background?: string;
    headerBackground?: string;
    totalBackground?: string;
    selectedBackground?: string;
    border?: string;
    text?: string;
    activeOutline?: string;
    font?: string;
  };
}

const DEFAULT_THEME = {
  background: "#ffffff",
  headerBackground: "#f3f5f9",
  totalBackground: "#e8edf5",
  selectedBackground: "#dbeafe",
  border: "#d9dee7",
  text: "#17202e",
  activeOutline: "#2563eb",
  font: "13px system-ui, -apple-system, 'Segoe UI', sans-serif",
};

/**
 * Canvas renderer for extreme result sizes.
 *
 * A sticky canvas the size of the viewport paints only visible cells;
 * scrolling triggers a repaint, never DOM layout. DOM node count is
 * O(1) in the data. Selection, Excel keyboard, TSV copy and
 * type-to-edit behave identically to the DOM PivotGrid; use the DOM
 * grid when screen-reader cell access matters, canvas when the result
 * matrix is huge or scroll smoothness is paramount (300 MB datasets).
 */
export function CanvasPivotGrid({
  result,
  height = 480,
  rowHeight = 28,
  columnWidth: initialColumnWidth = 128,
  rowHeaderWidth = 220,
  locale,
  numberFormat,
  conditionalFormat,
  onDrillThrough,
  onCellEdit,
  theme: themeOverrides,
}: CanvasPivotGridProps) {
  const theme = { ...DEFAULT_THEME, ...themeOverrides };
  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [scroll, setScroll] = useState({ top: 0, left: 0 });
  // Drag a column-header boundary to resize (uniform width, Excel-like).
  const [columnWidth, setColumnWidth] = useState(initialColumnWidth);
  const [viewportWidth, setViewportWidth] = useState(960);
  const [selection, setSelection] = useState({
    row: 0,
    column: 0,
    anchorRow: 0,
    anchorColumn: 0,
  });
  const [editing, setEditing] = useState<{
    row: number;
    column: number;
    draft: string;
  } | null>(null);
  // Last painted frame, for dirty-region repaint: when only cell
  // values changed and scroll/selection/layout are identical, clip
  // to the changed-cell bounding box instead of repainting all.
  const lastPaintRef = useRef<{
    result: PivotResult;
    scrollTop: number;
    scrollLeft: number;
    selectionKey: string;
    layoutKey: string;
    canvasWidth: number;
    canvasHeight: number;
  } | null>(null);

  const formatter = useMemo(
    () => numberFormat ?? new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }),
    [locale, numberFormat],
  );
  const columnRanges = useMemo(
    () => computeColumnRanges(result, conditionalFormat),
    [result, conditionalFormat],
  );

  const headerLevels = headerLevelCount(result);
  const headerHeight = rowHeight * headerLevels;
  const totalWidth = rowHeaderWidth + result.columnCount * columnWidth;
  const totalHeight = headerHeight + result.rowCount * rowHeight;

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const observer = new ResizeObserver(() =>
      setViewportWidth(el.clientWidth),
    );
    observer.observe(el);
    setViewportWidth(el.clientWidth);
    return () => observer.disconnect();
  }, []);


  // Paint. Runs on scroll/selection/result change; draws viewport only.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr = window.devicePixelRatio || 1;
    const canvasWidth = Math.round(viewportWidth * dpr);
    const canvasHeight = Math.round(height * dpr);
    const { top: scrollTop, left: scrollLeft } = scroll;
    const selectionKey = `${selection.row},${selection.column},${selection.anchorRow},${selection.anchorColumn}`;
    const layoutKey = [
      viewportWidth, height, rowHeight, columnWidth, rowHeaderWidth,
      conditionalFormat ?? "", JSON.stringify(theme),
    ].join("|");
    const last = lastPaintRef.current;
    const dirty =
      last &&
      last.canvasWidth === canvasWidth &&
      last.canvasHeight === canvasHeight &&
      last.scrollTop === scrollTop &&
      last.scrollLeft === scrollLeft &&
      last.selectionKey === selectionKey &&
      last.layoutKey === layoutKey &&
      last.result !== result
        ? diffPivotResults(last.result, result)
        : null;
    const partial = dirty !== null && !dirty.full;
    if (partial && dirty.changedCells === 0) {
      lastPaintRef.current = {
        result, scrollTop, scrollLeft, selectionKey, layoutKey,
        canvasWidth, canvasHeight,
      };
      return; // nothing visible changed
    }
    // Resizing a canvas clears it; only resize when dimensions move
    // so a partial repaint can keep the untouched pixels.
    if (canvas.width !== canvasWidth) canvas.width = canvasWidth;
    if (canvas.height !== canvasHeight) canvas.height = canvasHeight;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.font = theme.font;
    ctx.textBaseline = "middle";

    if (!partial) {
      ctx.fillStyle = theme.background;
      ctx.fillRect(0, 0, viewportWidth, height);
    }

    const firstRow = Math.max(0, Math.floor(scrollTop / rowHeight));
    const lastRow = Math.min(
      result.rowCount - 1,
      Math.ceil((scrollTop + height) / rowHeight),
    );
    const firstCol = Math.max(
      0,
      Math.floor(Math.max(0, scrollLeft - rowHeaderWidth) / columnWidth),
    );
    const lastCol = Math.min(
      result.columnCount - 1,
      Math.ceil((scrollLeft + viewportWidth) / columnWidth),
    );
    // Paint rectangles: changed-cell rects intersected with the
    // viewport on a partial repaint, the whole viewport otherwise.
    const paintRects = partial
      ? dirty.rects
          .map((rect) => ({
            rowStart: Math.max(firstRow, rect.rowStart),
            rowEnd: Math.min(lastRow, rect.rowEnd),
            columnStart: Math.max(firstCol, rect.columnStart),
            columnEnd: Math.min(lastCol, rect.columnEnd),
          }))
          .filter((r) => r.rowStart <= r.rowEnd && r.columnStart <= r.columnEnd)
      : [{ rowStart: firstRow, rowEnd: lastRow, columnStart: firstCol, columnEnd: lastCol }];
    if (partial) {
      // Clear only the dirty rects (headers are unchanged by
      // construction); untouched pixels stay.
      ctx.fillStyle = theme.background;
      for (const rect of paintRects) {
        ctx.fillRect(
          rowHeaderWidth + rect.columnStart * columnWidth - scrollLeft,
          headerHeight + rect.rowStart * rowHeight - scrollTop,
          (rect.columnEnd - rect.columnStart + 1) * columnWidth,
          (rect.rowEnd - rect.rowStart + 1) * rowHeight,
        );
      }
    }
    const selR0 = Math.min(selection.row, selection.anchorRow);
    const selR1 = Math.max(selection.row, selection.anchorRow);
    const selC0 = Math.min(selection.column, selection.anchorColumn);
    const selC1 = Math.max(selection.column, selection.anchorColumn);

    const clipText = (text: string, x: number, y: number, w: number, align: "left" | "right") => {
      ctx.save();
      ctx.beginPath();
      ctx.rect(x + 2, y - rowHeight / 2, w - 4, rowHeight);
      ctx.clip();
      ctx.textAlign = align;
      ctx.fillText(text, align === "right" ? x + w - 8 : x + 8, y);
      ctx.restore();
    };

    // Data cells
    for (const paintRect of paintRects) {
    for (let r = paintRect.rowStart; r <= paintRect.rowEnd; r++) {
      const y = headerHeight + r * rowHeight - scrollTop;
      const isTotalRow = result.rowKinds[r] === "grandTotal";
      const isSubtotalRow = result.rowKinds[r] === "subtotal";
      for (let c = paintRect.columnStart; c <= paintRect.columnEnd; c++) {
        const x = rowHeaderWidth + c * columnWidth - scrollLeft;
        const isTotalCol =
          result.hasRowGrandTotal &&
          (result.valuesPosition === "outer"
            ? c % (result.columnCount / result.measureNames.length) ===
              result.columnCount / result.measureNames.length - 1
            : Math.floor(c / result.measureNames.length) ===
              result.columnKeys.length);
        if (r >= selR0 && r <= selR1 && c >= selC0 && c <= selC1) {
          ctx.fillStyle = theme.selectedBackground;
          ctx.fillRect(x, y, columnWidth, rowHeight);
        } else if (isTotalRow || isTotalCol || isSubtotalRow) {
          ctx.fillStyle = theme.totalBackground;
          ctx.fillRect(x, y, columnWidth, rowHeight);
        } else if (columnRanges && conditionalFormat !== "iconSet") {
          const v = result.cells[r * result.columnCount + c]!;
          const range = columnRanges[c]!;
          if (!Number.isNaN(v) && range.max > range.min) {
            const ratio = (v - range.min) / (range.max - range.min);
            if (conditionalFormat === "dataBar") {
              ctx.fillStyle = "rgba(37, 99, 235, 0.25)";
              ctx.fillRect(x, y + 3, columnWidth * ratio, rowHeight - 6);
            } else {
              // Green (high) → yellow → red (low), Excel color scale.
              const hue = ratio * 120;
              ctx.fillStyle = `hsla(${hue}, 75%, 82%, 0.9)`;
              ctx.fillRect(x, y, columnWidth, rowHeight);
            }
          }
        }
        ctx.strokeStyle = theme.border;
        ctx.strokeRect(x + 0.5, y + 0.5, columnWidth, rowHeight);
        const value = cellAt(result, r, c);
        const exact = result.exactText?.[r * result.columnCount + c];
        // KPI icon by tertile within the column. Subtotal/grand-total
        // rows (and the grand-total column) get no icon, matching the
        // other conditional formats; blank cells get none either.
        let iconInset = 0;
        if (
          conditionalFormat === "iconSet" &&
          columnRanges &&
          !isTotalRow &&
          !isSubtotalRow &&
          !isTotalCol &&
          !Number.isNaN(value)
        ) {
          const range = columnRanges[c]!;
          const cy = y + rowHeight / 2;
          const cx = x + 11;
          const s = 5; // icon half-size
          ctx.beginPath();
          if (range.count < 3 || range.max <= range.min) {
            // No spread to rank against: neutral middle marker.
            ctx.fillStyle = "#d97706";
            ctx.arc(cx, cy, s - 1, 0, Math.PI * 2);
          } else if (value >= range.high) {
            ctx.fillStyle = "#16a34a";
            ctx.moveTo(cx, cy - s);
            ctx.lineTo(cx + s, cy + s);
            ctx.lineTo(cx - s, cy + s);
            ctx.closePath();
          } else if (value >= range.low) {
            ctx.fillStyle = "#d97706";
            ctx.arc(cx, cy, s - 1, 0, Math.PI * 2);
          } else {
            ctx.fillStyle = "#dc2626";
            ctx.moveTo(cx, cy + s);
            ctx.lineTo(cx + s, cy - s);
            ctx.lineTo(cx - s, cy - s);
            ctx.closePath();
          }
          ctx.fill();
          iconInset = 18;
        }
        if (exact || !Number.isNaN(value)) {
          ctx.fillStyle = theme.text;
          ctx.font = isTotalRow || isTotalCol || isSubtotalRow ? `700 ${theme.font}` : theme.font;
          // Shift the clip window past the icon so long numbers
          // truncate instead of painting over it; right edge unchanged.
          clipText(exact ?? formatter.format(value), x + iconInset, y + rowHeight / 2, columnWidth - iconInset, "right");
          ctx.font = theme.font;
        }
      }
      // Row headers (frozen left), one column per row dimension;
      // parent labels merge vertically across their children.
      const levels = rowHeaderLevels(result, r);
      const levelWidth = rowHeaderWidth / Math.max(1, levels.length);
      levels.forEach((label, level) => {
        const x = level * levelWidth;
        const prev =
          r > 0 ? rowHeaderLevels(result, r - 1).slice(0, level + 1).join(" ") : "";
        const isSpanStart = prev !== levels.slice(0, level + 1).join(" ");
        ctx.fillStyle = isTotalRow
          ? theme.totalBackground
          : theme.headerBackground;
        ctx.fillRect(x, y, levelWidth, rowHeight);
        ctx.strokeStyle = theme.border;
        ctx.strokeRect(x + 0.5, y + 0.5, levelWidth, rowHeight);
        if (isSpanStart && label) {
          ctx.fillStyle = theme.text;
          ctx.font = `600 ${theme.font}`;
          clipText(label, x, y + rowHeight / 2, levelWidth, "left");
          ctx.font = theme.font;
        }
      });
    }
    }

    // Column headers (frozen top): merged spans per level, e.g.
    // Price spanning 202501…202612 on the first header row.
    for (let level = 0; !partial && level < headerLevels; level++) {
      for (const span of headerSpans(result, level)) {
        const x = rowHeaderWidth + span.startColumn * columnWidth - scrollLeft;
        const w = span.span * columnWidth;
        if (x + w < rowHeaderWidth || x > viewportWidth) continue;
        const y = level * rowHeight;
        ctx.fillStyle = theme.headerBackground;
        ctx.fillRect(x, y, w, rowHeight);
        ctx.strokeStyle = theme.border;
        ctx.strokeRect(x + 0.5, y + 0.5, w, rowHeight);
        if (span.label) {
          ctx.fillStyle = theme.text;
          ctx.font = `600 ${theme.font}`;
          const visibleX = Math.max(x, rowHeaderWidth);
          clipText(
            span.label,
            visibleX,
            y + rowHeight / 2,
            x + w - visibleX,
            level === 0 && span.span > 1 ? "left" : "left",
          );
          ctx.font = theme.font;
        }
      }
    }
    // Corner
    if (!partial) {
    ctx.fillStyle = theme.headerBackground;
    ctx.fillRect(0, 0, rowHeaderWidth, headerHeight);
    ctx.strokeStyle = theme.border;
    ctx.strokeRect(0.5, 0.5, rowHeaderWidth, headerHeight);
    ctx.fillStyle = theme.text;
    ctx.font = `600 ${theme.font}`;
    clipText(
      result.spec.rows.join(" / ") || "Σ Values",
      0,
      headerHeight - rowHeight / 2,
      rowHeaderWidth,
      "left",
    );
    }

    // Active cell outline
    const ax = rowHeaderWidth + selection.column * columnWidth - scrollLeft;
    const ay = headerHeight + selection.row * rowHeight - scrollTop;
    ctx.strokeStyle = theme.activeOutline;
    ctx.lineWidth = 2;
    ctx.strokeRect(ax + 1, ay + 1, columnWidth - 2, rowHeight - 2);
    ctx.lineWidth = 1;
    lastPaintRef.current = {
      result, scrollTop, scrollLeft, selectionKey, layoutKey,
      canvasWidth, canvasHeight,
    };
  }, [
    result, scroll, selection, viewportWidth, height, rowHeight,
    columnWidth, rowHeaderWidth, headerHeight, headerLevels, formatter, theme, columnRanges, conditionalFormat,
  ]);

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

  const onMouseDown = (event: MouseEvent<HTMLCanvasElement>): void => {
    const rect = event.currentTarget.getBoundingClientRect();
    const x = event.clientX - rect.left + scroll.left;
    const y = event.clientY - rect.top + scroll.top;
    if (y < headerHeight && x >= rowHeaderWidth) {
      // Near a column boundary in the header: drag to resize columns.
      const boundary =
        rowHeaderWidth +
        Math.round((x - rowHeaderWidth) / columnWidth) * columnWidth;
      if (Math.abs(x - boundary) <= 6) {
        const startX = event.clientX;
        const startWidth = columnWidth;
        const onMove = (move: globalThis.MouseEvent) =>
          setColumnWidth(
            Math.max(48, Math.min(480, startWidth + move.clientX - startX)),
          );
        const onUp = () => {
          window.removeEventListener("mousemove", onMove);
          window.removeEventListener("mouseup", onUp);
        };
        window.addEventListener("mousemove", onMove);
        window.addEventListener("mouseup", onUp);
        return;
      }
      return;
    }
    if (x < rowHeaderWidth || y < headerHeight) return;
    const column = Math.floor((x - rowHeaderWidth) / columnWidth);
    const row = Math.floor((y - headerHeight) / rowHeight);
    moveSelection(row, column, event.shiftKey);
    containerRef.current?.focus();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (editing) return;
    const { row, column } = selection;
    if (onCellEdit && (event.key === "Enter" || event.key === "F2")) {
      const current = cellAt(result, row, column);
      setEditing({ row, column, draft: Number.isNaN(current) ? "" : String(current) });
      event.preventDefault();
      return;
    }
    if (
      onCellEdit && event.key.length === 1 && !event.ctrlKey && !event.metaKey &&
      /[0-9.\-]/.test(event.key)
    ) {
      setEditing({ row, column, draft: event.key });
      event.preventDefault();
      return;
    }
    const page = Math.max(1, Math.floor(height / rowHeight) - 1);
    const extend = event.shiftKey;
    switch (event.key) {
      case "ArrowDown": moveSelection(row + 1, column, extend); break;
      case "ArrowUp": moveSelection(row - 1, column, extend); break;
      case "ArrowRight": moveSelection(row, column + 1, extend); break;
      case "ArrowLeft": moveSelection(row, column - 1, extend); break;
      case "PageDown": moveSelection(row + page, column, extend); break;
      case "PageUp": moveSelection(row - page, column, extend); break;
      case "Home":
        moveSelection(event.ctrlKey || event.metaKey ? 0 : row, 0, extend);
        break;
      case "End":
        moveSelection(
          event.ctrlKey || event.metaKey ? result.rowCount - 1 : row,
          result.columnCount - 1, extend,
        );
        break;
      case "a": case "A":
        if (event.ctrlKey || event.metaKey) {
          setSelection({
            row: result.rowCount - 1, column: result.columnCount - 1,
            anchorRow: 0, anchorColumn: 0,
          });
          break;
        }
        return;
      case "c": case "C":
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

  return (
    <div
      ref={containerRef}
      className="cc-grid cc-canvas-grid"
      role="grid"
      aria-rowcount={result.rowCount}
      aria-colcount={result.columnCount}
      aria-label={`Pivot result, ${result.rowCount} rows by ${result.columnCount} columns`}
      tabIndex={0}
      style={{ height, overflow: "auto", position: "relative" }}
      onScroll={(e) =>
        setScroll({ top: e.currentTarget.scrollTop, left: e.currentTarget.scrollLeft })
      }
      onKeyDown={onKeyDown}
    >
      <div style={{ width: totalWidth, height: totalHeight, position: "relative" }}>
        <canvas
          ref={canvasRef}
          style={{
            position: "sticky",
            top: 0,
            left: 0,
            width: viewportWidth,
            height,
            display: "block",
          }}
          onMouseDown={onMouseDown}
          onDoubleClick={() => onDrillThrough?.(selection.row, selection.column)}
        />
        {editing && (
          <input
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
            onChange={(e) => setEditing({ ...editing, draft: e.target.value })}
            onBlur={() => setEditing(null)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                const value = Number(editing.draft);
                if (!Number.isNaN(value)) onCellEdit?.(editing.row, editing.column, value);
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
        )}
      </div>
    </div>
  );
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}
