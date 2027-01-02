"use client";

/**
 * Worker-path Chrome measurement (docs/BENCHMARKS.md), driven by
 * bench-compare/chrome/run-worker.mjs:
 *   /chrome-worker?rows=170000&api=http://127.0.0.1:5002
 *
 * Same shape/pivot as /chrome-full (Flask simulated Oracle extract
 * projected to 100 cols, 170k rows, >300 MB pre-gzip NDJSON) but
 * fetch+parse+pivot run in the @cubecat/core/worker Web Worker:
 * loadUrl streams NDJSON inside the worker (progress events to the
 * main thread), pivots go through the worker's long-lived
 * PivotEngine, result matrices transfer back zero-copy.
 *
 * ?format=arrow runs the same shape through the
 * @cubecat/arrow/worker entry (loadArrowUrl, Arrow IPC+LZ4
 * decoded inside the worker); default format=ndjson uses
 * @cubecat/core/worker loadUrl.
 *
 * Main-thread heap/long tasks are what performance.memory and
 * PerformanceObserver see here; the worker's own heap is not
 * observable from the page (no cross-origin isolation, so no
 * measureUserAgentSpecificMemory) — see BENCHMARKS limitations.
 */

import { useEffect, useRef, useState } from "react";
import type { FieldTypeOption, PivotResult, PivotSpec } from "@cubecat/core";
import {
  createPivotWorkerClient,
  type PivotWorkerClient,
} from "@cubecat/core/worker";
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
  const stopped = long.stop();
  return {
    scrollFrames: gaps.length,
    scrollFps: round1(gaps.length / 3),
    scrollWorstFrameMs: round1(Math.max(...gaps)),
    scrollLongTasks: stopped.longTasks,
    scrollLongTaskMaxMs: stopped.longTaskMaxMs,
  };
}

export default function ChromeWorkerPage() {
  const [result, setResult] = useState<PivotResult | null>(null);
  const [status, setStatus] = useState("idle");
  const startedRef = useRef(false);
  const clientRef = useRef<PivotWorkerClient | null>(null);
  const lastInteractRef = useRef<Promise<number> | null>(null);

  /** Worker pivot + render; resolves trigger-to-rendered ms. */
  const applySpec = (spec: PivotSpec): Promise<number> => {
    const client = clientRef.current;
    if (!client) return Promise.resolve(-1);
    const t0 = performance.now();
    const done = (async () => {
      const next = await client.pivot(spec);
      setResult(next);
      await nextFrames(2);
      return round1(performance.now() - t0);
    })();
    lastInteractRef.current = done;
    return done;
  };

  useEffect(() => {
    if (startedRef.current) return;
    startedRef.current = true;
    void (async () => {
      const params = new URLSearchParams(window.location.search);
      const rows = Number(params.get("rows") ?? "170000");
      const api = params.get("api") ?? "http://127.0.0.1:5002";
      const format = params.get("format") ?? "ndjson";
      const out: BenchResult = {
        scenario: `worker-${format}`,
        rows,
        columns: COLUMNS.length,
        workerArrowSupported: true,
      };
      try {
        out.gcExposed = typeof window.gc === "function";
        await forceGc();
        out.heapBaselineMb = heapMb();

        const worker =
          format === "arrow"
            ? new Worker(new URL("@cubecat/arrow/worker", import.meta.url), {
                type: "module",
              })
            : new Worker(new URL("@cubecat/core/worker", import.meta.url), {
                type: "module",
              });
        const client = createPivotWorkerClient(worker);
        clientRef.current = client;

        setStatus(`worker load ${format}`);
        const url =
          `${api}${format === "arrow" ? "/api/arrow" : "/api/stream"}` +
          `?rows=${rows}&columns=${COLUMNS.join(",")}`;
        const sampler = startHeapSampler();
        const long = startLongTasks();
        const progressAt: number[] = [];
        let lastProgress = { rows: 0, bytes: 0 };
        const loadStart = performance.now();
        const onProgress = (p: { rows: number; bytes: number }) => {
          progressAt.push(performance.now());
          lastProgress = p;
        };
        const rowCount =
          format === "arrow"
            ? await client.loadArrowUrl(url, { onProgress })
            : await client.loadUrl(url, { fieldTypes: FIELD_TYPES, onProgress });
        out.loadWallMs = round1(performance.now() - loadStart);
        out.tableRows = rowCount;
        out.progressEvents = progressAt.length;
        if (progressAt.length > 1) {
          const gaps = progressAt
            .slice(1)
            .map((t, i) => t - progressAt[i]!)
            .sort((a, b) => a - b);
          out.progressGapMedianMs = round1(gaps[Math.floor(gaps.length / 2)]!);
          out.progressGapMaxMs = round1(gaps[gaps.length - 1]!);
          out.progressFirstMs = round1(progressAt[0]! - loadStart);
        }
        out.streamedBytes = lastProgress.bytes;
        out.streamedMb = round1(lastProgress.bytes / 1024 / 1024);
        out.heapPeakMb = sampler.stop();
        out.heapSamples = sampler.samples();
        Object.assign(out, long.stop());

        // First pivot (cold engine aggregation) + render.
        const t1 = performance.now();
        const pivotResult = await client.pivot(SPEC);
        out.pivotRoundtripMs = round1(performance.now() - t1);
        out.pivotExecution = pivotResult.stats.execution;
        out.resultShape = `${pivotResult.rowCount}x${pivotResult.columnCount}`;
        setResult(pivotResult);
        await nextFrames(3);
        out.pivotRenderMs = round1(performance.now() - t1);
        out.domNodes = document.querySelectorAll("*").length;

        // Engine-cache paths: same spec again, show-as change,
        // sort change — aggregation should be reused.
        const timed = async (spec: PivotSpec): Promise<number> => {
          const t = performance.now();
          await client.pivot(spec);
          return round1(performance.now() - t);
        };
        out.repeatPivotMs = await timed(SPEC);
        out.showAsPivotMs = await timed({
          ...SPEC,
          values: SPEC.values.map((v) => ({
            ...v,
            showAs: "percentOfGrandTotal" as const,
          })),
        });
        out.sortPivotMs = await timed({
          ...SPEC,
          rowSort: { by: "Price", direction: "desc" },
        });
        await applySpec(SPEC);

        // Exact grand total cross-check vs main-thread bench.
        const total = await client.pivot({
          version: 1,
          rows: ["DIM_00"],
          columns: [],
          values: [{ field: "PRICE", agg: "sum", alias: "Price" }],
        });
        const gtRow = total.rowKinds.indexOf("grandTotal");
        out.priceGrandTotalExact = total.exactText?.[gtRow * total.columnCount];

        const scroller = document.querySelector<HTMLElement>(".cc-canvas-grid");
        if (scroller) Object.assign(out, await scrollTest(scroller));

        // Interactions, same triggers as /chrome-full ndjson.
        const priceHeader = [
          ...document.querySelectorAll<HTMLElement>(".cc-col-header"),
        ].find((el) => el.textContent?.trim() === "Price");
        if (!priceHeader) throw new Error("Price header not found");
        priceHeader.click();
        out.headerSortMs = await lastInteractRef.current;
        await applySpec(SPEC);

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

        out.redimensionMs = await applySpec({
          ...SPEC,
          rows: ["DIM_01", "DIM_23"],
        });
        await applySpec(SPEC);

        await forceGc();
        out.heapRetainedMb = heapMb();
        client.terminate();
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
      <h1>CubeCat worker Chrome bench</h1>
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
