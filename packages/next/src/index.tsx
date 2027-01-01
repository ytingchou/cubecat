"use client";

/**
 * Next.js App Router adapter.
 *
 * The grid is interactive, so it must live behind a client boundary.
 * Importing from "@cubecat/next" in a Server Component just works —
 * this file carries the "use client" directive for you. The pivot
 * computation itself (@cubecat/core) is SSR-safe and can run in a
 * Server Component, Route Handler, or Edge runtime; only rendering
 * needs the client.
 */
export { PivotGrid, CanvasPivotGrid, PivotDesigner, PivotFilterBar, WorkerCanvasPivotGrid, PivotChart, PivotSlicers, PastePivot, PrefilterDialog } from "@cubecat/react";
export type {
  PivotGridProps,
  CanvasPivotGridProps,
  PivotDesignerProps,
  DesignerField,
  PivotFilterBarProps,
  WorkerCanvasPivotGridProps,
  PivotChartProps,
  PivotSlicersProps,
  PastePivotProps,
  PrefilterDialogProps,
} from "@cubecat/react";
