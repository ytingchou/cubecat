import type { PivotResult } from "@cubecat/core";

/**
 * Result-matrix diff for Canvas dirty-region repaint.
 *
 * When only cell values change (the common case while dragging
 * fields or tweaking a filter), repainting the whole viewport is
 * wasted work: the canvas clips to the bounding box of changed
 * cells and paints only those. Any structural change — shape, keys,
 * measure names, row kinds, layout — forces a full repaint, because
 * headers and merged spans may all move.
 */
export interface DirtyRect {
  rowStart: number;
  rowEnd: number;
  columnStart: number;
  columnEnd: number;
}

export interface DirtyRegion extends DirtyRect {
  changedCells: number;
  /**
   * Changed-cell rectangles (row runs, vertically merged). Painting
   * these instead of the bounding box matters: one changed cell also
   * moves its row/column/grand totals, which would stretch a bounding
   * box across the whole matrix for ~4 changed cells.
   */
  rects: DirtyRect[];
  /** True when structure changed and everything must repaint. */
  full: boolean;
}

const FULL: DirtyRegion = {
  rowStart: 0,
  rowEnd: -1,
  columnStart: 0,
  columnEnd: -1,
  changedCells: 0,
  rects: [],
  full: true,
};

function keysEqual(
  a: PivotResult["rowKeys"],
  b: PivotResult["rowKeys"],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const ka = a[i]!;
    const kb = b[i]!;
    if (ka.length !== kb.length) return false;
    for (let j = 0; j < ka.length; j++) {
      if (ka[j] !== kb[j]) return false;
    }
  }
  return true;
}

export function diffPivotResults(
  prev: PivotResult,
  next: PivotResult,
): DirtyRegion {
  if (
    prev.rowCount !== next.rowCount ||
    prev.columnCount !== next.columnCount ||
    prev.valuesPosition !== next.valuesPosition ||
    prev.hasRowGrandTotal !== next.hasRowGrandTotal ||
    prev.hasColumnGrandTotal !== next.hasColumnGrandTotal ||
    prev.measureNames.length !== next.measureNames.length ||
    prev.measureNames.some((name, i) => name !== next.measureNames[i]) ||
    prev.rowKinds.some((kind, i) => kind !== next.rowKinds[i]) ||
    !keysEqual(prev.rowKeys, next.rowKeys) ||
    !keysEqual(prev.columnKeys, next.columnKeys)
  ) {
    return { ...FULL, rowEnd: next.rowCount - 1, columnEnd: next.columnCount - 1 };
  }

  let rowStart = Number.POSITIVE_INFINITY;
  let rowEnd = -1;
  let columnStart = Number.POSITIVE_INFINITY;
  let columnEnd = -1;
  let changedCells = 0;
  const rects: DirtyRect[] = [];
  const { rowCount, columnCount } = next;
  for (let r = 0; r < rowCount; r++) {
    const base = r * columnCount;
    for (let c = 0; c < columnCount; c++) {
      const a = prev.cells[base + c]!;
      const b = next.cells[base + c]!;
      const sameValue = a === b || (Number.isNaN(a) && Number.isNaN(b));
      const sameExact =
        (prev.exactText?.[base + c] ?? null) ===
        (next.exactText?.[base + c] ?? null);
      if (sameValue && sameExact) continue;
      changedCells++;
      const lastRect = rects[rects.length - 1];
      if (
        lastRect &&
        lastRect.rowStart === r &&
        lastRect.rowEnd === r &&
        lastRect.columnEnd === c - 1
      ) {
        lastRect.columnEnd = c;
      } else {
        rects.push({ rowStart: r, rowEnd: r, columnStart: c, columnEnd: c });
      }
      if (r < rowStart) rowStart = r;
      if (r > rowEnd) rowEnd = r;
      if (c < columnStart) columnStart = c;
      if (c > columnEnd) columnEnd = c;
    }
  }
  if (changedCells === 0) {
    return { rowStart: 0, rowEnd: -1, columnStart: 0, columnEnd: -1, changedCells: 0, rects: [], full: false };
  }
  // Vertically merge identical column spans on adjacent rows.
  const merged: DirtyRect[] = [];
  for (const rect of rects) {
    const above = merged.find(
      (m) =>
        m.rowEnd === rect.rowStart - 1 &&
        m.columnStart === rect.columnStart &&
        m.columnEnd === rect.columnEnd,
    );
    if (above) above.rowEnd = rect.rowEnd;
    else merged.push({ ...rect });
  }
  return { rowStart, rowEnd, columnStart, columnEnd, changedCells, rects: merged, full: false };
}
