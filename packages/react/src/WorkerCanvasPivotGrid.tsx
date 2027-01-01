import { useEffect, useRef } from "react";
import type { PivotResult } from "@cubecat/core";
import { columnHeaderLevels, headerLevelCount, rowHeaderLevels } from "./header.js";

/**
 * OffscreenCanvas renderer: painting happens in a Worker, so scrolling
 * a huge pivot never blocks the main thread (input, React, animations).
 * The main thread only sends viewport + pre-formatted visible cells;
 * the worker owns the canvas via transferControlToOffscreen.
 *
 * Falls back silently to nothing if OffscreenCanvas is unavailable —
 * use CanvasPivotGrid as the universal renderer.
 */
export interface WorkerCanvasPivotGridProps {
  result: PivotResult;
  height?: number;
  rowHeight?: number;
  columnWidth?: number;
  rowHeaderWidth?: number;
}

const WORKER_SOURCE = `
let canvas, ctx;
self.onmessage = (e) => {
  const msg = e.data;
  if (msg.type === "init") {
    canvas = msg.canvas;
    ctx = canvas.getContext("2d");
    return;
  }
  if (msg.type !== "draw" || !ctx) return;
  const { width, height, dpr, rowHeight, columnWidth, rowHeaderWidth,
          headerHeight, headers, rows, scrollTop, scrollLeft } = msg;
  canvas.width = width * dpr;
  canvas.height = height * dpr;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, width, height);
  ctx.font = "13px system-ui, sans-serif";
  ctx.textBaseline = "middle";
  // Column headers (merged spans precomputed on main thread)
  for (const h of headers) {
    const x = rowHeaderWidth + h.start * columnWidth - scrollLeft;
    const w = h.span * columnWidth;
    if (x + w < rowHeaderWidth || x > width) continue;
    ctx.fillStyle = "#eef2f7";
    ctx.fillRect(x, h.level * rowHeight, w, rowHeight);
    ctx.strokeStyle = "#d9dee7";
    ctx.strokeRect(x + 0.5, h.level * rowHeight + 0.5, w, rowHeight);
    ctx.fillStyle = "#0f172a";
    ctx.font = "600 13px system-ui, sans-serif";
    ctx.fillText(h.label, Math.max(x, rowHeaderWidth) + 8, h.level * rowHeight + rowHeight / 2, w - 16);
    ctx.font = "13px system-ui, sans-serif";
  }
  for (const row of rows) {
    const y = headerHeight + row.index * rowHeight - scrollTop;
    if (y + rowHeight < headerHeight || y > height) continue;
    // Row header
    ctx.fillStyle = row.kind === "data" ? "#eef2f7" : "#e0e7ff";
    ctx.fillRect(0, y, rowHeaderWidth, rowHeight);
    ctx.strokeStyle = "#d9dee7";
    ctx.strokeRect(0.5, y + 0.5, rowHeaderWidth, rowHeight);
    ctx.fillStyle = "#0f172a";
    ctx.font = "600 13px system-ui, sans-serif";
    ctx.fillText(row.label, 8, y + rowHeight / 2, rowHeaderWidth - 16);
    ctx.font = row.kind === "data" ? "13px system-ui, sans-serif" : "700 13px system-ui, sans-serif";
    row.cells.forEach((text, c) => {
      const x = rowHeaderWidth + c * columnWidth - scrollLeft;
      if (x + columnWidth < rowHeaderWidth || x > width) return;
      if (row.kind !== "data") {
        ctx.fillStyle = "#eef2ff";
        ctx.fillRect(x, y, columnWidth, rowHeight);
      }
      ctx.strokeStyle = "#e2e8f0";
      ctx.strokeRect(x + 0.5, y + 0.5, columnWidth, rowHeight);
      ctx.fillStyle = "#0f172a";
      const w = ctx.measureText(text).width;
      ctx.fillText(text, x + columnWidth - w - 8, y + rowHeight / 2);
    });
  }
  // Corner
  ctx.fillStyle = "#eef2f7";
  ctx.fillRect(0, 0, rowHeaderWidth, headerHeight);
};
`;

export function WorkerCanvasPivotGrid({
  result,
  height = 480,
  rowHeight = 28,
  columnWidth = 128,
  rowHeaderWidth = 220,
}: WorkerCanvasPivotGridProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const workerRef = useRef<Worker | null>(null);
  const scrollRef = useRef({ top: 0, left: 0 });

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !("transferControlToOffscreen" in canvas)) return;
    const worker = new Worker(
      URL.createObjectURL(
        new Blob([WORKER_SOURCE], { type: "text/javascript" }),
      ),
    );
    workerRef.current = worker;
    const offscreen = canvas.transferControlToOffscreen();
    worker.postMessage({ type: "init", canvas: offscreen }, [offscreen]);
    return () => {
      worker.terminate();
      workerRef.current = null;
    };
  }, []);

  useEffect(() => {
    const draw = () => {
      const worker = workerRef.current;
      const canvas = canvasRef.current;
      if (!worker || !canvas) return;
      const width = canvas.clientWidth || 960;
      const headerLevels = headerLevelCount(result);
      const headerHeight = rowHeight * headerLevels;
      const formatter = new Intl.NumberFormat(undefined, {
        maximumFractionDigits: 2,
      });
      const headers: Array<{
        level: number;
        start: number;
        span: number;
        label: string;
      }> = [];
      for (let level = 0; level < headerLevels; level++) {
        let start = 0;
        const prefix = (c: number) =>
          columnHeaderLevels(result, c).slice(0, level + 1).join(" ");
        for (let c = 1; c <= result.columnCount; c++) {
          if (c === result.columnCount || prefix(c) !== prefix(start)) {
            headers.push({
              level,
              start,
              span: c - start,
              label: columnHeaderLevels(result, start)[level] ?? "",
            });
            start = c;
          }
        }
      }
      const { top, left } = scrollRef.current;
      const firstRow = Math.max(0, Math.floor(top / rowHeight) - 2);
      const lastRow = Math.min(
        result.rowCount - 1,
        Math.ceil((top + height) / rowHeight) + 2,
      );
      const rows = [];
      for (let r = firstRow; r <= lastRow; r++) {
        rows.push({
          index: r,
          kind: result.rowKinds[r],
          label: rowHeaderLevels(result, r).filter(Boolean).join(" / "),
          cells: Array.from({ length: result.columnCount }, (_, c) => {
            const exact = result.exactText?.[r * result.columnCount + c];
            const value = result.cells[r * result.columnCount + c]!;
            return exact ?? (Number.isNaN(value) ? "" : formatter.format(value));
          }),
        });
      }
      worker.postMessage({
        type: "draw",
        width,
        height,
        dpr: window.devicePixelRatio || 1,
        rowHeight,
        columnWidth,
        rowHeaderWidth,
        headerHeight,
        headers,
        rows,
        scrollTop: top,
        scrollLeft: left,
      });
    };
    draw();
    const canvas = canvasRef.current;
    if (!canvas) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      scrollRef.current.top = Math.max(
        0,
        Math.min(
          result.rowCount * rowHeight - height,
          scrollRef.current.top + event.deltaY,
        ),
      );
      scrollRef.current.left = Math.max(
        0,
        scrollRef.current.left + event.deltaX,
      );
      draw();
    };
    canvas.addEventListener("wheel", onWheel, { passive: false });
    return () => canvas.removeEventListener("wheel", onWheel);
  }, [result, height, rowHeight, columnWidth, rowHeaderWidth]);

  return (
    <canvas
      ref={canvasRef}
      style={{
        width: "100%",
        height,
        border: "1px solid #d9dee7",
        borderRadius: 10,
        display: "block",
      }}
    />
  );
}
