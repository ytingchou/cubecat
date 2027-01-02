"use client";

/**
 * Head-to-head bench page: CubeCat vs AG Grid Community in a real
 * browser. Driven by bench-compare/chrome/run.mjs via query params:
 *   /vs-aggrid?engine=cubecat|aggrid&rows=50000|170000
 * Results land on window.__benchResult; document.title becomes
 * "bench-done" (or "bench-error") when finished.
 *
 * Both engines receive the identical deterministic dataset (100
 * Oracle-shaped columns: 24 text dimensions + TXN_MONTH + 35 ints +
 * 40 NUMBER(20,6) decimal-text measures). Generation is untimed and
 * reported separately; each engine's ingest starts from the same
 * row arrays. AG Grid Community has no pivot/row-grouping modules
 * (Enterprise), so its side measures load + render + sort + scroll
 * of the raw rows — see docs/BENCHMARKS.md for the caveats.
 */

import { useEffect, useRef, useState } from "react";
import {
  TableBuilder,
  pivot,
  type ColumnarTable,
  type PivotResult,
  type PivotSpec,
} from "@cubecat/core";
import { CanvasPivotGrid } from "@cubecat/next";
import "@cubecat/react/styles.css";
import {
  FLOAT_FIELDS,
  INT_FIELDS,
  MONTHS,
  ORACLE_FIELDS,
  ORACLE_FIELD_TYPES,
  TEXT_FIELDS,
} from "../big-data/oracleData";

type BenchResult = Record<string, unknown>;

declare global {
  interface Window {
    __benchResult?: BenchResult;
    gc?: () => void;
  }
}

function mulberry32(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Cardinality per text field, mirroring the big-data demo pools. */
const CARDINALITY: Record<string, number> = {
  REGION: 8, COUNTRY: 12, CITY: 12, CHANNEL: 6, PRODUCT_LINE: 10,
  PRODUCT_FAMILY: 8, SKU: 2000, BRAND: 6, CUSTOMER_SEGMENT: 5,
  CUSTOMER_NAME: 500, SALES_REP: 200, WAREHOUSE: 8, SUPPLIER: 60,
  CURRENCY: 6, STATUS: 6, ORDER_TYPE: 5, PAYMENT_TERM: 5,
  INCOTERM: 5, TAX_CODE: 5, PROMOTION: 6, SEASON: 4,
  STORE_FORMAT: 5, DEVICE: 5, SOURCE_SYSTEM: 5,
};

function generateRowArrays(rows: number): unknown[][] {
  const rand = mulberry32(20270101);
  const pools = new Map<string, string[]>();
  for (const field of TEXT_FIELDS) {
    const card = CARDINALITY[field] ?? 8;
    pools.set(
      field,
      Array.from({ length: card }, (_, i) => `${field}-${i}`),
    );
  }
  const pick = (pool: string[]) => pool[Math.floor(rand() * pool.length)]!;
  const out: unknown[][] = new Array(rows);
  for (let i = 0; i < rows; i++) {
    const row: unknown[] = new Array(ORACLE_FIELDS.length);
    let c = 0;
    for (const field of TEXT_FIELDS) row[c++] = pick(pools.get(field)!);
    row[c++] = MONTHS[Math.floor(rand() * 24)];
    for (const field of INT_FIELDS) {
      row[c++] =
        field === "ORDER_ID"
          ? (9007199254740993n + BigInt(i)).toString()
          : field === "CUSTOMER_ID"
            ? (8000000000000000000n + BigInt(Math.floor(rand() * 100000))).toString()
            : Math.floor(rand() * 1000);
    }
    const price = 100 + rand() * 1000;
    for (const field of FLOAT_FIELDS) {
      const value =
        field === "PRICE" ? price : field === "COST" ? price * 0.7 : price * 0.1 * rand();
      row[c++] = value.toFixed(6);
    }
    out[i] = row;
  }
  return out;
}

const heapMb = (): number | null => {
  const memory = (performance as { memory?: { usedJSHeapSize: number } }).memory;
  return memory ? memory.usedJSHeapSize / 1024 / 1024 : null;
};

const nextFrames = (n = 2): Promise<void> =>
  new Promise((resolve) => {
    const step = (left: number) =>
      left <= 0 ? resolve() : requestAnimationFrame(() => step(left - 1));
    step(n);
  });

async function forceGc(): Promise<void> {
  window.gc?.();
  await nextFrames(2);
  window.gc?.();
  await new Promise((r) => setTimeout(r, 50));
}

/** Programmatic scroll for ~3s; report rAF frames and worst frame gap. */
async function scrollTest(el: HTMLElement): Promise<BenchResult> {
  const longTasks: number[] = [];
  let observer: PerformanceObserver | null = null;
  try {
    observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) longTasks.push(entry.duration);
    });
    observer.observe({ entryTypes: ["longtask"] });
  } catch {
    observer = null;
  }
  const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
  const frames: number[] = [];
  const started = performance.now();
  let last = started;
  await new Promise<void>((resolve) => {
    const tick = (now: number) => {
      frames.push(now - last);
      last = now;
      const elapsed = now - started;
      // Sweep down then up so virtualization keeps recycling rows.
      const phase = (elapsed % 3000) / 3000;
      const frac = phase < 0.5 ? phase * 2 : 2 - phase * 2;
      el.scrollTop = frac * maxScroll;
      el.scrollLeft = frac * Math.max(0, el.scrollWidth - el.clientWidth);
      if (elapsed < 3000) requestAnimationFrame(tick);
      else resolve();
    };
    requestAnimationFrame(tick);
  });
  observer?.disconnect();
  const gaps = frames.slice(1);
  return {
    scrollFrames: gaps.length,
    scrollFps: Math.round((gaps.length / 3) * 10) / 10,
    scrollWorstFrameMs: Math.round(Math.max(...gaps) * 10) / 10,
    scrollLongTasks: longTasks.length,
    scrollLongTaskMaxMs: longTasks.length
      ? Math.round(Math.max(...longTasks) * 10) / 10
      : 0,
    scrollRangePx: maxScroll,
  };
}

/**
 * Ingest in its own scope so the builder (growable buffers +
 * dictionaries) is unreachable once the table exists — otherwise
 * the heap reading would charge CubeCat for ingest scratch space
 * a real app would also have dropped.
 */
function ingestCubeCat(arrays: unknown[][]): { table: ColumnarTable; ingestMs: number } {
  const t0 = performance.now();
  const builder = new TableBuilder(ORACLE_FIELDS, {
    fieldTypes: ORACLE_FIELD_TYPES,
  });
  for (const row of arrays) builder.appendRow(row);
  const table = builder.build();
  return { table, ingestMs: Math.round(performance.now() - t0) };
}

const SPEC: PivotSpec = {
  version: 1,
  rows: ["REGION", "PRODUCT_LINE"],
  columns: ["TXN_MONTH"],
  values: [
    { field: "PRICE", agg: "sum", alias: "Price" },
    { field: "COST", agg: "sum", alias: "Cost" },
  ],
  valuesPosition: "outer",
};

export default function VsAgGridPage() {
  const [result, setResult] = useState<PivotResult | null>(null);
  const [status, setStatus] = useState("idle");
  const agRef = useRef<HTMLDivElement>(null);
  const startedRef = useRef(false);

  useEffect(() => {
    if (startedRef.current) return;
    startedRef.current = true;
    void (async () => {
      const params = new URLSearchParams(window.location.search);
      const engine = params.get("engine") ?? "cubecat";
      const rows = Number(params.get("rows") ?? "50000");
      const out: BenchResult = { engine, rows, columns: ORACLE_FIELDS.length };
      try {
        out.gcExposed = typeof window.gc === "function";
        await forceGc();
        out.heapBaselineMb = heapMb();
        const genStart = performance.now();
        let arrays: unknown[][] | null = generateRowArrays(rows);
        out.generateMs = Math.round(performance.now() - genStart);

        if (engine === "cubecat") {
          setStatus("cubecat ingest");
          const { table, ingestMs } = ingestCubeCat(arrays);
          out.ingestMs = ingestMs;
          out.columnarMb = Math.round((table.memoryBytes() / 1024 / 1024) * 10) / 10;

          const t1 = performance.now();
          const pivotResult = pivot(table, SPEC);
          out.pivotMs = Math.round((performance.now() - t1) * 10) / 10;
          out.resultShape = `${pivotResult.rowCount}x${pivotResult.columnCount}`;
          setResult(pivotResult);
          await nextFrames(3);
          out.renderMs = Math.round(performance.now() - t1);

          arrays = null;
          await forceGc();
          out.heapAfterMb = heapMb();
          out.domNodes = document.querySelectorAll("*").length;

          const scroller = document.querySelector<HTMLElement>(".cc-canvas-grid");
          if (scroller) Object.assign(out, await scrollTest(scroller));

          // Change-dimension re-pivot (the drag-a-field operation).
          const t2 = performance.now();
          const repivot = pivot(table, { ...SPEC, rows: ["CHANNEL", "PRODUCT_LINE"] });
          setResult(repivot);
          await nextFrames(3);
          out.redimensionMs = Math.round(performance.now() - t2);
          await forceGc();
          out.heapFinalMb = heapMb();
        } else {
          setStatus("aggrid load");
          const { createGrid, ModuleRegistry, ClientSideRowModelModule } =
            await import("ag-grid-community");
          ModuleRegistry.registerModules([ClientSideRowModelModule]);
          const t0 = performance.now();
          const rowData = arrays.map((row) => {
            const obj: Record<string, unknown> = {};
            ORACLE_FIELDS.forEach((f, i) => (obj[f] = row[i]));
            return obj;
          });
          out.objectifyMs = Math.round(performance.now() - t0);
          arrays = null;

          const t1 = performance.now();
          const api = createGrid(agRef.current!, {
            columnDefs: ORACLE_FIELDS.map((f) => ({ field: f, width: 130 })),
            rowData,
            rowBuffer: 10,
          });
          await nextFrames(3);
          out.loadRenderMs = Math.round(performance.now() - t1);
          out.ingestMs = (out.objectifyMs as number) + (out.loadRenderMs as number);

          await forceGc();
          out.heapAfterMb = heapMb();
          out.domNodes = document.querySelectorAll("*").length;

          const viewport = document.querySelector<HTMLElement>(".ag-body-viewport");
          if (viewport) Object.assign(out, await scrollTest(viewport));

          // Community's heaviest common operation: full-column sort.
          const t2 = performance.now();
          api.applyColumnState({
            state: [{ colId: "PRICE", sort: "desc" }],
            defaultState: { sort: null },
          });
          await nextFrames(3);
          out.sortMs = Math.round(performance.now() - t2);
          await forceGc();
          out.heapFinalMb = heapMb();
          out.displayedRows = api.getDisplayedRowCount();
        }
        out.status = "done";
        setStatus("done");
      } catch (error) {
        out.status = "error";
        out.error = error instanceof Error ? error.message : String(error);
        setStatus("error");
      }
      window.__benchResult = out;
      document.title = out.status === "done" ? "bench-done" : "bench-error";
    })();
  }, []);

  return (
    <main style={{ padding: 16, fontFamily: "system-ui" }}>
      <h1>CubeCat vs AG Grid bench</h1>
      <p data-testid="status">{status}</p>
      {result && (
        <CanvasPivotGrid result={result} height={600} columnWidth={130} rowHeaderWidth={280} />
      )}
      <div ref={agRef} style={{ height: 600, width: "100%" }} />
    </main>
  );
}
