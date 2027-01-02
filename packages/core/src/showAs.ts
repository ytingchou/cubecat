import type { MeasureSpec, Scalar } from "./types.js";

/** Show-as transforms over the dense [row][colGroup][measure] matrix
 *  (last row/colGroup = grand totals). Shared by kernel and engine. */
export function applyShowAs(
  full: Float64Array,
  rows: number, // includes total row at rows-1
  colGroups: number, // includes total group at colGroups-1
  measures: number,
  specs: MeasureSpec[],
  rowKeys: Scalar[][] = [],
  columnKeys: Scalar[][] = [],
): void {
  const at = (r: number, c: number, m: number) =>
    full[r * colGroups * measures + c * measures + m]!;
  const set = (r: number, c: number, m: number, v: number) => {
    full[r * colGroups * measures + c * measures + m] = v;
  };
  const R = rows - 1;
  const C = colGroups - 1;

  specs.forEach((measure, m) => {
    const showAs = measure.showAs ?? "value";
    if (showAs === "value") return;
    // Snapshot this measure's plane; transforms read original values.
    const plane = new Float64Array(rows * colGroups); // budget-exempt: single-measure snapshot, bounded by the input result/state plane
    for (let r = 0; r < rows; r++)
      for (let c = 0; c < colGroups; c++) plane[r * colGroups + c] = at(r, c, m);
    const p = (r: number, c: number) => plane[r * colGroups + c]!;

    for (let r = 0; r < R; r++) {
      for (let c = 0; c < C; c++) {
        const v = p(r, c);
        let next = v;
        switch (showAs) {
          case "percentOfGrandTotal":
            next = v / p(R, C);
            break;
          case "percentOfRowTotal":
            next = v / p(r, C);
            break;
          case "percentOfColumnTotal":
            next = v / p(R, c);
            break;
          case "runningTotalDown": {
            let acc = 0;
            for (let rr = 0; rr <= r; rr++) acc += nanToZero(p(rr, c));
            next = acc;
            break;
          }
          case "runningTotalAcross": {
            let acc = 0;
            for (let cc = 0; cc <= c; cc++) acc += nanToZero(p(r, cc));
            next = acc;
            break;
          }
          case "differenceFromPreviousRow":
            next = r === 0 ? Number.NaN : v - p(r - 1, c);
            break;
          case "percentDifferenceFromPreviousRow":
            next = r === 0 ? Number.NaN : (v - p(r - 1, c)) / Math.abs(p(r - 1, c));
            break;
          case "rankInColumn": {
            let rank = 1;
            for (let rr = 0; rr < R; rr++) if (p(rr, c) > v) rank++;
            next = Number.isNaN(v) ? Number.NaN : rank;
            break;
          }
          case "rankInRow": {
            let rank = 1;
            for (let cc = 0; cc < C; cc++) if (p(r, cc) > v) rank++;
            next = Number.isNaN(v) ? Number.NaN : rank;
            break;
          }
          case "percentOfParentRowTotal": {
            // Share of the parent (first row dimension) subtotal.
            let parent = 0;
            for (let rr = 0; rr < R; rr++)
              if (rowKeys[rr]?.[0] === rowKeys[r]?.[0]) parent += nanToZero(p(rr, c));
            next = parent === 0 ? Number.NaN : v / parent;
            break;
          }
          case "percentOfParentColumnTotal": {
            let parent = 0;
            for (let cc = 0; cc < C; cc++)
              if (columnKeys[cc]?.[0] === columnKeys[c]?.[0]) parent += nanToZero(p(r, cc));
            next = parent === 0 ? Number.NaN : v / parent;
            break;
          }
          case "index":
            // Excel Index: (cell/rowTotal) / (columnTotal/grandTotal).
            next = (v / p(r, C)) / (p(R, c) / p(R, C));
            break;
          default:
            break;
        }
        set(r, c, m, next);
      }
    }
  });
}

function nanToZero(v: number): number {
  return Number.isNaN(v) ? 0 : v;
}

