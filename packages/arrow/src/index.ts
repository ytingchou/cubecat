import {
  ColumnarTable,
  TableBuilder,
  type Column,
  type Scalar,
} from "@cubecat/core";
import {
  RecordBatchReader,
  Table as ArrowTable,
  type Vector,
} from "apache-arrow";

/**
 * Apache Arrow → CubeCat.
 *
 * Zero-copy fast path (default): single-batch tables whose columns are
 * dictionary-encoded (no nulls) or Float64/Int32 numeric (no nulls)
 * adopt Arrow's buffers directly as views — no copy, no per-row walk.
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
  const builder = new TableBuilder(fields);
  const vectors = fields.map((name) => table.getChild(name)!);
  for (let row = 0; row < table.numRows; row++) {
    builder.appendRow(vectors.map((vector) => normalize(vector.get(row))));
  }
  return builder.build();
}

function adoptColumn(name: string, vector: Vector, rowCount: number): Column | null {
  if (vector.data.length !== 1) return null;
  const data = vector.data[0]!;
  if (data.nullCount !== 0) return null;
  const typeName = vector.type.toString();
  if (typeName.startsWith("Dictionary<") && data.dictionary) {
    const dictionary = data.dictionary.toArray() as Scalar[];
    const raw = data.values as Int8Array | Int16Array | Int32Array;
    if (raw.length < rowCount) return null;
    const codes =
      raw instanceof Int8Array
        ? new Uint8Array(raw.buffer, raw.byteOffset, rowCount)
        : raw instanceof Int16Array
          ? new Uint16Array(raw.buffer, raw.byteOffset, rowCount)
          : new Uint32Array(raw.buffer, raw.byteOffset, rowCount);
    return {
      name,
      type: typeof dictionary[0] === "number" ? "number" : "string",
      dictionary,
      codes,
      nullCode: codes instanceof Uint8Array ? 0xff : codes instanceof Uint16Array ? 0xffff : 0xffffffff,
      values: new Float64Array(0),
    };
  }
  if (typeName === "Float64" || typeName === "Int32") {
    const raw = data.values as Float64Array | Int32Array;
    if (raw.length < rowCount) return null;
    return {
      name,
      type: "number",
      dictionary: [],
      codes: new Uint32Array(0),
      nullCode: 0xffffffff,
      values: raw.subarray(0, rowCount) as Float64Array | Int32Array,
      distinctCount: rowCount,
    };
  }
  return null;
}

/** Parse an Arrow IPC stream (file or streaming format) from bytes. */
export async function fromArrowIPC(
  source: AsyncIterable<Uint8Array> | ReadableStream<Uint8Array>,
  options?: { zeroCopy?: boolean },
): Promise<ColumnarTable> {
  const reader = await RecordBatchReader.from(source as AsyncIterable<Uint8Array>);
  const batches = [];
  for await (const batch of reader) batches.push(batch);
  return fromArrowTable(new ArrowTable(batches), options);
}

function normalize(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === "bigint") return Number(value);
  if (value instanceof Date) return value.getTime();
  return value;
}

export type { Vector };
