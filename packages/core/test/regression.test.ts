/**
 * Regression golden tests.
 *
 * A fixed seeded dataset is run through a battery of representative
 * PivotSpecs and the full PivotResult shape (keys, kinds, cells,
 * exactText) is compared against a checked-in golden file:
 *   packages/core/test/golden/regression.json
 *
 * These tests pin *current* behaviour — including quirks — so refactors
 * of the kernel cannot silently change output. They are not a spec of
 * what the output *should* be; the unit tests cover correctness.
 *
 * Regenerating the golden file (only after reviewing why output changed):
 *
 *   UPDATE_GOLDEN=1 npx vitest run packages/core/test/regression.test.ts
 *   # or: UPDATE_GOLDEN=1 npm run test:regression
 *
 * Then inspect the diff of golden/regression.json before committing it:
 * every changed number should be explainable by the change under review.
 *
 * Float stability: cells are rounded to 12 significant digits before
 * serialization (NaN/Infinity become null, -0 becomes 0), so the golden
 * file is byte-stable across runs and platforms while still catching
 * any real numeric drift.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  TableBuilder,
  pivot,
  type ColumnarTable,
  type PivotOptions,
  type PivotResult,
  type PivotSpec,
} from "../src/index.js";

const GOLDEN_PATH = fileURLToPath(new URL("./golden/regression.json", import.meta.url));
const UPDATE = process.env.UPDATE_GOLDEN === "1";
const SEED = 0xc0ffee;
const ROW_COUNT = 240;

/** mulberry32: tiny deterministic PRNG, stable across JS engines. */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const CITIES: Record<string, string[]> = {
  North: ["Alpha", "Beta"],
  South: ["Gamma", "Delta"],
  East: ["Epsilon", "Zeta"],
  West: ["Eta", "Theta"],
};
const REGIONS = Object.keys(CITIES);
const CHANNELS = ["Online", "Retail", "Partner"];
const PRODUCTS = ["Widget", "Gadget", "Gizmo"];

/**
 * Seeded fixture: text dimensions (region/city/channel/product), a date
 * string column, numeric measures, an Oracle NUMBER(20,6) decimal column
 * fed as exact strings, and nulls in qty (~10%), PRICE (~5%) and
 * product (~4%, exercises the blank member).
 */
function buildFixture(): ColumnarTable {
  const rand = mulberry32(SEED);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(rand() * items.length)]!;
  const builder = new TableBuilder(
    ["region", "city", "channel", "product", "day", "amount", "cost", "qty", "PRICE"],
    { fieldTypes: { PRICE: { type: "decimal", precision: 20, scale: 6 } } },
  );
  for (let i = 0; i < ROW_COUNT; i++) {
    const region = pick(REGIONS);
    const city = pick(CITIES[region]!);
    const channel = pick(CHANNELS);
    const product = rand() < 0.04 ? null : pick(PRODUCTS);
    const month = 1 + Math.floor(rand() * 6);
    const day = 1 + Math.floor(rand() * 28);
    const date = `2026-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    const amount = Math.round((20 + rand() * 980) * 100) / 100;
    const cost = Math.round(amount * (0.35 + rand() * 0.45) * 100) / 100;
    const qty = rand() < 0.1 ? null : 1 + Math.floor(rand() * 9);
    const price =
      rand() < 0.05
        ? null
        : `${100000 + Math.floor(rand() * 900000)}.${String(Math.floor(rand() * 1_000_000)).padStart(6, "0")}`;
    builder.appendRow([region, city, channel, product, date, amount, cost, qty, price]);
  }
  return builder.build();
}

interface RegressionCase {
  name: string;
  spec: PivotSpec;
  options?: PivotOptions;
}

const SALES = { field: "amount", agg: "sum", alias: "Sales" } as const;

const CASES: RegressionCase[] = [
  {
    name: "basic-sum-count-avg",
    spec: {
      version: 1,
      rows: ["region"],
      columns: ["channel"],
      values: [
        { ...SALES },
        { field: "*", agg: "count", alias: "Rows" },
        { field: "amount", agg: "avg", alias: "Avg amount" },
      ],
    },
  },
  {
    name: "showas-percent-of-grand-total",
    spec: {
      version: 1,
      rows: ["region"],
      columns: ["product"],
      values: [{ ...SALES, showAs: "percentOfGrandTotal" }],
    },
  },
  {
    name: "showas-percent-of-parent-row-total",
    spec: {
      version: 1,
      rows: ["region", "city"],
      columns: [],
      values: [{ ...SALES, showAs: "percentOfParentRowTotal" }],
    },
  },
  {
    name: "showas-index",
    spec: {
      version: 1,
      rows: ["region"],
      columns: ["channel"],
      values: [{ ...SALES, showAs: "index" }],
    },
  },
  {
    name: "showas-running-total-and-rank",
    spec: {
      version: 1,
      rows: ["region"],
      columns: [],
      values: [
        { ...SALES, alias: "Running", showAs: "runningTotalDown" },
        { ...SALES, alias: "Rank", showAs: "rankInColumn" },
      ],
    },
  },
  {
    name: "subtotals-multi-level",
    spec: {
      version: 1,
      rows: ["region", "city", "channel"],
      columns: [],
      values: [{ ...SALES }, { field: "*", agg: "count", alias: "Rows" }],
      subtotals: true,
    },
  },
  {
    name: "custom-agg-host-registered",
    spec: {
      version: 1,
      rows: ["region"],
      columns: [],
      values: [
        { field: "amount", agg: "sum", alias: "Range", customAgg: "range" },
        { field: "amount", agg: "sum", alias: "Spread %", customAgg: "spreadPct" },
        { ...SALES },
      ],
    },
    options: {
      customAggregators: {
        range: (values) => Math.max(...values) - Math.min(...values),
        spreadPct: (values) => {
          const mean = values.reduce((a, b) => a + b, 0) / values.length;
          return mean === 0
            ? Number.NaN
            : (Math.max(...values) - Math.min(...values)) / mean;
        },
      },
    },
  },
  {
    name: "subtotal-agg-override",
    spec: {
      version: 1,
      rows: ["region", "city"],
      columns: [],
      values: [{ ...SALES }],
      subtotals: true,
      subtotalAgg: { Sales: "avg" },
    },
  },
  {
    name: "decimal-exact-sum",
    spec: {
      version: 1,
      rows: ["region"],
      columns: ["channel"],
      values: [{ field: "PRICE", agg: "sum", alias: "Price" }, { ...SALES }],
    },
  },
  {
    name: "values-position-outer",
    spec: {
      version: 1,
      rows: ["region"],
      columns: ["Month"],
      groups: [{ field: "day", as: "Month", kind: "date-month" }],
      values: [{ ...SALES }, { field: "cost", agg: "sum", alias: "Cost" }],
      valuesPosition: "outer",
    },
  },
  {
    name: "values-position-rows",
    spec: {
      version: 1,
      rows: ["region"],
      columns: ["channel"],
      values: [{ ...SALES }, { field: "amount", agg: "avg", alias: "Avg amount" }],
      valuesPosition: "rows",
    },
  },
  {
    name: "topn-with-others",
    spec: {
      version: 1,
      rows: ["city"],
      columns: [],
      values: [{ ...SALES }],
      rowSort: { by: "Sales", direction: "desc" },
      topN: 3,
      topNOthers: true,
    },
  },
  {
    name: "summary-filter",
    spec: {
      version: 1,
      rows: ["city"],
      columns: [],
      values: [{ ...SALES }],
      // Threshold chosen against the seeded fixture so roughly half the
      // cities survive; if the fixture changes, re-check this still
      // filters something out (the golden diff will show it).
      summaryFilter: { measure: "Sales", op: "gte", value: 16000 },
    },
  },
  {
    name: "calculated-fields",
    spec: {
      version: 1,
      rows: ["region"],
      columns: ["channel"],
      values: [{ ...SALES }, { field: "cost", agg: "sum", alias: "Cost" }],
      calculatedFields: [
        { name: "Profit", expression: "Sales - Cost" },
        { name: "Margin %", expression: "(Sales - Cost) / Sales" },
      ],
    },
  },
  {
    name: "collapsed-groups",
    spec: {
      version: 1,
      rows: ["region", "city"],
      columns: [],
      values: [{ ...SALES }],
      collapsedGroups: ["North", "East"],
    },
  },
  {
    name: "filters",
    spec: {
      version: 1,
      rows: ["region"],
      columns: ["product"],
      values: [{ ...SALES }, { field: "qty", agg: "sum", alias: "Qty" }],
      filters: [
        { field: "channel", op: "in", value: ["Online", "Retail"] },
        { field: "amount", op: "gte", value: 100 },
        { field: "qty", op: "isNotNull" },
      ],
    },
  },
  {
    name: "grouping-date-month",
    spec: {
      version: 1,
      rows: ["Month"],
      columns: ["channel"],
      groups: [{ field: "day", as: "Month", kind: "date-month" }],
      values: [{ ...SALES }],
    },
  },
  {
    name: "grouping-number-bin",
    spec: {
      version: 1,
      rows: ["AmountBand"],
      columns: [],
      groups: [{ field: "amount", as: "AmountBand", kind: "number-bin", binSize: 250 }],
      values: [{ field: "*", agg: "count", alias: "Rows" }, { ...SALES }],
    },
  },
  {
    name: "measure-sort",
    spec: {
      version: 1,
      rows: ["city"],
      columns: ["channel"],
      values: [{ ...SALES }],
      rowSort: { by: "Sales", direction: "asc" },
      columnSort: { by: "Sales", direction: "desc" },
    },
  },
  {
    name: "totals-disabled",
    spec: {
      version: 1,
      rows: ["region"],
      columns: ["channel"],
      values: [{ ...SALES }],
      totals: { rowGrandTotal: false, columnGrandTotal: false },
    },
  },
];

/** Round to 12 significant digits; NaN/Infinity -> null; -0 -> 0. */
function stableNumber(value: number): number | null {
  if (!Number.isFinite(value)) return null;
  const rounded = Number(value.toPrecision(12));
  return rounded === 0 ? 0 : rounded;
}

function serialize(result: PivotResult): Record<string, unknown> {
  return {
    rowKeys: result.rowKeys,
    columnKeys: result.columnKeys,
    measureNames: result.measureNames,
    rowKinds: result.rowKinds,
    rowCount: result.rowCount,
    columnCount: result.columnCount,
    hasRowGrandTotal: result.hasRowGrandTotal,
    hasColumnGrandTotal: result.hasColumnGrandTotal,
    valuesPosition: result.valuesPosition,
    cells: Array.from(result.cells, stableNumber),
    exactText: result.exactText ?? null,
    inputRows: result.stats.inputRows,
    filteredRows: result.stats.filteredRows,
  };
}

interface GoldenFile {
  seed: number;
  rowCount: number;
  cases: Record<string, Record<string, unknown>>;
}

const table = buildFixture();
const actual: GoldenFile = { seed: SEED, rowCount: ROW_COUNT, cases: {} };
for (const regressionCase of CASES) {
  actual.cases[regressionCase.name] = serialize(
    pivot(table, regressionCase.spec, regressionCase.options),
  );
}

if (UPDATE) {
  mkdirSync(dirname(GOLDEN_PATH), { recursive: true });
  writeFileSync(GOLDEN_PATH, `${JSON.stringify(actual, null, 2)}\n`);
}

describe("regression golden", () => {
  it("golden file exists (regenerate with UPDATE_GOLDEN=1)", () => {
    expect(
      existsSync(GOLDEN_PATH),
      "missing golden/regression.json — run UPDATE_GOLDEN=1 npm run test:regression",
    ).toBe(true);
  });

  const golden: GoldenFile | null = existsSync(GOLDEN_PATH)
    ? (JSON.parse(readFileSync(GOLDEN_PATH, "utf8")) as GoldenFile)
    : null;

  it("fixture identity matches the golden file", () => {
    expect(golden?.seed).toBe(SEED);
    expect(golden?.rowCount).toBe(ROW_COUNT);
    expect(Object.keys(golden?.cases ?? {}).sort()).toEqual(
      CASES.map((c) => c.name).sort(),
    );
  });

  it.each(CASES.map((c) => c.name))("case: %s", (name) => {
    const serialized = actual.cases[name]!;
    // Shape sanity independent of the golden file, so UPDATE_GOLDEN=1
    // cannot silently bake in an empty/broken result.
    expect(serialized.rowCount as number).toBeGreaterThan(0);
    expect(serialized.columnCount as number).toBeGreaterThan(0);
    expect((serialized.cells as unknown[]).length).toBe(
      (serialized.rowCount as number) * (serialized.columnCount as number),
    );
    expect(serialized).toEqual(golden?.cases[name]);
  });
});
