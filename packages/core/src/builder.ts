import {
  parseDecimal,
  type DecimalType,
  type FieldTypeOption,
} from "./decimal.js";
import { ColumnarTable, type CodeArray, type Column } from "./table.js";
import type { FieldType, Scalar } from "./types.js";

const CHUNK = 65_536;
const NUMERIC = /^-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

/**
 * Incremental columnar builder — the streaming ingest core.
 *
 * Rows arrive in chunks (CSV parser, Arrow batches, network stream) and
 * are dictionary-encoded on arrival into fixed-size typed-array chunks.
 * The full dataset never exists as row objects or one giant string, so a
 * 300 MB file's peak memory is the columnar result plus one chunk —
 * not the file, plus its parsed objects, plus the result.
 */
class ColumnBuilder {
  readonly dictionary: Scalar[] = [];
  private readonly codeOfString = new Map<string, number>();
  private readonly codeOfNumber = new Map<number, number>();
  private codeChunks: Int32Array[] = [];
  private codeChunk = new Int32Array(CHUNK);
  private codeOffset = 0;
  private valueChunks: Float64Array[] = [];
  private valueChunk = new Float64Array(CHUNK);
  /** Stays true while every non-null value seen is numeric. */
  private allNumeric = true;
  private allInteger = true;
  private minValue = Number.POSITIVE_INFINITY;
  private maxValue = Number.NEGATIVE_INFINITY;
  private nullCount = 0;
  private dictionaryDropped = false;
  private sawValue = false;
  private sawBoolean = false;
  private lastString: string | null = null;
  private lastStringCode = -1;
  count = 0;
  private decimalChunks: BigInt64Array[] = [];
  private decimalMaxAbs = 0n;
  // Decimal128 storage: hi/lo Int64 pair per value (NUMBER(20,6)
  // scaled exceeds Int64, so one word is not enough).
  private decimalChunk = new BigInt64Array(CHUNK * 2);

  constructor(
    readonly name: string,
    private readonly decimal?: DecimalType,
    declaredNumber = false,
  ) {
    // Declared numeric measure: skip dictionary maintenance from the
    // first row — the map is the dominant ingest cost for wide
    // Oracle extracts with dozens of numeric columns.
    if (declaredNumber) this.dictionaryDropped = true;
  }

  append(raw: unknown): void {
    if (this.decimal) {
      this.appendDecimal(raw);
      return;
    }
    const scalar = toScalar(raw);
    if (scalar === null) {
      this.nullCount++;
      this.push(-1, Number.NaN);
      this.count++;
      return;
    }
    this.sawValue = true;
    if (typeof scalar === "boolean") this.sawBoolean = true;
    if (typeof scalar !== "number") {
      this.allNumeric = false;
    } else {
      if (!Number.isInteger(scalar)) this.allInteger = false;
      if (scalar < this.minValue) this.minValue = scalar;
      if (scalar > this.maxValue) this.maxValue = scalar;
    }
    // Measure-only switch: a numeric column whose distinct count
    // explodes (prices, amounts) stops maintaining a dictionary —
    // grouping by it is meaningless and the map dominates ingest cost.
    if (
      !this.dictionaryDropped &&
      this.allNumeric &&
      this.dictionary.length > 20_000 &&
      this.dictionary.length > this.count * 0.5
    ) {
      this.dictionaryDropped = true;
      this.codeOfNumber.clear();
      this.dictionary.length = 0;
    }
    if (this.dictionaryDropped && typeof scalar === "number") {
      this.push(0, scalar);
      this.count++;
      return;
    }
    // Separate maps per type: no per-cell key string allocation.
    let code: number | undefined;
    if (typeof scalar === "number") {
      code = this.codeOfNumber.get(scalar);
      if (code === undefined) {
        code = this.dictionary.length;
        this.dictionary.push(scalar);
        this.codeOfNumber.set(scalar, code);
      }
    } else if (typeof scalar === "string" && scalar === this.lastString) {
      code = this.lastStringCode;
    } else {
      const key = String(scalar);
      code = this.codeOfString.get(key);
      if (code === undefined) {
        code = this.dictionary.length;
        this.dictionary.push(scalar);
        this.codeOfString.set(key, code);
      }
      if (typeof scalar === "string") {
        this.lastString = scalar;
        this.lastStringCode = code;
      }
    }
    this.push(code, typeof scalar === "number" ? scalar : Number.NaN);
    this.count++;
  }

  /**
   * CSV fast path: numeric-looking strings become numbers (and join the
   * Float64 measure array) unless a non-numeric value later proves the
   * column is really text — then the values array is dropped at build().
   */
  private appendDecimal(raw: unknown): void {
    const spec = this.decimal!;
    if (raw === null || raw === undefined || raw === "") {
      this.nullCount++;
      // Decimal128 null sentinel: -(2^127), outside NUMBER(38) range.
      this.pushDecimal(-(1n << 127n));
      this.count++;
      return;
    }
    this.sawValue = true;
    // Measure-only by default: no dictionary/codes for decimal columns.
    // Grouping by a NUMBER(20,6) price is meaningless, and building a
    // string dictionary per cell is what makes Oracle extracts explode.
    const scaled = parseDecimal(raw as string | number | bigint, spec);
    if (scaled > this.decimalMaxAbs) this.decimalMaxAbs = scaled;
    if (-scaled > this.decimalMaxAbs) this.decimalMaxAbs = -scaled;
    this.pushDecimal(scaled);
    this.count++;
  }

  private pushDecimal(value: bigint): void {
    const index = this.count % CHUNK;
    if (index === 0 && this.count > 0) {
      this.decimalChunks.push(this.decimalChunk);
      this.decimalChunk = new BigInt64Array(CHUNK * 2);
    }
    this.decimalChunk[index * 2] = value >> 64n;
    this.decimalChunk[index * 2 + 1] = BigInt.asIntN(64, value);
  }

  appendString(text: string): void {
    if (this.decimal) {
      this.appendDecimal(text === "" ? null : text);
      return;
    }
    if (text === "") {
      this.append(null);
      return;
    }
    if (this.allNumeric && NUMERIC.test(text)) {
      this.append(Number(text));
      return;
    }
    this.allNumeric = false;
    this.append(text);
  }

  /** Code + value share one chunk cadence and one offset counter. */
  private push(code: number, value: number): void {
    if (this.codeOffset === CHUNK) {
      this.codeChunks.push(this.codeChunk);
      this.codeChunk = new Int32Array(CHUNK);
      this.valueChunks.push(this.valueChunk);
      this.valueChunk = new Float64Array(CHUNK);
      this.codeOffset = 0;
    }
    this.codeChunk[this.codeOffset] = code;
    this.valueChunk[this.codeOffset] = value;
    this.codeOffset++;
  }

  build(): Column {
    const n = this.count;
    const cardinality = this.dictionary.length;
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
    let written = 0;
    const copyChunk = (chunk: Int32Array, length: number): void => {
      for (let i = 0; i < length; i++) {
        const code = chunk[i]!;
        codes[written++] = code < 0 ? nullCode : code;
      }
    };
    for (const chunk of this.codeChunks) copyChunk(chunk, CHUNK);
    copyChunk(this.codeChunk, this.codeOffset);

    if (this.decimal) {
      const flat128 = new BigInt64Array(n * 2);
      let offset = 0;
      for (const chunk of this.decimalChunks) {
        flat128.set(chunk, offset);
        offset += CHUNK * 2;
      }
      flat128.set(
        this.decimalChunk.subarray(0, (n - offset / 2) * 2),
        offset,
      );
      // Adaptive width: most NUMBER(20,6) prices fit scaled Int64
      // (8 bytes/row); only truly huge values pay decimal128 (16).
      const fitsInt64 =
        this.decimalMaxAbs <= 9_223_372_036_854_775_807n && this.nullCount === 0;
      let values: BigInt64Array = flat128;
      if (fitsInt64) {
        values = new BigInt64Array(n);
        for (let i = 0; i < n; i++) values[i] = flat128[i * 2 + 1]!;
      }
      return {
        name: this.name,
        type: "decimal",
        dictionary: [],
        codes: new Uint8Array(0),
        nullCode: 0xff,
        values,
        decimalScale: this.decimal.scale,
        decimalPrecision: this.decimal.precision,
      };
    }

    const type: FieldType =
      this.sawValue && this.allNumeric
        ? "number"
        : this.sawBoolean && this.dictionary.every((d) => typeof d === "boolean")
          ? "boolean"
          : "string";

    let values: Float64Array | Float32Array | Int32Array = new Float64Array(0);
    if (type === "number") {
      const flat = new Float64Array(n);
      let offset = 0;
      for (const chunk of this.valueChunks) {
        flat.set(chunk, offset);
        offset += CHUNK;
      }
      flat.set(this.valueChunk.subarray(0, n - offset), offset);
      const fitsInt32 =
        this.allInteger &&
        this.minValue >= -2_147_483_648 &&
        this.maxValue <= 2_147_483_647;
      values = fitsInt32 ? Int32Array.from(flat, (v) => (Number.isNaN(v) ? 0 : v)) : flat;
    }

    // Measure-only optimization: a near-unique numeric column (prices,
    // amounts) gains nothing from dictionary codes — grouping by it is
    // meaningless and codes+dictionary would double its footprint.
    // Drop both; validation rejects using it as a dimension.
    const dropCodes =
      type === "number" &&
      (this.dictionaryDropped ||
        (cardinality > 20_000 &&
          cardinality > n * 0.5 &&
          (this.nullCount === 0 || values instanceof Float64Array)));
    if (dropCodes) {
      return {
        name: this.name,
        type,
        dictionary: [],
        codes: new Uint8Array(0),
        nullCode: 0xff,
        values,
        distinctCount: cardinality,
      };
    }

    return { name: this.name, type, dictionary: this.dictionary, codes, nullCode, values };
  }
}

export interface TableBuilderOptions {
  /**
   * Declared field types, e.g. Oracle NUMBER(20,6):
   * { PRICE: { type: "decimal", precision: 20, scale: 6 } }
   */
  fieldTypes?: Record<string, FieldTypeOption>;
}

export class TableBuilder {
  private readonly builders: ColumnBuilder[];
  readonly fields: readonly string[];
  rowCount = 0;

  constructor(fields: string[], options: TableBuilderOptions = {}) {
    this.fields = fields;
    this.builders = fields.map((f) => {
      const declared = options.fieldTypes?.[f];
      return new ColumnBuilder(
        f,
        declared?.type === "decimal" ? declared : undefined,
        declared?.type === "number",
      );
    });
  }

  appendRow(values: readonly unknown[]): void {
    for (let i = 0; i < this.builders.length; i++) {
      this.builders[i]!.append(values[i] ?? null);
    }
    this.rowCount++;
  }

  appendStringRow(values: readonly string[]): void {
    for (let i = 0; i < this.builders.length; i++) {
      this.builders[i]!.appendString(values[i] ?? "");
    }
    this.rowCount++;
  }

  appendRows(rows: readonly Record<string, unknown>[]): void {
    for (const row of rows) {
      for (let i = 0; i < this.builders.length; i++) {
        this.builders[i]!.append(row[this.fields[i]!] ?? null);
      }
      this.rowCount++;
    }
  }

  build(): ColumnarTable {
    const columns = new Map<string, Column>();
    for (const builder of this.builders) {
      columns.set(builder.name, builder.build());
    }
    return ColumnarTable.fromEncodedColumns(this.rowCount, columns);
  }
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
