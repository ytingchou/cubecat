/**
 * Shared deterministic dataset for all contenders.
 * 1,000,000 sales rows: 4 dimensions + 3 measures.
 * Generation time is never counted in any measurement.
 */
export const ROW_COUNT = 1_000_000;

function mulberry32(seed) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const REGIONS = [
  "North", "South", "East", "West",
  "Central", "Northeast", "Northwest", "Southeast",
];
const CATEGORIES = [
  "Laptops", "Phones", "Tablets", "Monitors", "Keyboards",
  "Mice", "Headsets", "Printers", "Storage", "Networking",
];
const CHANNELS = ["Online", "Retail", "Partner", "Direct"];
const QUARTERS = ["2026-Q1", "2026-Q2", "2026-Q3", "2026-Q4"];

export function generateRows(n = ROW_COUNT) {
  const rand = mulberry32(42);
  const rows = new Array(n);
  for (let i = 0; i < n; i++) {
    const sales = Math.round(rand() * 10_000 * 100) / 100;
    rows[i] = {
      region: REGIONS[(rand() * REGIONS.length) | 0],
      category: CATEGORIES[(rand() * CATEGORIES.length) | 0],
      channel: CHANNELS[(rand() * CHANNELS.length) | 0],
      quarter: QUARTERS[(rand() * QUARTERS.length) | 0],
      sales,
      profit: Math.round(sales * (rand() * 0.5 - 0.1) * 100) / 100,
      units: 1 + ((rand() * 50) | 0),
    };
  }
  return rows;
}

/** The pivot every contender must produce (where it can). */
export const PIVOT = {
  rows: ["region", "category"],
  columns: ["quarter"],
  values: ["sales", "profit"], // sum of each
};

/** Retained bytes = JS heap + typed-array backing stores, after forced GC. */
export function retainedBytes() {
  globalThis.gc?.();
  globalThis.gc?.();
  const m = process.memoryUsage();
  return m.heapUsed + m.arrayBuffers;
}

export function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

export function emit(result) {
  console.log(JSON.stringify(result));
}
