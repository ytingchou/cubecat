import { TableBuilder, type ColumnarTable } from "@cubecat/core";
import {
  RecordBatchReader,
  Table as ArrowTable,
  type Vector,
} from "apache-arrow";

/**
 * Apache Arrow → CubeCat.
 *
 * Arrow is the preferred wire format for large datasets: it is already
 * columnar and dictionary-encoded, so conversion is a typed-array walk,
 * not a parse. A 300 MB Arrow IPC stream from DuckDB / Polars / a
 * backend service lands in the pivot engine with no row objects.
 *
 * v0.2 converts through TableBuilder (correct for every Arrow type).
 * A zero-copy path that adopts Arrow's buffers directly is tracked in
 * docs/ROADMAP.md — it needs null-bitmap and dictionary unification.
 */
export function fromArrowTable(table: ArrowTable): ColumnarTable {
  const fields = table.schema.fields.map((f) => f.name);
  const builder = new TableBuilder(fields);
  const vectors = fields.map((name) => table.getChild(name)!);
  for (let row = 0; row < table.numRows; row++) {
    builder.appendRow(vectors.map((vector) => normalize(vector.get(row))));
  }
  return builder.build();
}

/** Parse an Arrow IPC stream (file or streaming format) from bytes. */
export async function fromArrowIPC(
  source: AsyncIterable<Uint8Array> | ReadableStream<Uint8Array>,
): Promise<ColumnarTable> {
  const reader = await RecordBatchReader.from(
    source as AsyncIterable<Uint8Array>,
  );
  const batches = [];
  for await (const batch of reader) batches.push(batch);
  return fromArrowTable(new ArrowTable(batches));
}

function normalize(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === "bigint") return Number(value);
  if (value instanceof Date) return value.getTime();
  return value;
}

export type { Vector };
