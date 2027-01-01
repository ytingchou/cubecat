import { describe, expect, it } from "vitest";
import { parseCsvStream, parseCsvText, pivot, cellAt } from "../src/index.js";

const CSV = [
  "region,product,amount,note",
  'North,"Widget, Large",100,"said ""hi"""',
  'South,Widget,200,"line one\nline two"',
  "North,Gadget,,plain",
  "South,Gadget,50,",
].join("\r\n");

describe("streaming CSV ingest", () => {
  it("parses quotes, embedded commas/newlines, CRLF, nulls, numbers", () => {
    const table = parseCsvText(CSV);
    expect(table.rowCount).toBe(4);
    expect(table.column("amount").type).toBe("number");
    expect(table.column("region").dictionary).toEqual(["North", "South"]);
    const result = pivot(table, {
      version: 1,
      rows: ["region"],
      columns: [],
      values: [{ field: "amount", agg: "sum" }],
    });
    expect(cellAt(result, 0, 0)).toBe(100); // North: 100 + null
    expect(cellAt(result, 1, 0)).toBe(250); // South: 200 + 50
  });

  it("survives chunk boundaries at every byte offset", async () => {
    const bytes = new TextEncoder().encode(CSV);
    async function* chunks(size: number) {
      for (let i = 0; i < bytes.length; i += size) {
        yield bytes.slice(i, i + size);
      }
    }
    for (const size of [1, 3, 7, 64]) {
      const table = await parseCsvStream(chunks(size));
      expect(table.rowCount).toBe(4);
      expect(table.column("note").dictionary).toContain("line one\nline two");
      expect(table.column("note").dictionary).toContain('said "hi"');
    }
  });

  it("reports progress and keeps memory columnar at scale", async () => {
    const lines = ["region,amount"];
    for (let i = 0; i < 200_000; i++) {
      lines.push(`${["N", "S", "E", "W"][i % 4]},${i % 1000}`);
    }
    const bytes = new TextEncoder().encode(lines.join("\n"));
    let lastRows = 0;
    const table = await parseCsvStream(
      (async function* () {
        yield bytes;
      })(),
      { onProgress: ({ rows }) => (lastRows = rows) },
    );
    expect(table.rowCount).toBe(200_000);
    expect(lastRows).toBe(200_000);
    // codes Uint8 (200KB) + amounts Float64 (1.6MB) + codes (400KB) ≈ 2.2MB
    expect(table.memoryBytes()).toBeLessThan(3_000_000);
  });
});
