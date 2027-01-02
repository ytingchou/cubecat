import {
  ColumnarTable,
  TableBuilder,
  type CodeArray,
  type Column,
  type Scalar,
} from "@cubecat/core";
import {
  CompressionType,
  RecordBatchReader,
  Table as ArrowTable,
  compressionRegistry,
  type Vector,
} from "apache-arrow";
import { decodeLz4Frame } from "./lz4.js";

/**
 * Apache Arrow → CubeCat.
 *
 * Fast paths (default), in order:
 *  1. Single-batch, no-null dictionary/Float64/Int32 columns adopt
 *     Arrow's buffers zero-copy as views.
 *  2. Multi-batch dictionary columns unify dictionaries across
 *     batches (remap via lookup table) and concatenate codes;
 *     Float64/Int32/Decimal128 columns concatenate/word-shuffle
 *     typed arrays. No per-row objects, no string round-trip for
 *     decimals — this is what makes BFF Arrow parse beat NDJSON.
 *     True zero-copy is impossible here without chunked columns in
 *     the public Column shape; concatenation is one memcpy per column.
 * Numeric columns adopted this way are measure-only (no dictionary);
 * pass { zeroCopy: false } to group by a numeric column instead.
 * Other shapes fall back to TableBuilder conversion.
 */
export function fromArrowTable(
  table: ArrowTable,
  options?: { zeroCopy?: boolean },
): ColumnarTable {
  const fields = table.schema.fields.map((f) => f.name);
  if (options?.zeroCopy ?? true) {
    const columns = new Map<string, Column>();
    let allFast = true;
    for (const name of fields) {
      const column = adoptColumn(name, table.getChild(name)!, table.numRows);
      if (column) columns.set(name, column);
      else { allFast = false; break; }
    }
    if (allFast) return ColumnarTable.fromEncodedColumns(table.numRows, columns);
  }
  // Decimal128 columns (Oracle NUMBER(20)/(20,6)) must stay exact:
  // declare them as CubeCat decimals and feed scaled-integer words
  // as decimal strings, never through Float64.
  const fieldTypes: Record<
    string,
    { type: "decimal"; precision: number; scale: number }
  > = {};
  const decimalScales = new Map<string, number>();
  for (const field of table.schema.fields) {
    const type = field.type as { precision?: number; scale?: number };
    if (field.type.toString().startsWith("Decimal") &&
        typeof type.precision === "number" &&
        typeof type.scale === "number") {
      fieldTypes[field.name] = {
        type: "decimal",
        precision: type.precision,
        scale: type.scale,
      };
      decimalScales.set(field.name, type.scale);
    }
  }
  const builder = new TableBuilder(fields, { fieldTypes });
  const vectors = fields.map((name) => table.getChild(name)!);
  for (let row = 0; row < table.numRows; row++) {
    builder.appendRow(
      vectors.map((vector, i) => {
        const scale = decimalScales.get(fields[i]!);
        const value = vector.get(row);
        return scale === undefined
          ? normalize(value)
          : value === null || value === undefined
            ? null
            : decimalWordsToString(value as Uint32Array, scale);
      }),
    );
  }
  return builder.build();
}

function isNull(data: Vector["data"][number], row: number): boolean {
  if (data.nullCount === 0) return false;
  const bit = data.offset + row;
  return ((data.nullBitmap[bit >>> 3]! >>> (bit & 7)) & 1) === 0;
}

function codeArray(cardinality: number, rowCount: number): { codes: CodeArray; nullCode: number } {
  if (cardinality <= 254) return { codes: new Uint8Array(rowCount), nullCode: 0xff };
  if (cardinality <= 65_534) return { codes: new Uint16Array(rowCount), nullCode: 0xffff };
  return { codes: new Uint32Array(rowCount), nullCode: 0xffffffff };
}

function adoptColumn(name: string, vector: Vector, rowCount: number): Column | null {
  const typeName = vector.type.toString();
  if (typeName.startsWith("Dictionary<")) return adoptDictionary(name, vector, rowCount);
  if (typeName === "Float64" || typeName === "Int32") {
    return adoptNumeric(name, vector, rowCount, typeName);
  }
  if (typeName.startsWith("Decimal")) return adoptDecimal(name, vector, rowCount);
  if (typeName === "Int64") return adoptInt64(name, vector, rowCount);
  if (typeName.startsWith("Date")) return adoptDate(name, vector, rowCount, typeName);
  if (typeName === "Utf8" || typeName === "LargeUtf8") {
    return adoptUtf8(name, vector, rowCount);
  }
  if (typeName === "Bool") return adoptBool(name, vector, rowCount);
  if (/^(Float32|Int8|Int16|Uint8|Uint16|Uint32)$/.test(typeName)) {
    return adoptSmallNumeric(name, vector, rowCount);
  }
  return null;
}

function adoptDictionary(name: string, vector: Vector, rowCount: number): Column | null {
  // Zero-copy: one batch, no nulls, codes already unsigned-viewable.
  if (vector.data.length === 1) {
    const data = vector.data[0]!;
    if (data.nullCount === 0 && data.dictionary) {
      const dictionary = data.dictionary.toArray() as Scalar[];
      const raw = data.values as Int8Array | Int16Array | Int32Array;
      if (
        raw.length >= data.offset + rowCount &&
        dictionary.length <= (raw instanceof Int8Array ? 254 : raw instanceof Int16Array ? 65_534 : 0xfffffffe)
      ) {
        const codes =
          raw instanceof Int8Array
            ? new Uint8Array(raw.buffer, raw.byteOffset + data.offset, rowCount)
            : raw instanceof Int16Array
              ? new Uint16Array(raw.buffer, raw.byteOffset + data.offset * 2, rowCount)
              : new Uint32Array(raw.buffer, raw.byteOffset + data.offset * 4, rowCount);
        return {
          name,
          type: typeof dictionary[0] === "number" ? "number" : "string",
          dictionary,
          codes,
          nullCode: codes instanceof Uint8Array ? 0xff : codes instanceof Uint16Array ? 0xffff : 0xffffffff,
          values: new Float64Array(0),
        };
      }
    }
  }
  // Multi-batch: unify dictionaries, remap codes through a lookup
  // table per batch, concatenate into one code array.
  const dictionary: Scalar[] = [];
  const codeOf = new Map<string, number>();
  const remaps: Uint32Array[] = [];
  for (const data of vector.data) {
    if (!data.dictionary) return null;
    const members = data.dictionary.toArray() as Scalar[];
    const remap = new Uint32Array(members.length);
    for (let i = 0; i < members.length; i++) {
      const member = members[i]!;
      const key = `${typeof member}:${String(member)}`;
      let code = codeOf.get(key);
      if (code === undefined) {
        code = dictionary.length;
        dictionary.push(member);
        codeOf.set(key, code);
      }
      remap[i] = code;
    }
    remaps.push(remap);
  }
  const { codes, nullCode } = codeArray(dictionary.length, rowCount);
  const numeric = dictionary.length > 0 && dictionary.every((d) => typeof d === "number");
  const values = numeric ? new Float64Array(rowCount) : new Float64Array(0);
  let written = 0;
  vector.data.forEach((data, batch) => {
    const raw = data.values as ArrayLike<number>;
    const remap = remaps[batch]!;
    for (let i = 0; i < data.length; i++) {
      if (isNull(data, i)) {
        codes[written] = nullCode;
        if (numeric) values[written] = Number.NaN;
      } else {
        const code = remap[Number(raw[data.offset + i])]!;
        codes[written] = code;
        if (numeric) values[written] = dictionary[code] as number;
      }
      written++;
    }
  });
  return {
    name,
    type: numeric ? "number" : dictionary.every((d) => typeof d === "boolean") && dictionary.length > 0 ? "boolean" : "string",
    dictionary,
    codes,
    nullCode,
    values,
  };
}

function adoptNumeric(
  name: string,
  vector: Vector,
  rowCount: number,
  typeName: "Float64" | "Int32",
): Column | null {
  // Zero-copy single batch without nulls.
  if (vector.data.length === 1 && vector.data[0]!.nullCount === 0) {
    const data = vector.data[0]!;
    const raw = data.values as Float64Array | Int32Array;
    if (raw.length >= data.offset + rowCount) {
      return {
        name,
        type: "number",
        dictionary: [],
        codes: new Uint32Array(0),
        nullCode: 0xffffffff,
        values: raw.subarray(data.offset, data.offset + rowCount) as Float64Array | Int32Array,
        distinctCount: rowCount,
      };
    }
  }
  const values =
    typeName === "Float64" ? new Float64Array(rowCount) : new Int32Array(rowCount);
  let written = 0;
  for (const data of vector.data) {
    const raw = data.values as ArrayLike<number>;
    if (data.nullCount === 0) {
      values.set(
        (raw as Float64Array | Int32Array).subarray(data.offset, data.offset + data.length),
        written,
      );
      written += data.length;
    } else {
      for (let i = 0; i < data.length; i++) {
        values[written++] = isNull(data, i)
          ? typeName === "Float64"
            ? Number.NaN
            : 0
          : Number(raw[data.offset + i]);
      }
    }
  }
  return {
    name,
    type: "number",
    dictionary: [],
    codes: new Uint32Array(0),
    nullCode: 0xffffffff,
    values,
    distinctCount: rowCount,
  };
}

function adoptDecimal(name: string, vector: Vector, rowCount: number): Column | null {
  const type = vector.type as { precision?: number; scale?: number };
  if (typeof type.precision !== "number" || typeof type.scale !== "number") {
    return null;
  }
  // Arrow Decimal128 buffer: 4 little-endian Uint32 words per value.
  // CubeCat stores hi/lo signed Int64 pairs; shuffle words directly —
  // no BigInt string round-trip per cell.
  const flat128 = new BigInt64Array(rowCount * 2);
  let fitsInt64 = true;
  let written = 0;
  for (const data of vector.data) {
    const words = data.values as Uint32Array;
    for (let i = 0; i < data.length; i++) {
      const at = (data.offset + i) * 4;
      if (isNull(data, i)) {
        // Decimal128 null sentinel -(2^127), matching TableBuilder.
        flat128[written * 2] = -(1n << 63n);
        flat128[written * 2 + 1] = 0n;
        fitsInt64 = false;
      } else {
        const lo = BigInt.asIntN(
          64,
          BigInt(words[at]! >>> 0) | (BigInt(words[at + 1]! >>> 0) << 32n),
        );
        const hi = BigInt.asIntN(
          64,
          BigInt(words[at + 2]! >>> 0) | (BigInt(words[at + 3]! >>> 0) << 32n),
        );
        flat128[written * 2] = hi;
        flat128[written * 2 + 1] = lo;
        // Fits one Int64 iff hi is the sign extension of lo.
        if (hi !== (lo < 0n ? -1n : 0n)) fitsInt64 = false;
      }
      written++;
    }
  }
  let values: BigInt64Array = flat128;
  if (fitsInt64) {
    values = new BigInt64Array(rowCount);
    for (let i = 0; i < rowCount; i++) values[i] = flat128[i * 2 + 1]!;
  }
  return {
    name,
    type: "decimal",
    dictionary: [],
    codes: new Uint8Array(0),
    nullCode: 0xff,
    values,
    decimalScale: type.scale,
    decimalPrecision: type.precision,
  };
}

/**
 * Int64 (e.g. COUNT(*) / NUMBER(20) as BIGINT): keep exact as a
 * scale-0 decimal instead of rounding through Float64. Measure-only,
 * like other adopted numerics.
 */
function adoptInt64(name: string, vector: Vector, rowCount: number): Column {
  let hasNull = false;
  for (const data of vector.data) if (data.nullCount > 0) hasNull = true;
  const values = new BigInt64Array(hasNull ? rowCount * 2 : rowCount);
  let written = 0;
  for (const data of vector.data) {
    const raw = data.values as BigInt64Array;
    for (let i = 0; i < data.length; i++) {
      if (hasNull) {
        if (isNull(data, i)) {
          values[written * 2] = -(1n << 63n);
          values[written * 2 + 1] = 0n;
        } else {
          const v = raw[data.offset + i]!;
          values[written * 2] = v < 0n ? -1n : 0n;
          values[written * 2 + 1] = v;
        }
      } else {
        values[written] = raw[data.offset + i]!;
      }
      written++;
    }
  }
  return {
    name,
    type: "decimal",
    dictionary: [],
    codes: new Uint8Array(0),
    nullCode: 0xff,
    values,
    decimalScale: 0,
    decimalPrecision: 19,
  };
}

/** Date32 (epoch days) / Date64 (epoch ms) → date column, epoch ms. */
function adoptDate(
  name: string,
  vector: Vector,
  rowCount: number,
  typeName: string,
): Column {
  const dayUnit = typeName.startsWith("Date32");
  const dictionary: Scalar[] = [];
  const codeOf = new Map<number, number>();
  const scratch = new Int32Array(rowCount);
  const values = new Float64Array(rowCount);
  let written = 0;
  for (const data of vector.data) {
    const raw = data.values as ArrayLike<number | bigint>;
    for (let i = 0; i < data.length; i++) {
      if (isNull(data, i)) {
        scratch[written] = -1;
        values[written] = Number.NaN;
      } else {
        const ms = dayUnit
          ? Number(raw[data.offset + i]) * 86_400_000
          : Number(raw[data.offset + i]);
        let code = codeOf.get(ms);
        if (code === undefined) {
          code = dictionary.length;
          dictionary.push(ms);
          codeOf.set(ms, code);
        }
        scratch[written] = code;
        values[written] = ms;
      }
      written++;
    }
  }
  const { codes, nullCode } = codeArray(dictionary.length, rowCount);
  for (let i = 0; i < rowCount; i++) {
    codes[i] = scratch[i]! < 0 ? nullCode : scratch[i]!;
  }
  return { name, type: "date", dictionary, codes, nullCode, values };
}

/** Plain Utf8: dictionary-encode this column only, not the table. */
function adoptUtf8(name: string, vector: Vector, rowCount: number): Column {
  const dictionary: Scalar[] = [];
  const codeOf = new Map<string, number>();
  const scratch = new Int32Array(rowCount);
  for (let i = 0; i < rowCount; i++) {
    const value = vector.get(i) as string | null;
    if (value === null || value === undefined) {
      scratch[i] = -1;
      continue;
    }
    let code = codeOf.get(value);
    if (code === undefined) {
      code = dictionary.length;
      dictionary.push(value);
      codeOf.set(value, code);
    }
    scratch[i] = code;
  }
  const { codes, nullCode } = codeArray(dictionary.length, rowCount);
  for (let i = 0; i < rowCount; i++) {
    codes[i] = scratch[i]! < 0 ? nullCode : scratch[i]!;
  }
  return {
    name,
    type: "string",
    dictionary,
    codes,
    nullCode,
    values: new Float64Array(0),
  };
}

function adoptBool(name: string, vector: Vector, rowCount: number): Column {
  const { codes, nullCode } = codeArray(2, rowCount);
  let written = 0;
  for (const data of vector.data) {
    const bitmap = data.values as Uint8Array;
    for (let i = 0; i < data.length; i++) {
      if (isNull(data, i)) {
        codes[written] = nullCode;
      } else {
        const bit = data.offset + i;
        codes[written] = (bitmap[bit >>> 3]! >>> (bit & 7)) & 1;
      }
      written++;
    }
  }
  return {
    name,
    type: "boolean",
    dictionary: [false, true],
    codes,
    nullCode,
    values: new Float64Array(0),
  };
}

function adoptSmallNumeric(name: string, vector: Vector, rowCount: number): Column {
  const values = new Float64Array(rowCount);
  let written = 0;
  for (const data of vector.data) {
    const raw = data.values as ArrayLike<number>;
    for (let i = 0; i < data.length; i++) {
      values[written++] = isNull(data, i) ? Number.NaN : Number(raw[data.offset + i]);
    }
  }
  return {
    name,
    type: "number",
    dictionary: [],
    codes: new Uint32Array(0),
    nullCode: 0xffffffff,
    values,
    distinctCount: rowCount,
  };
}

let lz4Registered = false;

/**
 * apache-arrow JS has no built-in LZ4 codec — only the registry.
 * Register CubeCat's decoder once (respecting a host-registered
 * codec) so Arrow+LZ4 streams from the BFF just work.
 */
function ensureLz4Codec(): void {
  if (lz4Registered) return;
  lz4Registered = true;
  if (!compressionRegistry.get(CompressionType.LZ4_FRAME)) {
    compressionRegistry.set(CompressionType.LZ4_FRAME, {
      decode: (data: Uint8Array) => decodeLz4Frame(data),
    });
  }
}

/**
 * Parse an Arrow IPC stream (file or streaming format) from bytes.
 * `onProgress` fires per record batch with cumulative rows and
 * bytes consumed so far (bytes counted as the reader pulls them,
 * so the last event is at/near the full stream size).
 */
export async function fromArrowIPC(
  source: AsyncIterable<Uint8Array> | ReadableStream<Uint8Array>,
  options?: {
    zeroCopy?: boolean;
    onProgress?: (progress: { rows: number; bytes: number }) => void;
  },
): Promise<ColumnarTable> {
  ensureLz4Codec();
  let bytes = 0;
  const counted = (async function* () {
    for await (const chunk of source as AsyncIterable<Uint8Array>) {
      bytes += chunk.byteLength;
      yield chunk;
    }
  })();
  const reader = await RecordBatchReader.from(counted);
  const batches = [];
  let rows = 0;
  for await (const batch of reader) {
    batches.push(batch);
    rows += batch.numRows;
    options?.onProgress?.({ rows, bytes });
  }
  return fromArrowTable(new ArrowTable(batches), options);
}

/**
 * Arrow Decimal128 value: 4 little-endian Uint32 words holding a
 * signed scaled integer. Convert to an exact decimal string.
 */
export function decimalWordsToString(words: Uint32Array, scale: number): string {
  let value = 0n;
  for (let i = words.length - 1; i >= 0; i--) {
    value = (value << 32n) | BigInt(words[i]! >>> 0);
  }
  const bits = BigInt(words.length * 32);
  if (value >= 1n << (bits - 1n)) value -= 1n << bits;
  const negative = value < 0n;
  const digits = (negative ? -value : value).toString().padStart(scale + 1, "0");
  const body =
    scale === 0
      ? digits
      : `${digits.slice(0, -scale)}.${digits.slice(-scale)}`;
  return negative ? `-${body}` : body;
}

function normalize(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === "bigint") return Number(value);
  if (value instanceof Date) return value.getTime();
  return value;
}

export type { Vector };
