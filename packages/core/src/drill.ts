import { formatDecimal } from "./decimal.js";
import {
  compareScalars,
  memberAt,
  type Column,
  type ColumnarTable,
} from "./table.js";
import type { FilterSpec, PivotSpec, Scalar } from "./types.js";

/**
 * Drill-through: the source rows behind one pivot cell.
 *
 * Matches spec.rows against rowKey, spec.columns against columnKey,
 * and applies spec.filters with the same semantics as the kernel.
 * Grouping dimensions (spec.groups) match on their grouped label.
 *
 * Key conventions:
 * - rowKey is the result row's key tuple. A subtotal row key
 *   (["North", "North Subtotal"]) drills the whole group; a shorter
 *   key drills that prefix.
 * - columnKey is the column-dimension tuple. For valuesPosition
 *   "outer" results, passing the full columnKeys entry (measure name
 *   first) also works — the measure level is dropped.
 * - "Grand Total" in a key means "no constraint on that dimension".
 *
 * Returns at most `limit` materialized rows (all table fields) plus
 * the exact total match count. Scanning is O(table rows); matching
 * rows beyond the limit are counted, not materialized.
 */
export function drillThrough(
  table: ColumnarTable,
  spec: PivotSpec,
  rowKey: Scalar[],
  columnKey: Scalar[],
  limit = 100,
): { rows: Array<Record<string, Scalar>>; total: number } {
  const rowDims = spec.rows.map((field) => dimension(table, spec, field));
  let colKey = columnKey;
  if (
    (spec.valuesPosition ?? "inner") === "outer" &&
    colKey.length === spec.columns.length + 1
  ) {
    colKey = colKey.slice(1);
  }
  const colDims = spec.columns.map((field) =>
    dimension(table, spec, field),
  );
  const filters = (spec.filters ?? []).map((filter) => ({
    filter,
    dim: dimension(table, spec, filter.field),
  }));

  const rows: Array<Record<string, Scalar>> = [];
  let total = 0;
  for (let i = 0; i < table.rowCount; i++) {
    if (!matchesKey(rowDims, rowKey, i, true)) continue;
    if (!matchesKey(colDims, colKey, i, false)) continue;
    if (!filters.every(({ filter, dim }) => matchesFilter(dim(i), filter))) {
      continue;
    }
    total++;
    if (rows.length < limit) rows.push(materializeRow(table, i));
  }
  return { rows, total };
}

type Dimension = (row: number) => Scalar;

/** Resolve a dimension field, honoring virtual grouping dimensions. */
function dimension(
  table: ColumnarTable,
  spec: PivotSpec,
  field: string,
): Dimension {
  const group = spec.groups?.find((g) => g.as === field);
  if (group) {
    const source = table.column(group.field);
    return (row) => groupLabel(cellValue(source, row, table.rowCount), group);
  }
  const col = table.column(field);
  return (row) => cellValue(col, row, table.rowCount);
}

function matchesKey(
  dims: Dimension[],
  key: Scalar[],
  row: number,
  isRowKey: boolean,
): boolean {
  for (let d = 0; d < dims.length; d++) {
    const expected = key[d];
    if (expected === undefined) return true; // prefix key: rest free
    if (expected === "Grand Total") continue;
    if (
      isRowKey &&
      d > 0 &&
      typeof expected === "string" &&
      expected.endsWith(" Subtotal")
    ) {
      return true; // subtotal row: constrain only the group prefix
    }
    if (dims[d]!(row) !== expected) return false;
  }
  return true;
}

function matchesFilter(member: Scalar, filter: FilterSpec): boolean {
  const v = filter.value;
  switch (filter.op) {
    case "isNull":
      return member === null;
    case "isNotNull":
      return member !== null;
    case "eq":
      return member === (v as Scalar);
    case "neq":
      return member !== (v as Scalar);
    case "in":
      return Array.isArray(v) && v.includes(member);
    case "notIn":
      return Array.isArray(v) && !v.includes(member);
    case "gt":
      return member !== null && compareScalars(member, v as Scalar) > 0;
    case "gte":
      return member !== null && compareScalars(member, v as Scalar) >= 0;
    case "lt":
      return member !== null && compareScalars(member, v as Scalar) < 0;
    case "lte":
      return member !== null && compareScalars(member, v as Scalar) <= 0;
    case "between":
      return (
        member !== null &&
        Array.isArray(v) &&
        compareScalars(member, v[0]!) >= 0 &&
        compareScalars(member, v[1]!) <= 0
      );
    case "contains":
      return typeof member === "string" && member.includes(String(v));
    case "startsWith":
      return typeof member === "string" && member.startsWith(String(v));
  }
}

/**
 * One cell as a Scalar. Measure-only columns have no dictionary codes:
 * decimals come back as exact formatted text, numbers as numbers.
 */
function cellValue(col: Column, row: number, rowCount: number): Scalar {
  if (col.codes.length > 0) return memberAt(col, row);
  if (col.type === "decimal") return decimalCell(col, row, rowCount);
  const value = Number(col.values[row] ?? Number.NaN);
  return Number.isNaN(value) ? null : value;
}

function materializeRow(
  table: ColumnarTable,
  row: number,
): Record<string, Scalar> {
  const out: Record<string, Scalar> = {};
  for (const field of table.fieldNames) {
    const col = table.column(field);
    out[field] = cellValue(col, row, table.rowCount);
  }
  return out;
}

function decimalCell(
  col: Column,
  row: number,
  rowCount: number,
): Scalar {
  const values = col.values as BigInt64Array;
  const scaled =
    values.length === rowCount * 2
      ? (values[row * 2]! << 64n) | BigInt.asUintN(64, values[row * 2 + 1]!)
      : values[row]!;
  if (scaled === -(1n << 127n)) return null;
  return formatDecimal(scaled, col.decimalScale ?? 0).replace(/,/g, "");
}

function groupLabel(
  member: Scalar,
  group: NonNullable<PivotSpec["groups"]>[number],
): string | null {
  if (member === null) return null;
  if (group.kind === "number-bin") {
    const value = Number(member);
    if (Number.isNaN(value)) return String(member);
    const size = group.binSize ?? 100;
    const start = Math.floor(value / size) * size;
    return `${start}–${start + size - 1}`;
  }
  const text = String(member);
  const match = text.match(/^(\d{4})-(\d{2})/) ?? text.match(/^(\d{4})(\d{2})/);
  if (!match) return text;
  return group.kind === "date-year" ? match[1]! : `${match[1]}-${match[2]}`;
}
