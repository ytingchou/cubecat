"use client";

/**
 * Full Chrome measurement matrix (docs/BENCHMARKS.md), driven by
 * bench-compare/chrome/run-full.mjs via query params:
 *   /chrome-full?scenario=ndjson|arrow|sparse&rows=170000
 *                &api=http://127.0.0.1:5001
 *
 * ndjson / arrow fetch the Flask BFF example (examples/flask,
 * simulated Oracle extract) directly from the browser — the real
 * bulk-extract path, no Next.js relay. The Flask shape is 102
 * columns; we project to exactly 100 (drop DIM_21/DIM_22) so the
 * shape matches the big-data / vs-aggrid Oracle shape. At 170k
 * rows the NDJSON stream is >300 MB before gzip.
 *
 * Measured per scenario: streamed bytes (post-decode for NDJSON),
 * time to first byte, parse+encode, peak heap (100 ms sampling of
 * performance.memory, precise-memory-info), retained heap after
 * forced GC, columnar bytes, pivot, Canvas scroll fps/worst
 * frame/long tasks, and (ndjson) interaction latencies:
 * header sort click, header filter apply, change-dimension
 * re-pivot — each from trigger to rendered (2 rAF).
 *
 * sparse builds the 10k x 10k high-cardinality case in-page and
 * checks TopN succeeds via sparse execution while the unreduced
 * pivot throws CC033 instead of allocating gigabytes.
 *
 * Results land on window.__benchResult; document.title becomes
 * "bench-done" / "bench-error".
 */

import { useEffect, useRef, useState } from "react";
import {
  TableBuilder,
  pivot,
  tableFromJsonStream,
  type ColumnarTable,
  type FieldTypeOption,
  type PivotResult,
  type PivotSpec,
} from "@cubecat/core";
import { fromArrowIPC } from "@cubecat/arrow";
import { CanvasPivotGrid, PivotGrid } from "@cubecat/next";
import "@cubecat/react/styles.css";

type BenchResult = Record<string, unknown>;

declare global {
  interface Window {
    __benchResult?: BenchResult;
    gc?: () => void;
  }
}

const pad = (n: number) => String(n).padStart(2, "0");
const DIMS = Array.from({ length: 24 }, (_, i) => `DIM_${pad(i)}`).filter(
  (d) => d !== "DIM_21" && d !== "DIM_22",
);
const INTS = Array.from({ length: 35 }, (_, i) => `INT_${pad(i)}`);
const DECIMALS = [
  ...Array.from({ length: 20 }, (_, i) => `PRICE_${pad(i)}`),
  ...Array.from({ length: 20 }, (_, i) => `COST_${pad(i)}`),
  "PRICE",
  "COST",
];
const COLUMNS = [...DIMS, "TXN_MONTH", ...INTS, ...DECIMALS]; // 100
const FIELD_TYPES: Record<string, FieldTypeOption> = {
  ...Object.fromEntries(
    DECIMALS.map((f) => [f, { type: "decimal", precision: 20, scale: 6 }]),
  ),
  ...Object.fromEntries(INTS.map((f) => [f, { type: "number" }])),
};

const SPEC: PivotSpec = {
  version: 1,
  rows: ["DIM_00", "DIM_23"],
  columns: ["TXN_MONTH"],
  values: [
    { field: "PRICE", agg: "sum", alias: "Price" },
    { field: "COST", agg: "sum", alias: "Cost" },
  ],
  valuesPosition: "outer",
  subtotals: true,
};

const heapMb = (): number | null => {
  const memory = (performance as { memory?: { usedJSHeapSize: number } })
    .memory;
  return memory ? memory.usedJSHeapSize / 1024 / 1024 : null;
};
const round1 = (n: number) => Math.round(n * 10) / 10;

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

/** Sample heap every 100 ms; report the peak. */
function startHeapSampler(): { stop: () => number | null; samples: () => number } {
  let peak = heapMb();
  let count = 0;
  const timer = setInterval(() => {
    count++;
    const now = heapMb();
    if (now !== null && (peak === null || now > peak)) peak = now;
  }, 100);
  return {
    stop: () => {
      clearInterval(timer);
      const now = heapMb();
      if (now !== null && (peak === null || now > peak)) peak = now;
      return peak;
    },
    samples: () => count,
  };
}

function startLongTasks(): { stop: () => BenchResult } {
  const durations: number[] = [];
  let observer: PerformanceObserver | null = null;
  try {
    observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) durations.push(entry.duration);
    });
    observer.observe({ entryTypes: ["longtask"] });
  } catch {
    observer = null;
  }
  return {
    stop: () => {
      observer?.disconnect();
      return {
        longTasks: durations.length,
        longTaskMaxMs: durations.length ? round1(Math.max(...durations)) : 0,
        longTaskTotalMs: round1(durations.reduce((a, b) => a + b, 0)),
      };
    },
  };
}

/** Programmatic scroll for ~3 s (same sweep as /vs-aggrid). */
async function scrollTest(el: HTMLElement): Promise<BenchResult> {
  const long = startLongTasks();
  const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
  const maxScrollX = Math.max(0, el.scrollWidth - el.clientWidth);
  const frames: number[] = [];
  const started = performance.now();
  let last = started;
  await new Promise<void>((resolve) => {
    const tick = (now: number) => {
      frames.push(now - last);
      last = now;
      const elapsed = now - started;
      const phase = (elapsed % 3000) / 3000;
      const frac = phase < 0.5 ? phase * 2 : 2 - phase * 2;
      el.scrollTop = frac * maxScroll;
      el.scrollLeft = frac * maxScrollX;
      if (elapsed < 3000) requestAnimationFrame(tick);
      else resolve();
    };
    requestAnimationFrame(tick);
  });
  const gaps = frames.slice(1);
  const lt = long.stop();
  return {
    scrollFrames: gaps.length,
    scrollFps: round1(gaps.length / 3),
    scrollWorstFrameMs: round1(Math.max(...gaps)),
    scrollLongTasks: lt.longTasks,
    scrollLongTaskMaxMs: lt.longTaskMaxMs,
    scrollRangePx: maxScroll,
    scrollRangeXPx: maxScrollX,
  };
}

export default function ChromeFullPage() {
  const [result, setResult] = useState<PivotResult | null>(null);
  const [status, setStatus] = useState("idle");
  const startedRef = useRef(false);
  const tableRef = useRef<ColumnarTable | null>(null);
  const lastInteractRef = useRef<Promise<number> | null>(null);

  /** Re-pivot + render; resolves with trigger-to-rendered ms. */
  const applySpec = (spec: PivotSpec): Promise<number> => {
    const table = tableRef.current;
    if (!table) return Promise.resolve(-1);
    const t0 = performance.now();
    const next = pivot(table, spec);
    setResult(next);
    const done = nextFrames(2).then(() => round1(performance.now() - t0));
    lastInteractRef.current = done;
    return done;
  };

  useEffect(() => {
    if (startedRef.current) return;
    startedRef.current = true;
    void (async () => {
      const params = new URLSearchParams(window.location.search);
      const scenario = params.get("scenario") ?? "ndjson";
      const rows = Number(params.get("rows") ?? "170000");
      const api = params.get("api") ?? "http://127.0.0.1:5001";
      const out: BenchResult = { scenario, rows, columns: COLUMNS.length };
      try {
        out.gcExposed = typeof window.gc === "function";
        await forceGc();
        out.heapBaselineMb = heapMb();

        if (scenario === "sparse") {
          setStatus("sparse");
          const sampler = startHeapSampler();
          const t0 = performance.now();
          const builder = new TableBuilder(["a", "b", "v"], {
            fieldTypes: { v: { type: "number" } },
          });
          for (let i = 0; i < 10_000; i++) builder.appendRow([`A${i}`, `B${i}`, 1]);
          const table = builder.build();
          out.buildMs = round1(performance.now() - t0);
          tableRef.current = table;

          // Unreduced: must throw CC033, not allocate ~763 MiB.
          const t1 = performance.now();
          try {
            pivot(table, {
              version: 1,
              rows: ["a"],
              columns: ["b"],
              values: [{ field: "v", agg: "sum" }],
            });
            out.unreduced = "NO-THROW (unexpected)";
          } catch (error) {
            const e = error as Error & { code?: string };
            out.unreduced = e.code ?? e.message.slice(0, 80);
          }
          out.unreducedMs = round1(performance.now() - t1);
          out.pageAliveAfterCc033 = true;

          const t2 = performance.now();
          const top = pivot(table, {
            version: 1,
            rows: ["a"],
            columns: ["b"],
            values: [{ field: "v", agg: "sum" }],
            topN: 10,
            topNOthers: true,
          });
          out.topNMs = round1(performance.now() - t2);
          out.topNExecution = top.stats.execution;
          out.topNShape = `${top.rowCount}x${top.columnCount}`;
          out.topNGrandTotal =
            top.cells[(top.rowCount - 1) * top.columnCount + (top.columnCount - 1)];
          setResult(top);
          await nextFrames(3);
          out.heapPeakMb = sampler.stop();
          await forceGc();
          out.heapRetainedMb = heapMb();
          out.domNodes = document.querySelectorAll("*").length;
        } else {
          setStatus(`${scenario} fetch`);
          const path = scenario === "arrow" ? "/api/arrow" : "/api/stream";
          const url = `${api}${path}?rows=${rows}&columns=${COLUMNS.join(",")}`;
          const sampler = startHeapSampler();
          const long = startLongTasks();
          const fetchStart = performance.now();
          const resp = await fetch(url);
          if (!resp.ok || !resp.body) throw new Error(`HTTP ${resp.status}`);
          out.firstByteMs = round1(performance.now() - fetchStart);
          out.contentEncoding = resp.headers.get("content-encoding");

          let bytes = 0;
          const body = resp.body as unknown as AsyncIterable<Uint8Array>;
          async function* counted(): AsyncGenerator<Uint8Array> {
            for await (const chunk of body) {
              bytes += chunk.byteLength;
              yield chunk;
            }
          }
          const parseStart = performance.now();
          const table =
            scenario === "arrow"
              ? await fromArrowIPC(counted())
              : await tableFromJsonStream(counted(), {
                  fields: COLUMNS,
                  fieldTypes: FIELD_TYPES,
                });
          out.parseMs = round1(performance.now() - parseStart);
          out.e2eLoadMs = round1(performance.now() - fetchStart);
          out.streamedBytes = bytes;
          out.streamedMb = round1(bytes / 1024 / 1024);
          out.tableRows = table.rowCount;
          out.tableColumns = table.fieldNames.length;
          out.columnarMb = round1(table.memoryBytes() / 1024 / 1024);
          tableRef.current = table;

          const t1 = performance.now();
          const pivotResult = pivot(table, SPEC);
          out.pivotMs = round1(performance.now() - t1);
          out.pivotExecution = pivotResult.stats.execution;
          out.resultShape = `${pivotResult.rowCount}x${pivotResult.columnCount}`;
          // Exact grand total cross-check (NDJSON vs Arrow must agree).
          const total = pivot(table, {
            version: 1,
            rows: ["DIM_00"],
            columns: [],
            values: [{ field: "PRICE", agg: "sum", alias: "Price" }],
          });
          const gtRow = total.rowKinds.indexOf("grandTotal");
          out.priceGrandTotalExact = total.exactText?.[gtRow * total.columnCount];
          setResult(pivotResult);
          await nextFrames(3);
          out.renderMs = round1(performance.now() - t1);
          out.heapPeakMb = sampler.stop();
          out.heapSamples = sampler.samples();
          Object.assign(out, long.stop());
          out.domNodes = document.querySelectorAll("*").length;

          const scroller = document.querySelector<HTMLElement>(".cc-canvas-grid");
          if (scroller) Object.assign(out, await scrollTest(scroller));

          if (scenario === "ndjson") {
            // Header sort: click the Price column header in the DOM grid.
            const priceHeader = [
              ...document.querySelectorAll<HTMLElement>(".cc-col-header"),
            ].find((el) => el.textContent?.trim() === "Price");
            if (!priceHeader) throw new Error("Price header not found");
            priceHeader.click();
            out.headerSortMs = await lastInteractRef.current;
            await applySpec(SPEC);

            // Header filter: open DIM_00 checklist, uncheck North.
            const filterBtn = document.querySelector<HTMLElement>(
              '[aria-label="Filter DIM_00"]',
            );
            if (!filterBtn) throw new Error("Filter DIM_00 button not found");
            const openStart = performance.now();
            filterBtn.click();
            await nextFrames(2);
            out.headerFilterOpenMs = round1(performance.now() - openStart);
            const northLabel = [...document.querySelectorAll("label")].find(
              (el) => el.textContent?.trim() === "North",
            );
            const northBox = northLabel?.querySelector<HTMLInputElement>(
              'input[type="checkbox"]',
            );
            if (!northBox) throw new Error("North checkbox not found");
            northBox.click();
            out.headerFilterApplyMs = await lastInteractRef.current;
            await applySpec(SPEC);

            // Drag-a-field equivalent: change row dimension.
            out.redimensionMs = await applySpec({
              ...SPEC,
              rows: ["DIM_01", "DIM_23"],
            });
            await applySpec(SPEC);
          }

          await forceGc();
          out.heapRetainedMb = heapMb();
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
      <h1>CubeCat full Chrome bench</h1>
      <p data-testid="status">{status}</p>
      {result && (
        <>
          <CanvasPivotGrid
            result={result}
            height={420}
            columnWidth={130}
            rowHeaderWidth={280}
          />
          <PivotGrid
            result={result}
            height={420}
            columnWidth={130}
            rowHeaderWidth={280}
            onSpecChange={(spec) => void applySpec(spec)}
          />
        </>
      )}
    </main>
  );
}
