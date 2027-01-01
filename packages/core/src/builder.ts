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
  private sawValue = false;
  private sawBoolean = false;
  count = 0;

  constructor(readonly name: string) {}

  append(raw: unknown): void {
    const scalar = toScalar(raw);
    if (scalar === null) {
      this.pushCode(-1);
      this.pushValue(Number.NaN);
      this.count++;
      return;
    }
    this.sawValue = true;
    if (typeof scalar === "boolean") this.sawBoolean = true;
    if (typeof scalar !== "number") this.allNumeric = false;
    // Separate maps per type: no per-cell key string allocation.
    let code: number | undefined;
    if (typeof scalar === "number") {
      code = this.codeOfNumber.get(scalar);
      if (code === undefined) {
        code = this.dictionary.length;
        this.dictionary.push(scalar);
        this.codeOfNumber.set(scalar, code);
      }
    } else {
      const key = String(scalar);
      code = this.codeOfString.get(key);
      if (code === undefined) {
        code = this.dictionary.length;
        this.dictionary.push(scalar);
        this.codeOfString.set(key, code);
      }
    }
    this.pushCode(code);
    this.pushValue(typeof scalar === "number" ? scalar : Number.NaN);
    this.count++;
  }

  /**
   * CSV fast path: numeric-looking strings become numbers (and join the
   * Float64 measure array) unless a non-numeric value later proves the
   * column is really text — then the values array is dropped at build().
   */
  appendString(text: string): void {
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

  private pushCode(code: number): void {
    if (this.codeOffset === CHUNK) {
      this.codeChunks.push(this.codeChunk);
      this.codeChunk = new Int32Array(CHUNK);
      this.codeOffset = 0;
    }
    this.codeChunk[this.codeOffset++] = code;
  }

  private pushValue(value: number): void {
    // valueChunks share the code chunk cadence: flush together.
    const index = this.count % CHUNK;
    if (index === 0 && this.count > 0) {
      this.valueChunks.push(this.valueChunk);
      this.valueChunk = new Float64Array(CHUNK);
    }
    this.valueChunk[index] = value;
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

    const type: FieldType =
      this.sawValue && this.allNumeric
        ? "number"
        : this.sawBoolean && this.dictionary.every((d) => typeof d === "boolean")
          ? "boolean"
          : "string";

    let values = new Float64Array(0);
    if (type === "number") {
      values = new Float64Array(n);
      let offset = 0;
      for (const chunk of this.valueChunks) {
        values.set(chunk, offset);
        offset += CHUNK;
      }
      values.set(this.valueChunk.subarray(0, n - offset), offset);
    }

    return { name: this.name, type, dictionary: this.dictionary, codes, nullCode, values };
  }
}

export class TableBuilder {
  private readonly builders: ColumnBuilder[];
  readonly fields: readonly string[];
  rowCount = 0;

  constructor(fields: string[]) {
    this.fields = fields;
    this.builders = fields.map((f) => new ColumnBuilder(f));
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
