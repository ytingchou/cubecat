import type { FieldType, Scalar } from "./types.js";

/**
 * ColumnarTable — the memory story, sized for 300 MB datasets in Chrome.
 *
 * A naive grid stores millions of row objects; each object plus its
 * property shapes costs hundreds of bytes before any data. CubeCat stores
 * columns, and every byte is accounted for:
 *
 *  - dimension columns are dictionary-encoded. Distinct members live once
 *    in `dictionary`; each row is one code whose width adapts to
 *    cardinality: Uint8 (≤254 members), Uint16 (≤65,534), else Uint32.
 *    A region column costs 1 byte/row, not 4.
 *  - numeric columns additionally keep one Float64Array (8 bytes/row).
 *    Non-numeric columns keep no values array at all.
 *  - nulls need no bitmap: the all-ones code (255 / 65535 / 2^32-1) is
 *    the null sentinel.
 *
 * A 1M-row × 6-column sales table is ~20 MB retained (vs ~74 MB for a
 * fixed Int32+Float64+bitmap layout, and several hundred MB as row
 * objects). Aggregation runs over typed arrays with zero per-row
 * allocation — the same trick DevExpress cxPivotGrid uses natively.
 * See docs/adr/0002-300mb-in-chrome.md for the full 300 MB strategy
 * (worker isolation, OPFS streaming ingest, canvas rendering).
 */
export type CodeArray = Uint8Array | Uint16Array | Uint32Array;

export interface Column {
  name: string;
  type: FieldType;
  /** Distinct members for dimension use; index = code. */
  dictionary: Scalar[];
  /** Per-row dictionary code; `nullCode` means null. */
  codes: CodeArray;
  nullCode: number;
  /**
   * Per-row numeric value; empty for non-numeric columns. Width adapts:
   * Int32 for integer columns, Float32/Float64 otherwise — a 100-column
   * Oracle extract is mostly integers and codes, not doubles.
   */
  values: Float64Array | Float32Array | Int32Array | BigInt64Array;
  /** Distinct count when dictionary was dropped (measure-only column). */
  distinctCount?: number;
  /** Oracle NUMBER(p,s): scale of BigInt64 scaled values. */
  decimalScale?: number;
  decimalPrecision?: number;
}

export class ColumnarTable {
  readonly rowCount: number;
  readonly columns: ReadonlyMap<string, Column>;
  /** Loaded fields only — what pivot() can use right now. */
  readonly fieldNames: readonly string[];
  /**
   * Full extract schema when known (projection pushdown): fields the
   * backend can supply on demand, including ones not loaded yet.
   * Equals fieldNames for a fully-loaded table.
   */
  readonly knownFieldNames: readonly string[];

  private constructor(
    rowCount: number,
    columns: Map<string, Column>,
    knownFieldNames?: readonly string[],
  ) {
    this.rowCount = rowCount;
    this.columns = columns;
    this.fieldNames = [...columns.keys()];
    // Known schema always covers loaded fields, order-stable, deduped.
    const known = [...(knownFieldNames ?? [])];
    for (const name of this.fieldNames) {
      if (!known.includes(name)) known.push(name);
    }
    this.knownFieldNames = [...new Set(known)];
  }

  static fromRows(
    rows: readonly Record<string, unknown>[],
    options?: { fields?: string[] },
  ): ColumnarTable {
    const fields = options?.fields ?? collectFields(rows);
    const columns = new Map<string, Column>();
    for (const field of fields) {
      columns.set(
        field,
        encodeColumn(field, rows.length, (i) => rows[i]![field]),
      );
    }
    return new ColumnarTable(rows.length, columns);
  }

  /** Build directly from column arrays — the streaming/Arrow ingest path. */
  static fromColumns(data: Record<string, readonly unknown[]>): ColumnarTable {
    const fields = Object.keys(data);
    const rowCount = fields.length === 0 ? 0 : data[fields[0]!]!.length;
    const columns = new Map<string, Column>();
    for (const field of fields) {
      const raw = data[field]!;
      if (raw.length !== rowCount) {
        throw new Error(
          `Column "${field}" has ${raw.length} values, expected ${rowCount}.`,
        );
      }
      columns.set(field, encodeColumn(field, rowCount, (i) => raw[i]));
    }
    return new ColumnarTable(rowCount, columns);
  }

  /** Internal: build from already-encoded columns (builder / deserialize). */
  static fromEncodedColumns(
    rowCount: number,
    columns: Map<string, Column>,
    knownFieldNames?: readonly string[],
  ): ColumnarTable {
    return new ColumnarTable(rowCount, columns, knownFieldNames);
  }

  /**
   * Declare the full extract schema without loading every column
   * (projection pushdown): pivot diagnostics can then distinguish
   * "fetch this column" (CC032) from "no such field" (CC010).
   */
  withKnownFields(knownFieldNames: readonly string[]): ColumnarTable {
    return new ColumnarTable(
      this.rowCount,
      new Map(this.columns),
      knownFieldNames,
    );
  }

  /** True when the field is in the known schema (loaded or not). */
  isKnownField(name: string): boolean {
    return this.knownFieldNames.includes(name);
  }

  /** True when the field's data is actually in memory. */
  isLoaded(name: string): boolean {
    return this.columns.has(name);
  }

  /** Known-but-not-loaded fields among `fields`, in request order. */
  missingFields(fields: Iterable<string>): string[] {
    const out: string[] = [];
    for (const field of fields) {
      if (field !== "*" && !this.columns.has(field) && !out.includes(field)) {
        out.push(field);
      }
    }
    return out;
  }

  /**
   * Column subset view (shares encoded columns, no copy). The known
   * schema is preserved so dropped columns can be re-fetched later.
   */
  selectColumns(names: readonly string[]): ColumnarTable {
    const columns = new Map<string, Column>();
    for (const name of names) columns.set(name, this.column(name));
    return new ColumnarTable(this.rowCount, columns, this.knownFieldNames);
  }

  /**
   * Append (or replace) one column from raw values or an encoded
   * Column — the late-fetch half of projection pushdown. Returns a
   * new table; existing encoded columns are shared, not copied.
   */
  appendColumn(
    name: string,
    values: readonly unknown[] | Column,
  ): ColumnarTable {
    if (Array.isArray(values) && values.length !== this.rowCount) {
      throw new Error(
        `Column "${name}" has ${values.length} values, expected ${this.rowCount}.`,
      );
    }
    const column: Column = Array.isArray(values)
      ? encodeColumn(name, this.rowCount, (i) => values[i])
      : (values as Column);
    return this.mergeColumns([column]);
  }

  /**
   * Merge late-fetched columns into a new table. Accepts another
   * ColumnarTable (e.g. a one-column Arrow extract) or encoded
   * columns. Row counts must match — column chunks are row-aligned
   * slices of the same extract, never a join. Same-name columns are
   * replaced (refresh), known schemas are unioned.
   */
  mergeColumns(
    source: ColumnarTable | Iterable<Column>,
  ): ColumnarTable {
    const incoming =
      source instanceof ColumnarTable ? source.columns.values() : source;
    const columns = new Map(this.columns);
    for (const column of incoming) {
      const length =
        column.codes.length > 0 ? column.codes.length : column.values.length;
      if (length !== this.rowCount && this.rowCount > 0) {
        throw new Error(
          `Column "${column.name}" has ${length} rows, expected ${this.rowCount} (column chunks must be row-aligned).`,
        );
      }
      columns.set(column.name, column);
    }
    const known =
      source instanceof ColumnarTable
        ? [...this.knownFieldNames, ...source.knownFieldNames]
        : this.knownFieldNames;
    return new ColumnarTable(this.rowCount, columns, known);
  }

  column(name: string): Column {
    const col = this.columns.get(name);
    if (!col) {
      throw new Error(
        this.isKnownField(name)
          ? `[CC032] Field "${name}" is known but not loaded (projection pushdown). Fetch it (e.g. ?columns=${name}) and mergeColumns() it in. Loaded: ${this.fieldNames.join(", ")}`
          : `Unknown field "${name}". Available: ${this.fieldNames.join(", ")}`,
      );
    }
    return col;
  }

  hasField(name: string): boolean {
    return this.columns.has(name);
  }

  /** Honest retained-byte accounting for the columnar storage. */
  memoryBytes(): number {
    let bytes = 0;
    for (const col of this.columns.values()) {
      bytes += col.codes.byteLength + col.values.byteLength;
      for (const member of col.dictionary) {
        bytes += typeof member === "string" ? member.length * 2 + 24 : 16;
      }
    }
    return bytes;
  }

  /** Field metadata for designers / AI agents: type + cardinality. */
  describe(): Array<{ name: string; type: FieldType; cardinality: number }> {
    return this.fieldNames.map((name) => {
      const col = this.columns.get(name)!;
      return { name, type: col.type, cardinality: col.distinctCount ?? col.dictionary.length };
    });
  }
}

/** Member lookup honoring the null sentinel. */
export function memberAt(col: Column, row: number): Scalar {
  const code = col.codes[row]!;
  return code === col.nullCode ? null : col.dictionary[code]!;
}

function collectFields(rows: readonly Record<string, unknown>[]): string[] {
  const seen = new Set<string>();
  // Sample head + tail so sparse late-appearing keys are still found,
  // without scanning millions of rows just to learn the schema.
  const sample = Math.min(rows.length, 1000);
  for (let i = 0; i < sample; i++) {
    for (const key of Object.keys(rows[i]!)) seen.add(key);
  }
  for (let i = Math.max(sample, rows.length - 100); i < rows.length; i++) {
    for (const key of Object.keys(rows[i]!)) seen.add(key);
  }
  return [...seen];
}

function encodeColumn(
  name: string,
  n: number,
  get: (row: number) => unknown,
): Column {
  // Pass 1 into scratch Int32 codes; downcast once cardinality is known.
  // Scratch is freed after ingest — retained memory is what matters.
  const scratch = new Int32Array(n);
  const dictionary: Scalar[] = [];
  // Separate maps per type: no per-cell key string allocation.
  const codeOfString = new Map<string, number>();
  const codeOfNumber = new Map<number, number>();
  let type: FieldType = "string";
  let typeLocked = false;
  let numericValues: Float64Array | null = null;
  let allInteger = true;
  let minValue = Number.POSITIVE_INFINITY;
  let maxValue = Number.NEGATIVE_INFINITY;

  for (let i = 0; i < n; i++) {
    const raw = get(i);
    const scalar = toScalar(raw);
    if (scalar === null) {
      scratch[i] = -1;
      if (numericValues) numericValues[i] = Number.NaN;
      continue;
    }
    if (!typeLocked) {
      type =
        raw instanceof Date
          ? "date"
          : typeof scalar === "number"
            ? "number"
            : typeof scalar === "boolean"
              ? "boolean"
              : "string";
      typeLocked = true;
      if (type === "number" || type === "date") {
        numericValues = new Float64Array(n).fill(Number.NaN);
      }
    }
    let code: number | undefined;
    if (typeof scalar === "number") {
      code = codeOfNumber.get(scalar);
      if (code === undefined) {
        code = dictionary.length;
        dictionary.push(scalar);
        codeOfNumber.set(scalar, code);
      }
      if (!Number.isInteger(scalar)) allInteger = false;
      if (scalar < minValue) minValue = scalar;
      if (scalar > maxValue) maxValue = scalar;
    } else {
      const key = String(scalar);
      code = codeOfString.get(key);
      if (code === undefined) {
        code = dictionary.length;
        dictionary.push(scalar);
        codeOfString.set(key, code);
      }
    }
    scratch[i] = code;
    if (numericValues && typeof scalar === "number") {
      numericValues[i] = scalar;
    }
  }

  const cardinality = dictionary.length;
  let codes: CodeArray;
  let nullCode: number;
  if (cardinality <= 254) {
    codes = new Uint8Array(n);
    nullCode = 0xff;
  } else if (cardinality <= 65_534) {
    codes = new Uint16Array(n);
    nullCode = 0xffff;
  } else {
    codes = new Uint32Array(n);
    nullCode = 0xffffffff;
  }
  for (let i = 0; i < n; i++) {
    const code = scratch[i]!;
    codes[i] = code < 0 ? nullCode : code;
  }

  // Adaptive value width, matching TableBuilder: integer columns
  // retain Int32 (4 B/row), not Float64 (8 B/row). NaN nulls become 0
  // in Int32 storage, same convention as the builder.
  let values: Column["values"] = numericValues ?? new Float64Array(0);
  if (
    numericValues &&
    allInteger &&
    minValue >= -2_147_483_648 &&
    maxValue <= 2_147_483_647
  ) {
    values = Int32Array.from(numericValues, (v) =>
      Number.isNaN(v) ? 0 : v,
    );
  }

  return { name, type, dictionary, codes, nullCode, values };
}

function toScalar(raw: unknown): Scalar {
  if (raw === null || raw === undefined) return null;
  if (raw instanceof Date) return raw.getTime();
  if (
    typeof raw === "string" ||
    typeof raw === "number" ||
    typeof raw === "boolean"
  ) {
    return raw;
  }
  return String(raw);
}

/** Natural member ordering: numbers numerically, strings locale-aware. */
export function compareScalars(a: Scalar, b: Scalar): number {
  if (a === b) return 0;
  if (a === null) return -1;
  if (b === null) return 1;
  if (typeof a === "number" && typeof b === "number") return a - b;
  if (typeof a === "boolean" && typeof b === "boolean") {
    return Number(a) - Number(b);
  }
  return String(a).localeCompare(String(b), undefined, { numeric: true });
}
