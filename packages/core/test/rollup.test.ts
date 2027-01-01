import { describe, expect, it } from "vitest";
import {
  ColumnarTable,
  RollupCache,
  canonicalSpecJson,
  cellAt,
  pivot,
  type PivotSpec,
  type RollupStorage,
} from "../src/index.js";

const table = ColumnarTable.fromRows([
  { region: "N", month: "202501", price: 10 },
  { region: "N", month: "202502", price: 20 },
  { region: "S", month: "202501", price: 7 },
]);
const spec: PivotSpec = {
  version: 1,
  rows: ["region"],
  columns: ["month"],
  values: [{ field: "price", agg: "sum" }],
};

class FakeStorage implements RollupStorage {
  readonly map = new Map<string, Uint8Array>();
  async get(key: string) { return this.map.get(key) ?? null; }
  async set(key: string, value: Uint8Array) { this.map.set(key, value); }
  async delete(key: string) { this.map.delete(key); }
  async list(prefix: string) {
    return [...this.map.keys()].filter((k) => k.startsWith(prefix));
  }
}

describe("rollup cache", () => {
  it("round-trips a result through storage and hits on second read", async () => {
    const storage = new FakeStorage();
    const cache = new RollupCache({ dataVersion: "extract-1", storage });
    const first = await cache.getOrCompute(spec, () => pivot(table, spec));
    expect(first.cached).toBe(false);
    // Fresh cache instance over the same storage: persistent hit.
    const reopened = new RollupCache({ dataVersion: "extract-1", storage });
    const second = await reopened.getOrCompute(spec, () => {
      throw new Error("must not compute on hit");
    });
    expect(second.cached).toBe(true);
    expect(second.result.rowKeys).toEqual(first.result.rowKeys);
    expect(cellAt(second.result, 0, 0)).toBe(cellAt(first.result, 0, 0));
    expect([...second.result.cells]).toEqual([...first.result.cells]);
    expect(reopened.stats).toMatchObject({ hits: 1, misses: 0 });
  });

  it("misses when the data version changes (invalidation)", async () => {
    const storage = new FakeStorage();
    await new RollupCache({ dataVersion: "v1", storage }).set(spec, pivot(table, spec));
    const next = new RollupCache({ dataVersion: "v2", storage });
    expect(await next.get(spec)).toBeNull();
    expect(next.stats.misses).toBe(1);
  });

  it("treats key order in the spec as the same rollup", async () => {
    const storage = new FakeStorage();
    const cache = new RollupCache({ dataVersion: "v1", storage });
    await cache.set(spec, pivot(table, spec));
    const reordered = JSON.parse(
      '{"values":[{"agg":"sum","field":"price"}],"columns":["month"],"rows":["region"],"version":1}',
    ) as PivotSpec;
    expect(canonicalSpecJson(reordered)).toBe(canonicalSpecJson(spec));
    expect(await cache.get(reordered)).not.toBeNull();
  });

  it("expires by TTL and evicts corrupt entries", async () => {
    const storage = new FakeStorage();
    let now = 1_000;
    const cache = new RollupCache({
      dataVersion: "v1",
      storage,
      ttlMs: 500,
      now: () => now,
    });
    await cache.set(spec, pivot(table, spec));
    now = 1_400;
    expect(await cache.get(spec)).not.toBeNull();
    now = 1_600;
    expect(await cache.get(spec)).toBeNull();
    // Corrupt payload: miss + evict, never throw.
    await cache.set(spec, pivot(table, spec));
    const [key] = [...storage.map.keys()];
    storage.map.set(key!, new Uint8Array([1, 2, 3]));
    const fresh = new RollupCache({ dataVersion: "v1", storage, now: () => now });
    expect(await fresh.get(spec)).toBeNull();
    expect(storage.map.has(key!)).toBe(false);
  });

  it("falls back to memory without OPFS and clears by namespace", async () => {
    const cache = new RollupCache({ dataVersion: "v1", namespace: "report-a" });
    expect(cache.stats.persistent).toBe(false); // Node has no OPFS
    await cache.set(spec, pivot(table, spec));
    expect(await cache.get(spec)).not.toBeNull();
    await cache.clear();
    expect(await cache.get(spec)).toBeNull();
  });

  it("requires a data version", () => {
    expect(() => new RollupCache({ dataVersion: "" })).toThrow(/dataVersion/);
  });
});
