import { describe, expect, it } from "vitest";
import {
  Decimal,
  Field,
  RecordBatch,
  Schema,
  Struct,
  Table,
  makeBuilder,
  makeData,
  tableFromArrays,
  tableToIPC,
} from "apache-arrow";
import { decodeLz4Frame, xxhash32 } from "../src/lz4.js";
import { cellAt, pivot } from "@cubecat/core";
import { fromArrowIPC, fromArrowTable } from "../src/index.js";

describe("arrow adapter", () => {
  it("converts an Arrow table and pivots it", () => {
    const arrow = tableFromArrays({
      region: ["N", "N", "S"],
      amount: Float64Array.from([10, 5, 7]),
    });
    const table = fromArrowTable(arrow);
    const result = pivot(table, {
      version: 1,
      rows: ["region"],
      columns: [],
      values: [{ field: "amount", agg: "sum" }],
    });
    expect(cellAt(result, 0, 0)).toBe(15);
    expect(cellAt(result, 1, 0)).toBe(7);
  });

  it("round-trips Arrow IPC bytes", async () => {
    const arrow = tableFromArrays({
      region: ["N", "S"],
      amount: Float64Array.from([3, 4]),
    });
    const bytes = tableToIPC(arrow, "stream");
    const table = await fromArrowIPC(
      (async function* () {
        yield bytes;
      })(),
    );
    expect(table.rowCount).toBe(2);
    expect(table.column("amount").type).toBe("number");
  });
});

describe("arrow zero-copy", () => {
  it("adopts numeric buffers without copying", () => {
    const arrow = tableFromArrays({
      region: ["N", "N", "S"],
      amount: Float64Array.from([10, 5, 7]),
    });
    const table = fromArrowTable(arrow);
    const arrowBuffer = arrow.getChild("amount")!.data[0]!.values.buffer;
    expect(table.column("amount").values.buffer).toBe(arrowBuffer);
    const result = pivot(table, {
      version: 1,
      rows: ["region"],
      columns: [],
      values: [{ field: "amount", agg: "sum" }],
    });
    expect(cellAt(result, 0, 0)).toBe(15);
  });
});

describe("arrow decimal128", () => {
  it("converts scaled words to exact decimal strings", async () => {
    const { decimalWordsToString } = await import("../src/index.js");
    // 9007199254740993.000001 scaled by 1e6, as 4 LE Uint32 words
    let scaled = 9007199254740993000001n;
    const words = new Uint32Array(4);
    for (let i = 0; i < 4; i++) {
      words[i] = Number(scaled & 0xffffffffn);
      scaled >>= 32n;
    }
    expect(decimalWordsToString(words, 6)).toBe("9007199254740993.000001");
    expect(decimalWordsToString(new Uint32Array([0xffffffff, 0xffffffff, 0xffffffff, 0xffffffff]), 6)).toBe("-0.000001");
    expect(decimalWordsToString(new Uint32Array([42, 0, 0, 0]), 0)).toBe("42");
  });
});

describe("lz4 frame decoder", () => {
  const frame = (blocks: Array<{ data: Uint8Array; stored?: boolean }>): Uint8Array => {
    const header = new Uint8Array([0x60, 0x40]); // v1, independent, 64 KiB
    const parts: Uint8Array[] = [
      new Uint8Array([0x04, 0x22, 0x4d, 0x18]),
      header,
      new Uint8Array([(xxhash32(header) >>> 8) & 0xff]),
    ];
    for (const block of blocks) {
      const size = new Uint8Array(4);
      new DataView(size.buffer).setUint32(
        0,
        block.data.length | (block.stored ? 0x80000000 : 0),
        true,
      );
      parts.push(size, block.data);
    }
    parts.push(new Uint8Array(4)); // EndMark
    const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
    let at = 0;
    for (const part of parts) {
      out.set(part, at);
      at += part.length;
    }
    return out;
  };

  it("decodes stored and compressed blocks with matches", () => {
    expect(xxhash32(new Uint8Array(0))).toBe(0x02cc5d05);
    expect(xxhash32(new TextEncoder().encode("abc"))).toBe(0x32d153ff);
    // >=16-byte stripe path, cross-checked against commons-compress.
    expect(xxhash32(new Uint8Array(16).fill(0xff))).toBe(0xd85160aa);
    expect(xxhash32(new Uint8Array(240).fill(0xff))).toBe(0x8c0714ff);
    // "abc" literals + match(offset 3, len 6) = "abcabcabc"
    const compressed = new Uint8Array([0x32, 0x61, 0x62, 0x63, 0x03, 0x00]);
    expect(new TextDecoder().decode(decodeLz4Frame(frame([{ data: compressed }])))).toBe("abcabcabc");
    expect(
      new TextDecoder().decode(
        decodeLz4Frame(frame([{ data: new TextEncoder().encode("hello"), stored: true }])),
      ),
    ).toBe("hello");
  });

  it("rejects corrupt frames", () => {
    expect(() => decodeLz4Frame(new Uint8Array([1, 2, 3, 4, 5]))).toThrow(/magic/);
    const bad = frame([{ data: new Uint8Array([0x10, 0x61]) }]);
    bad[6] ^= 0xff; // header checksum
    expect(() => decodeLz4Frame(bad)).toThrow(/checksum/);
  });
});

describe("arrow multi-batch fast path", () => {
  it("unifies dictionaries across batches and keeps nulls", () => {
    const a = tableFromArrays({
      region: ["N", "S", null],
      amount: Float64Array.from([1, 2, 3]),
    });
    const b = tableFromArrays({
      region: ["S", "E", "N"],
      amount: Float64Array.from([4, 5, 6]),
    });
    // Same schema, but batch 2 carries its own dictionary (dictionary
    // replacement): codes must be remapped, not concatenated raw.
    const batch2 = new RecordBatch(
      a.schema,
      makeData({
        type: new Struct(a.schema.fields),
        length: 3,
        nullCount: 0,
        children: [b.getChild("region")!.data[0]!, b.getChild("amount")!.data[0]!],
      }),
    );
    const table = new Table([new RecordBatch(a.schema, a.data[0]!), batch2]);
    const converted = fromArrowTable(table);
    expect(converted.rowCount).toBe(6);
    expect(converted.column("region").dictionary).toEqual(["N", "S", "E"]);
    const result = pivot(converted, {
      version: 1,
      rows: ["region"],
      columns: [],
      values: [{ field: "amount", agg: "sum" }],
    });
    const byRegion = new Map(result.rowKeys.map((k, i) => [k[0], cellAt(result, i, 0)]));
    expect(byRegion.get("N")).toBe(7);
    expect(byRegion.get("S")).toBe(6);
    expect(byRegion.get("E")).toBe(5);
  });

  it("converts Decimal128 batches exactly without string round-trip", () => {
    const decimalVector = (scaled: bigint[]) => {
      const builder = makeBuilder({ type: new Decimal(6, 20, 128) });
      for (const value of scaled) {
        const words = new Uint32Array(4);
        let v = BigInt.asUintN(128, value);
        for (let i = 0; i < 4; i++) {
          words[i] = Number(v & 0xffffffffn);
          v >>= 32n;
        }
        builder.append(words);
      }
      builder.finish();
      return builder.toVector();
    };
    const region = tableFromArrays({ region: ["N", "N"] }).getChild("region")!;
    const price = decimalVector([1_500_000n, 2_250_000n]); // 1.5 + 2.25
    const schema = new Schema([
      new Field("region", region.type, true),
      new Field("price", price.type, true),
    ]);
    const batch = new RecordBatch(
      schema,
      makeData({
        type: new Struct(schema.fields),
        length: 2,
        nullCount: 0,
        children: [region.data[0]!, price.data[0]!],
      }),
    );
    const converted = fromArrowTable(new Table([batch, batch]));
    const result = pivot(converted, {
      version: 1,
      rows: ["region"],
      columns: [],
      values: [{ field: "price", agg: "sum" }],
    });
    expect(result.exactText?.[0]).toBe("7.5");
  });
});
