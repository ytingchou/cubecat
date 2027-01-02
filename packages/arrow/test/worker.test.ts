import { describe, expect, it, vi } from "vitest";
import { cellAt, pivot, type PivotSpec } from "@cubecat/core";
import type { WorkerResponse } from "@cubecat/core/worker";
import { fromArrowIPC } from "../src/index.js";
import { createArrowWorkerHandler } from "../src/worker.js";

// Arrow IPC stream fixture generated with pyarrow 27 (the BFF-side
// encoder): dictionary-encoded `region` [N, N, S] + decimal128(20,6)
// `price` [1.500000, 2.250000, 12345678901234.000001], LZ4_FRAME
// buffer compression. Embedded because apache-arrow JS has no LZ4
// encoder; regenerate with pyarrow ipc.new_stream(compression="lz4").
const FIXTURE_B64 =
  "/////+AAAAAQAAAAAAAKAAwABgAFAAgACgAAAAABBAAEAAAAbP///wQAAAACAAAAYAAAABQAAAAQABQACAAGAAcADAAAABAAEAAAAAAAAQcQAAAAIAAAAAQAAAAAAAAABQAAAHByaWNlAAAACAAMAAQACAAIAAAAFAAAAAYAAAAQABgACAAGAAcADAAQABQAEAAAAAAAAQUUAAAARAAAACAAAAAEAAAAAAAAAAYAAAByZWdpb24AAAgACAAAAAQACAAAAAwAAAAIAAwACAAHAAgAAAAAAAABIAAAAAQABAAEAAAAAAAAAP////+4AAAAFAAAAAAAAAAMABgABgAFAAgADAAMAAAAAAIEABgAAABIAAAAAAAAAAAAAAAIAAgAAAAEAAgAAAAQAAAADAAcABAABAAIAAwADAAAAFgAAAAcAAAAFAAAAAIAAAAAAAAAAAAAAAQABAAEAAAAAwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACMAAAAAAAAAKAAAAAAAAAAZAAAAAAAAAAAAAAABAAAAAgAAAAAAAAAAAAAAAAAAAAwAAAAAAAAABCJNGGBAggwAAIAAAAAAAQAAAAIAAAAAAAAAAAAAAAACAAAAAAAAAAQiTRhgQIICAACATlMAAAAAAAAAAAAAAP/////IAAAAFAAAAAAAAAAMABgABgAFAAgADAAMAAAAAAMEABwAAABgAAAAAAAAAAAAAAAMABwAEAAEAAgADAAMAAAAaAAAABwAAAAUAAAAAwAAAAAAAAAAAAAABAAEAAQAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAIwAAAAAAAAAoAAAAAAAAAAAAAAAAAAAAKAAAAAAAAAA3AAAAAAAAAAAAAAACAAAAAwAAAAAAAAAAAAAAAAAAAAMAAAAAAAAAAAAAAAAAAAAMAAAAAAAAAAQiTRhgQIIMAACAAAAAAAAAAAABAAAAAAAAAAAAAAAAMAAAAAAAAAAEIk0YYECCIAAAAEhg4xYAAQA4EFUiDwDwAgCBYBbrjKlUqwAAAAAAAAAAAAAAAAD/////AAAAAA==";

const fixtureBytes = (): Uint8Array =>
  Uint8Array.from(atob(FIXTURE_B64), (c) => c.charCodeAt(0));

const SPEC: PivotSpec = {
  version: 1,
  rows: ["region"],
  columns: [],
  values: [{ field: "price", agg: "sum" }],
};

describe("arrow worker handler", () => {
  it("loadArrow decodes dictionary+decimal128+LZ4 and pivots exactly", async () => {
    const progress: WorkerResponse[] = [];
    const handler = createArrowWorkerHandler((r) => progress.push(r));
    const bytes = fixtureBytes();
    const loaded = await handler({
      id: 1,
      kind: "loadArrow",
      buffer: bytes.buffer as ArrayBuffer,
    });
    expect(loaded.response).toMatchObject({ kind: "loaded", rowCount: 3 });
    expect(progress.length).toBeGreaterThan(0);
    expect(progress.at(-1)).toMatchObject({ kind: "progress", rows: 3 });

    const { response, transferables } = await handler({
      id: 2,
      kind: "pivot",
      spec: SPEC,
    });
    if (response.kind !== "result") throw new Error("expected result");
    expect(transferables).toHaveLength(1);
    const byRegion = new Map(
      response.result.rowKeys.map((k, i) => [k[0], cellAt(response.result, i, 0)]),
    );
    expect(byRegion.get("N")).toBe(3.75);
    // exactText keeps the NUMBER(20,6) value Float64 cannot.
    const sRow = response.result.rowKeys.findIndex((k) => k[0] === "S");
    expect(response.result.exactText?.[sRow * response.result.columnCount]).toBe(
      "12,345,678,901,234.000001",
    );

    // Differential: worker path == direct fromArrowIPC + pivot().
    const direct = pivot(
      await fromArrowIPC(
        (async function* () {
          yield fixtureBytes();
        })(),
      ),
      SPEC,
    );
    expect(response.result.rowKeys).toEqual(direct.rowKeys);
    expect([...response.result.cells]).toEqual([...direct.cells]);
    expect(response.result.exactText).toEqual(direct.exactText);
  });

  it("loadArrowUrl fetches and decodes inside the handler", async () => {
    const fetchStub = vi.fn(async () => new Response(fixtureBytes()));
    vi.stubGlobal("fetch", fetchStub);
    try {
      const handler = createArrowWorkerHandler();
      const loaded = await handler({
        id: 1,
        kind: "loadArrowUrl",
        url: "http://bff/api/arrow",
        headers: { authorization: "Bearer test" },
      });
      expect(loaded.response).toMatchObject({ kind: "loaded", rowCount: 3 });
      expect(fetchStub).toHaveBeenCalledWith("http://bff/api/arrow", {
        headers: { authorization: "Bearer test" },
      });
      const { response } = await handler({ id: 2, kind: "pivot", spec: SPEC });
      if (response.kind !== "result") throw new Error("expected result");
      expect(cellAt(response.result, 0, 0)).toBe(3.75);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
