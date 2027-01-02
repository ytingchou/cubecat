import { describe, expect, it } from "vitest";
import {
  ColumnarTable,
  PivotEngine,
  TableBuilder,
  pivot,
  type PivotOptions,
  type PivotResult,
  type PivotSpec,
  type ShowAs,
} from "../src/index.js";
import { serializeTable } from "../src/serialize.js";
import { createWorkerHandler } from "../src/worker.js";

/**
 * Differential testing: PivotEngine (cached/incremental path) must
 * be semantically identical to pivot() (direct path) for every
 * spec — same keys, cells, kinds, exactText. Regression suite for
 * the multi-level subtotal divergence found in external review:
 * engine previously merged only the first subtotal level.
 */

function expectSameResult(actual: PivotResult, expected: PivotResult, label = "") {
  const where = label ? ` [${label}]` : "";
  expect(actual.rowKeys, `rowKeys${where}`).toEqual(expected.rowKeys);
  expect(actual.columnKeys, `columnKeys${where}`).toEqual(expected.columnKeys);
  expect(actual.measureNames, `measureNames${where}`).toEqual(expected.measureNames);
  expect(actual.rowCount, `rowCount${where}`).toBe(expected.rowCount);
  expect(actual.columnCount, `columnCount${where}`).toBe(expected.columnCount);
  expect(actual.rowKinds, `rowKinds${where}`).toEqual(expected.rowKinds);
  expect(actual.hasRowGrandTotal, `hasRowGrandTotal${where}`).toBe(
    expected.hasRowGrandTotal,
  );
  expect(actual.hasColumnGrandTotal, `hasColumnGrandTotal${where}`).toBe(
    expected.hasColumnGrandTotal,
  );
  expect(actual.valuesPosition, `valuesPosition${where}`).toBe(expected.valuesPosition);
  expect(actual.exactText ?? null, `exactText${where}`).toEqual(
    expected.exactText ?? null,
  );
  expect(actual.cells.length, `cells.length${where}`).toBe(expected.cells.length);
  for (let i = 0; i < expected.cells.length; i++) {
    const a = actual.cells[i]!;
    const e = expected.cells[i]!;
    if (!(Object.is(a, e) || (Number.isNaN(a) && Number.isNaN(e)))) {
      throw new Error(
        `cells[${i}]${where}: engine=${a} pivot=${e} ` +
          `(row ${Math.floor(i / expected.columnCount)}, col ${i % expected.columnCount})`,
      );
    }
  }
}

// Deterministic PRNG so failures reproduce.
function mulberry32(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const rand = mulberry32(20270102);
const regions = ["North", "South", "East", "West"];
const cats = ["A", "B", "C"];
const subs = ["x", "y"];
const months = ["202501", "202502", "202503"];
const channels = ["Online", "Retail"];
const rows = Array.from({ length: 600 }, (_, i) => ({
  region: regions[Math.floor(rand() * regions.length)]!,
  cat: cats[Math.floor(rand() * cats.length)]!,
  sub: subs[Math.floor(rand() * subs.length)]!,
  month: months[Math.floor(rand() * months.length)]!,
  channel: channels[Math.floor(rand() * channels.length)]!,
  price: Math.floor(rand() * 500),
  cost: Math.floor(rand() * 300),
  qty: 1 + Math.floor(rand() * 20),
  day: `2026-0${1 + (i % 3)}-${String(1 + (i % 27)).padStart(2, "0")}`,
}));
const table = ColumnarTable.fromRows(rows);

const priceCost: PivotSpec["values"] = [
  { field: "price", agg: "sum", alias: "Price" },
  { field: "cost", agg: "sum", alias: "Cost" },
];
const base: PivotSpec = {
  version: 1,
  rows: ["region", "cat", "sub"],
  columns: ["month"],
  values: priceCost,
};

describe("differential: PivotEngine vs pivot()", () => {
  it("external-review case: 3-level rows with subtotals", () => {
    const t = ColumnarTable.fromRows([
      { a: "A", b: "x", c: "c0", v: 1 },
      { a: "A", b: "x", c: "c1", v: 2 },
      { a: "A", b: "y", c: "c2", v: 3 },
      { a: "A", b: "y", c: "c3", v: 4 },
    ]);
    const spec: PivotSpec = {
      version: 1,
      rows: ["a", "b", "c"],
      columns: [],
      values: [{ field: "v", agg: "sum" }],
      subtotals: true,
    };
    const engine = new PivotEngine(t);
    const actual = engine.pivot(spec);
    expect(actual.rowCount).toBe(8);
    expectSameResult(actual, pivot(t, spec), "review-case");
    // Second call hits cache and must still match.
    expectSameResult(engine.pivot(spec), pivot(t, spec), "review-case-cached");
  });

  it("representative spec matrix", () => {
    const engine = new PivotEngine(table);
    const showAsList: ShowAs[] = [
      "value",
      "percentOfGrandTotal",
      "percentOfRowTotal",
      "percentOfColumnTotal",
      "runningTotalDown",
      "runningTotalAcross",
      "differenceFromPreviousRow",
      "percentDifferenceFromPreviousRow",
      "rankInColumn",
      "rankInRow",
      "percentOfParentRowTotal",
      "percentOfParentColumnTotal",
      "index",
    ];
    const specs: Array<[string, PivotSpec, PivotOptions?]> = [
      ["base", base],
      ["subtotals-bottom", { ...base, subtotals: true }],
      ["subtotals-top", { ...base, subtotals: "top" }],
      ["collapsed", { ...base, collapsedGroups: ["North", "East"] }],
      ["collapsed+top", { ...base, subtotals: "top", collapsedGroups: ["South"] }],
      [
        "subtotalAgg",
        { ...base, subtotals: true, subtotalAgg: { Price: "avg", Cost: "max" } },
      ],
      ["topN", { ...base, topN: 5 }],
      ["topNOthers", { ...base, topN: 5, topNOthers: true }],
      [
        "summaryFilter",
        { ...base, summaryFilter: { measure: "Price", op: "gt", value: 4000 } },
      ],
      [
        "summaryFilter+topNOthers",
        {
          ...base,
          topN: 4,
          topNOthers: true,
          summaryFilter: { measure: "Cost", op: "gte", value: 1000 },
        },
      ],
      ["outer", { ...base, valuesPosition: "outer" }],
      ["outer+subtotals", { ...base, valuesPosition: "outer", subtotals: true }],
      ["rows-position", { ...base, valuesPosition: "rows" }],
      ["rows+subtotals", { ...base, valuesPosition: "rows", subtotals: true }],
      [
        "calc",
        {
          ...base,
          calculatedFields: [{ name: "Margin", expression: "(Price - Cost) / Price" }],
        },
      ],
      [
        "calc+outer+subtotals",
        {
          ...base,
          valuesPosition: "outer",
          subtotals: true,
          calculatedFields: [{ name: "Margin", expression: "Price - Cost" }],
        },
      ],
      [
        "filters",
        {
          ...base,
          filters: [
            { field: "channel", op: "eq", value: "Online" },
            { field: "price", op: "gte", value: 100 },
          ],
        },
      ],
      [
        "filters+subtotals",
        {
          ...base,
          subtotals: true,
          filters: [{ field: "region", op: "in", value: ["North", "West"] }],
        },
      ],
      ["rowSort-measure", { ...base, rowSort: { by: "Price", direction: "desc" } }],
      ["rowSort-key-desc", { ...base, rowSort: { by: "key", direction: "desc" } }],
      ["columnSort-desc", { ...base, columnSort: { by: "key", direction: "desc" } }],
      [
        "totals-off",
        { ...base, totals: { rowGrandTotal: false, columnGrandTotal: false } },
      ],
      ["no-columns", { ...base, columns: [], subtotals: true }],
      ["two-col-dims", { ...base, columns: ["month", "channel"], subtotals: true }],
      [
        "groups",
        {
          version: 1,
          rows: ["region", "monthOf"],
          columns: ["channel"],
          values: priceCost,
          subtotals: true,
          groups: [{ field: "day", as: "monthOf", kind: "date-month" }],
        },
      ],
      [
        "aggregators",
        {
          ...base,
          subtotals: true,
          values: [
            { field: "price", agg: "avg", alias: "AvgPrice" },
            { field: "price", agg: "median", alias: "MedPrice" },
            { field: "qty", agg: "countDistinct", alias: "QtyKinds" },
            { field: "*", agg: "count", alias: "Rows" },
            { field: "cost", agg: "stddev", alias: "CostSd" },
            { field: "cost", agg: "min", alias: "MinCost" },
            { field: "cost", agg: "first", alias: "FirstCost" },
            { field: "cost", agg: "last", alias: "LastCost" },
          ],
        },
      ],
      [
        "customAgg",
        {
          ...base,
          values: [
            { field: "price", agg: "sum", alias: "Price", customAgg: "p90" },
            { field: "cost", agg: "sum", alias: "Cost" },
          ],
        },
        {
          customAggregators: {
            p90: (values) => {
              const sorted = [...values].sort((a, b) => a - b);
              return (
                sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.9))] ??
                Number.NaN
              );
            },
          },
        },
      ],
      [
        "customAgg+subtotals+calc",
        {
          ...base,
          subtotals: true,
          values: [
            { field: "price", agg: "sum", alias: "Price", customAgg: "maxPlus" },
            { field: "cost", agg: "sum", alias: "Cost" },
          ],
          calculatedFields: [{ name: "Diff", expression: "Price - Cost" }],
        },
        {
          customAggregators: { maxPlus: (values) => Math.max(...values) + 1 },
        },
      ],
      ...showAsList.map((showAs): [string, PivotSpec] => [
        `showAs-${showAs}`,
        {
          ...base,
          subtotals: true,
          values: [
            { field: "price", agg: "sum", alias: "Price", showAs },
            { field: "cost", agg: "sum", alias: "Cost", showAs },
          ],
        },
      ]),
    ];
    for (const [label, spec, options] of specs) {
      expectSameResult(engine.pivot(spec, options), pivot(table, spec, options), label);
    }
    // One aggregation key for the whole matrix except filters /
    // aggregators / custom / groups variants; post-only changes hit.
    expect(engine.stats.cacheHits).toBeGreaterThan(20);
  });

  it("seeded random specs (120 combinations)", () => {
    const engine = new PivotEngine(table);
    const r = mulberry32(424242);
    const pick = <T>(arr: readonly T[]): T => arr[Math.floor(r() * arr.length)]!;
    const aggs = [
      "sum",
      "avg",
      "min",
      "max",
      "count",
      "median",
      "countDistinct",
    ] as const;
    const showAsList: ShowAs[] = [
      "value",
      "percentOfGrandTotal",
      "percentOfRowTotal",
      "runningTotalDown",
      "rankInColumn",
      "percentOfParentRowTotal",
      "index",
    ];
    for (let i = 0; i < 120; i++) {
      const rowDims = pick([
        ["region"],
        ["region", "cat"],
        ["region", "cat", "sub"],
        ["cat", "sub"],
        ["channel", "region"],
      ] as const);
      const colDims = pick([
        ["month"],
        ["channel"],
        [],
        ["month", "channel"],
      ] as const).filter((f) => !(rowDims as readonly string[]).includes(f));
      const spec: PivotSpec = {
        version: 1,
        rows: [...rowDims],
        columns: [...colDims],
        values: [
          { field: "price", agg: pick(aggs), alias: "Price", showAs: pick(showAsList) },
          { field: "cost", agg: pick(aggs), alias: "Cost", showAs: pick(showAsList) },
        ],
        ...(r() < 0.4 ? { subtotals: pick([true, "top", "bottom"] as const) } : {}),
        ...(r() < 0.25 ? { collapsedGroups: [pick(regions)] } : {}),
        ...(r() < 0.3 ? { topN: 1 + Math.floor(r() * 8), topNOthers: r() < 0.5 } : {}),
        ...(r() < 0.25
          ? {
              summaryFilter: {
                measure: "Price",
                op: pick(["gt", "lte"] as const),
                value: Math.floor(r() * 6000),
              },
            }
          : {}),
        ...(r() < 0.3
          ? { valuesPosition: pick(["inner", "outer", "rows"] as const) }
          : {}),
        ...(r() < 0.25
          ? { calculatedFields: [{ name: "Margin", expression: "Price - Cost" }] }
          : {}),
        ...(r() < 0.25
          ? {
              filters: [{ field: "channel", op: "eq" as const, value: pick(channels) }],
            }
          : {}),
        ...(r() < 0.2
          ? { rowSort: { by: "Price", direction: pick(["asc", "desc"] as const) } }
          : {}),
        ...(r() < 0.2
          ? { totals: { rowGrandTotal: r() < 0.5, columnGrandTotal: r() < 0.5 } }
          : {}),
        ...(r() < 0.2 ? { subtotalAgg: { Price: pick(aggs) } } : {}),
      };
      expectSameResult(engine.pivot(spec), pivot(table, spec), `random-${i}`);
    }
  });

  it("decimal exactText matches, incl. subtotals and showAs", () => {
    const builder = new TableBuilder(["region", "cat", "month", "PRICE"], {
      fieldTypes: { PRICE: { type: "decimal", precision: 20, scale: 6 } },
    });
    const r = mulberry32(7);
    for (let i = 0; i < 300; i++) {
      builder.appendRow([
        regions[Math.floor(r() * 4)]!,
        cats[Math.floor(r() * 3)]!,
        months[Math.floor(r() * 3)]!,
        `${Math.floor(r() * 100000)}.${String(Math.floor(r() * 1e6)).padStart(6, "0")}`,
      ]);
    }
    const decimalTable = builder.build();
    const engine = new PivotEngine(decimalTable);
    const specs: PivotSpec[] = [
      {
        version: 1,
        rows: ["region", "cat"],
        columns: ["month"],
        values: [{ field: "PRICE", agg: "sum", alias: "Price" }],
        subtotals: true,
      },
      {
        version: 1,
        rows: ["region", "cat"],
        columns: ["month"],
        values: [
          { field: "PRICE", agg: "sum", alias: "Price", showAs: "percentOfGrandTotal" },
        ],
        subtotals: true,
      },
      {
        version: 1,
        rows: ["region"],
        columns: ["month"],
        values: [{ field: "PRICE", agg: "sum", alias: "Price" }],
        valuesPosition: "outer",
        topN: 2,
        topNOthers: true,
      },
    ];
    for (const [i, spec] of specs.entries()) {
      expectSameResult(engine.pivot(spec), pivot(decimalTable, spec), `decimal-${i}`);
    }
  });
});

describe("PivotEngine cache bounds (byte LRU)", () => {
  const specFor = (region: string): PivotSpec => ({
    version: 1,
    rows: ["region", "cat"],
    columns: ["month"],
    values: priceCost,
    filters: [{ field: "region", op: "eq", value: region }],
  });

  it("hit refreshes recency: eviction is LRU, not FIFO", () => {
    const engine = new PivotEngine(table, { maxEntries: 2 });
    engine.pivot(specFor("North")); // cache: N
    engine.pivot(specFor("South")); // cache: N S
    engine.pivot(specFor("North")); // hit -> recency S N
    engine.pivot(specFor("East")); // evicts South (LRU), keeps North
    expect(engine.stats.fullComputes).toBe(3);
    engine.pivot(specFor("North")); // still cached
    expect(engine.stats.fullComputes).toBe(3);
    engine.pivot(specFor("South")); // was evicted -> recompute
    expect(engine.stats.fullComputes).toBe(4);
    expect(engine.stats.evictions).toBeGreaterThanOrEqual(1);
  });

  it("maxCacheBytes bounds estimated cache size", () => {
    const probe = new PivotEngine(table);
    probe.pivot(specFor("North"));
    const oneEntry = probe.cacheBytes;
    expect(oneEntry).toBeGreaterThan(0);

    const engine = new PivotEngine(table, {
      maxEntries: 100,
      maxCacheBytes: Math.floor(oneEntry * 1.5),
    });
    for (const region of regions) engine.pivot(specFor(region));
    // Only the newest entry fits under 1.5x one entry.
    expect(engine.cacheBytes).toBeLessThanOrEqual(Math.floor(oneEntry * 1.5));
    expect(engine.stats.evictions).toBe(3);
    // Results stay correct after evictions.
    expectSameResult(
      engine.pivot(specFor("North")),
      pivot(table, specFor("North")),
      "post-eviction",
    );
  });

  it("single entry larger than budget is kept (no thrash)", () => {
    const engine = new PivotEngine(table, { maxCacheBytes: 1 });
    engine.pivot(base);
    engine.pivot(base);
    expect(engine.stats.fullComputes).toBe(1);
    expect(engine.stats.cacheHits).toBe(1);
  });
});

describe("worker handler uses long-lived PivotEngine", () => {
  it("post-only changes reuse aggregation; transfer cannot detach cache", async () => {
    const handler = createWorkerHandler();
    const { data } = serializeTable(table);
    await handler({ id: 1, kind: "load", table: data });

    const first = await handler({
      id: 2,
      kind: "pivot",
      spec: { ...base, subtotals: true },
    });
    if (first.response.kind !== "result") throw new Error("expected result");
    expectSameResult(
      first.response.result,
      pivot(table, { ...base, subtotals: true }),
      "worker-1",
    );
    expect(first.transferables).toHaveLength(1);

    // Simulate the real postMessage transfer detaching the result
    // buffer in the worker; the cached aggregation must survive.
    structuredClone(first.response.result, {
      transfer: [first.response.result.cells.buffer as ArrayBuffer],
    });
    expect(first.response.result.cells.byteLength).toBe(0);

    const percentSpec: PivotSpec = {
      ...base,
      subtotals: true,
      values: [
        { field: "price", agg: "sum", alias: "Price", showAs: "percentOfGrandTotal" },
        { field: "cost", agg: "sum", alias: "Cost" },
      ],
    };
    const second = await handler({ id: 3, kind: "pivot", spec: percentSpec });
    if (second.response.kind !== "result") throw new Error("expected result");
    expectSameResult(second.response.result, pivot(table, percentSpec), "worker-2");
  });
});

/**
 * Memory-limit differential (external review round 2): under a
 * tight maxResultBytes, pivot() / PivotEngine / worker must behave
 * identically — same result, or same CC033. Regression suite for:
 * engine baseSpec stripping topN/summaryFilter and defeating the
 * sparse reduction rescue, and post-processing (subtotal merge,
 * calculated fields, transpose) bypassing the result budget.
 */
describe("differential under memory limits (pivot vs engine vs worker)", () => {
  type Outcome =
    | { ok: true; result: PivotResult }
    | { ok: false; code: string };
  const attempt = (fn: () => PivotResult): Outcome => {
    try {
      return { ok: true, result: fn() };
    } catch (error) {
      return { ok: false, code: (error as { code?: string }).code ?? "?" };
    }
  };
  const workerAttempt = async (
    t: ColumnarTable,
    spec: PivotSpec,
    budgets: { maxResultBytes: number; maxStateBytes?: number },
  ): Promise<Outcome> => {
    const handler = createWorkerHandler();
    const { data } = serializeTable(t);
    await handler({ id: 1, kind: "load", table: data, engineOptions: budgets });
    const { response } = await handler({ id: 2, kind: "pivot", spec });
    if (response.kind === "result") return { ok: true, result: response.result };
    if (response.kind === "error") {
      return { ok: false, code: response.message.includes("[CC033]") ? "CC033" : "?" };
    }
    throw new Error(`unexpected worker response ${response.kind}`);
  };
  const expectConsistent = async (
    t: ColumnarTable,
    spec: PivotSpec,
    budgets: { maxResultBytes: number; maxStateBytes?: number },
    label: string,
  ) => {
    const direct = attempt(() => pivot(t, spec, budgets));
    const engine = new PivotEngine(t, budgets);
    const viaEngine = attempt(() => engine.pivot(spec));
    // Second call exercises the cached (or repeated-fallback) path.
    const viaEngine2 = attempt(() => engine.pivot(spec));
    const viaWorker = await workerAttempt(t, spec, budgets);
    for (const [path, outcome] of [
      ["engine", viaEngine],
      ["engine-cached", viaEngine2],
      ["worker", viaWorker],
    ] as const) {
      expect(outcome.ok, `${label} ${path} ok=${outcome.ok} direct ok=${direct.ok}`).toBe(
        direct.ok,
      );
      if (direct.ok && outcome.ok) {
        expectSameResult(outcome.result, direct.result, `${label}-${path}`);
        // Final-result guarantee on every path.
        const bytes =
          outcome.result.cells.byteLength +
          (outcome.result.exactText ? outcome.result.exactText.length * 8 : 0);
        expect(bytes, `${label} ${path} final bytes`).toBeLessThanOrEqual(
          budgets.maxResultBytes,
        );
      }
      if (!direct.ok && !outcome.ok) {
        expect(outcome.code, `${label} ${path} code`).toBe(direct.code);
        expect(direct.code).toBe("CC033");
      }
    }
    return direct;
  };

  it("review case: subtotal merge cannot exceed maxResultBytes (96/112/120)", async () => {
    const t = ColumnarTable.fromRows([
      { a: "A", b: "x", c: "c0", v: 1 },
      { a: "A", b: "x", c: "c1", v: 2 },
      { a: "A", b: "y", c: "c2", v: 3 },
      { a: "A", b: "y", c: "c3", v: 4 },
    ]);
    const spec: PivotSpec = {
      version: 1,
      rows: ["a", "b", "c"],
      columns: [],
      values: [{ field: "v", agg: "sum" }],
      subtotals: true,
    };
    // Kernel result is 80 bytes; merged result is 128 bytes.
    for (const maxResultBytes of [96, 112, 120]) {
      const outcome = await expectConsistent(t, spec, { maxResultBytes }, `b${maxResultBytes}`);
      expect(outcome.ok).toBe(false);
    }
    const ok = await expectConsistent(t, spec, { maxResultBytes: 128 }, "b128");
    expect(ok.ok).toBe(true);
  });

  it("small-budget matrix: topN/summaryFilter/subtotal/collapsed/layout/calc", async () => {
    const specs: Array<[string, PivotSpec]> = [
      ["plain", base],
      ["topN", { ...base, topN: 3 }],
      ["topNOthers", { ...base, topN: 3, topNOthers: true }],
      ["summaryFilter", { ...base, summaryFilter: { measure: "Price", op: "gt", value: 4000 } }],
      ["subtotals", { ...base, subtotals: true }],
      ["subtotals-top", { ...base, subtotals: "top" }],
      ["collapsed", { ...base, collapsedGroups: regions }],
      ["collapsed+top", { ...base, subtotals: "top", collapsedGroups: regions }],
      ["topN+subtotals", { ...base, topN: 3, subtotals: true }],
      [
        "summaryFilter+subtotals",
        { ...base, subtotals: true, summaryFilter: { measure: "Price", op: "gt", value: 4000 } },
      ],
      ["values-rows", { ...base, valuesPosition: "rows" }],
      ["values-rows+subtotals", { ...base, valuesPosition: "rows", subtotals: true }],
      ["outer", { ...base, valuesPosition: "outer" }],
      [
        "calc",
        { ...base, calculatedFields: [{ name: "Margin", expression: "Price - Cost" }] },
      ],
      [
        "calc+subtotals",
        {
          ...base,
          subtotals: true,
          calculatedFields: [{ name: "Margin", expression: "Price - Cost" }],
        },
      ],
    ];
    for (const maxResultBytes of [64, 128, 256, 512, 1024, 4096, 1_000_000]) {
      for (const [label, spec] of specs) {
        await expectConsistent(table, spec, { maxResultBytes }, `${label}@${maxResultBytes}`);
      }
    }
  });

  it("high-cardinality sparse rescue works on engine and worker (topN + summaryFilter)", async () => {
    const diag = ColumnarTable.fromRows(
      Array.from({ length: 3_000 }, (_, i) => ({
        a: `A${i}`,
        b: `B${i}`,
        v: i < 10 ? 100 : 1,
      })),
    );
    const budgets = { maxResultBytes: 1024 * 1024, maxStateBytes: 1024 * 1024 };
    const topSpec: PivotSpec = {
      version: 1,
      rows: ["a"],
      columns: ["b"],
      values: [{ field: "v", agg: "sum", alias: "V" }],
      topN: 10,
    };
    const top = await expectConsistent(diag, topSpec, budgets, "diag-topN");
    expect(top.ok).toBe(true);
    const sfSpec: PivotSpec = {
      ...topSpec,
      topN: undefined,
      summaryFilter: { measure: "V", op: "gt", value: 50 },
    };
    delete sfSpec.topN;
    const sf = await expectConsistent(diag, sfSpec, budgets, "diag-summaryFilter");
    expect(sf.ok).toBe(true);
    // Without reduction every path throws CC033.
    const plain: PivotSpec = { ...topSpec };
    delete plain.topN;
    const none = await expectConsistent(diag, plain, budgets, "diag-plain");
    expect(none.ok).toBe(false);
    // Fallback is observable and uncached.
    const engine = new PivotEngine(diag, budgets);
    engine.pivot(topSpec);
    engine.pivot(topSpec);
    expect(engine.stats.fallbacks).toBe(2);
  });

  it("lazy subtotal levels: 6 dimensions, no subtotals = 1 aggregation", () => {
    const t = ColumnarTable.fromRows(
      Array.from({ length: 2_000 }, (_, i) => ({
        d1: `a${i % 3}`,
        d2: `b${i % 4}`,
        d3: `c${i % 5}`,
        d4: `d${i % 2}`,
        d5: `e${i % 3}`,
        d6: `f${i % 4}`,
        v: i % 7,
      })),
    );
    const spec: PivotSpec = {
      version: 1,
      rows: ["d1", "d2", "d3", "d4", "d5", "d6"],
      columns: [],
      values: [{ field: "v", agg: "sum" }],
    };
    const engine = new PivotEngine(t);
    expectSameResult(engine.pivot(spec), pivot(t, spec), "6dim-plain");
    expect(engine.stats.fullComputes).toBe(1);
    expect(engine.stats.levelBaseComputes).toBe(0); // was 5 eager levels
    expectSameResult(
      engine.pivot({ ...spec, subtotals: true }),
      pivot(t, { ...spec, subtotals: true }),
      "6dim-subtotals",
    );
    expect(engine.stats.levelBaseComputes).toBe(5);
    // Cached levels are reused, not recomputed.
    engine.pivot({ ...spec, subtotals: "top" });
    expect(engine.stats.levelBaseComputes).toBe(5);
    // Collapsed-everything only reads level 1.
    const collapsedOnly = new PivotEngine(t);
    const collapsedSpec = { ...spec, collapsedGroups: ["a0", "a1", "a2"] };
    expectSameResult(collapsedOnly.pivot(collapsedSpec), pivot(t, collapsedSpec), "6dim-collapsed");
    expect(collapsedOnly.stats.levelBaseComputes).toBe(1);
  });
});
