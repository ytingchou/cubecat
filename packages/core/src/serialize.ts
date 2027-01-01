import { ColumnarTable, type CodeArray, type Column } from "./table.js";
import type { FieldType, Scalar } from "./types.js";

/**
 * Zero-copy table transfer for Web Workers.
 *
 * Typed-array buffers are *transferred* (ownership moves, no copy) via
 * postMessage's transfer list, so handing a 300 MB dataset to the compute
 * worker costs microseconds, not a structured-clone of every row.
 * Dictionaries (small) clone normally.
 */
export interface SerializedColumn {
  name: string;
  type: FieldType;
  dictionary: Scalar[];
  codeKind: "u8" | "u16" | "u32";
  codes: ArrayBuffer;
  nullCode: number;
  valueKind: "f64" | "f32" | "i32" | "i64";
  decimalScale?: number;
  decimalPrecision?: number;
  values: ArrayBuffer;
  distinctCount?: number;
}

export interface SerializedTable {
  rowCount: number;
  columns: SerializedColumn[];
  /** Full schema when only a column subset is loaded (projection). */
  knownFieldNames?: string[];
}

export function serializeTable(table: ColumnarTable): {
  data: SerializedTable;
  transferables: ArrayBuffer[];
} {
  const transferables: ArrayBuffer[] = [];
  const columns: SerializedColumn[] = [];
  for (const col of table.columns.values()) {
    // Copy buffers: transferring would detach the caller's table.
    // Callers that own the table exclusively can use serializeTableOwned.
    const codes = col.codes.buffer.slice(
      col.codes.byteOffset,
      col.codes.byteOffset + col.codes.byteLength,
    ) as ArrayBuffer;
    const values = col.values.buffer.slice(
      col.values.byteOffset,
      col.values.byteOffset + col.values.byteLength,
    ) as ArrayBuffer;
    transferables.push(codes, values);
    columns.push({
      name: col.name,
      type: col.type,
      dictionary: col.dictionary,
      codeKind:
        col.codes instanceof Uint8Array
          ? "u8"
          : col.codes instanceof Uint16Array
            ? "u16"
            : "u32",
      codes,
      nullCode: col.nullCode,
      valueKind:
        col.values instanceof BigInt64Array
          ? "i64"
          : col.values instanceof Int32Array
            ? "i32"
            : col.values instanceof Float32Array
              ? "f32"
              : "f64",
      ...(col.decimalScale !== undefined
        ? { decimalScale: col.decimalScale, decimalPrecision: col.decimalPrecision }
        : {}),
      values,
      ...(col.distinctCount !== undefined
        ? { distinctCount: col.distinctCount }
        : {}),
    });
  }
  return {
    data: {
      rowCount: table.rowCount,
      columns,
      knownFieldNames: [...table.knownFieldNames],
    },
    transferables,
  };
}

export function deserializeTable(data: SerializedTable): ColumnarTable {
  const columns = new Map<string, Column>();
  for (const col of data.columns) {
    const codes: CodeArray =
      col.codeKind === "u8"
        ? new Uint8Array(col.codes)
        : col.codeKind === "u16"
          ? new Uint16Array(col.codes)
          : new Uint32Array(col.codes);
    columns.set(col.name, {
      name: col.name,
      type: col.type,
      dictionary: col.dictionary,
      codes,
      nullCode: col.nullCode,
      values:
        col.valueKind === "i64"
          ? new BigInt64Array(col.values)
          : col.valueKind === "i32"
            ? new Int32Array(col.values)
            : col.valueKind === "f32"
              ? new Float32Array(col.values)
              : new Float64Array(col.values),
      ...(col.decimalScale !== undefined
        ? { decimalScale: col.decimalScale, decimalPrecision: col.decimalPrecision }
        : {}),
      ...(col.distinctCount !== undefined
        ? { distinctCount: col.distinctCount }
        : {}),
    });
  }
  // ColumnarTable's constructor is private by design; rebuild via the
  // public column path would re-encode. Use a narrow internal cast.
  const table = Object.create(ColumnarTable.prototype) as ColumnarTable;
  Object.assign(table, {
    rowCount: data.rowCount,
    columns,
    fieldNames: [...columns.keys()],
    knownFieldNames: data.knownFieldNames ?? [...columns.keys()],
  });
  return table;
}
