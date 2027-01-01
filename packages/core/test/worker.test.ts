import { describe, expect, it } from "vitest";
import { ColumnarTable } from "../src/index.js";
import { serializeTable } from "../src/serialize.js";
import { createWorkerHandler } from "../src/worker.js";

describe("worker protocol", () => {
  it("loads a transferred table and pivots off-thread", () => {
    const table = ColumnarTable.fromRows([
      { region: "N", amount: 10 },
      { region: "N", amount: 5 },
      { region: "S", amount: 7 },
    ]);
    const handler = createWorkerHandler();
    const { data } = serializeTable(table);
    const loaded = handler({ id: 1, kind: "load", table: data });
    expect(loaded.response).toMatchObject({ kind: "loaded", rowCount: 3 });

    const { response, transferables } = handler({
      id: 2,
      kind: "pivot",
      spec: {
        version: 1,
        rows: ["region"],
        columns: [],
        values: [{ field: "amount", agg: "sum" }],
      },
    });
    if (response.kind !== "result") throw new Error("expected result");
    expect(response.result.cells[0]).toBe(15);
    expect(transferables).toHaveLength(1); // zero-copy result matrix
  });

  it("returns agent-readable errors instead of throwing", () => {
    const handler = createWorkerHandler();
    const { response } = handler({
      id: 1,
      kind: "pivot",
      spec: { version: 1, rows: [], columns: [], values: [{ field: "x", agg: "sum" }] },
    });
    expect(response.kind).toBe("error");
  });
});
