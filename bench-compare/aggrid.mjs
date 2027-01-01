/**
 * Contender 3: AG Grid Community (ag-grid-community, headless via jsdom).
 *
 * IMPORTANT SCOPE LIMIT: pivot mode AND row grouping/aggregation are
 * AG Grid *Enterprise* features. Community cannot compute this pivot
 * at all, so there is no like-for-like pivot time to measure. What we
 * measure instead is the part Community does do: loading 1M row
 * objects into the grid's client-side row model (grid creation +
 * rowData ingestion), retained memory, and a full-column sort.
 * Rendering is not measured (jsdom has no layout/paint).
 */
import { JSDOM } from "jsdom";
import { generateRows, retainedBytes, emit } from "./data.mjs";

const dom = new JSDOM(
  `<!DOCTYPE html><body><div id="grid" style="width:1200px;height:800px"></div></body>`,
  { pretendToBeVisual: true },
);
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.Element = dom.window.Element;
globalThis.Node = dom.window.Node;
globalThis.getComputedStyle = dom.window.getComputedStyle;
for (const key of ["MutationObserver", "SVGElement", "DocumentFragment",
  "HTMLCanvasElement", "CSS", "Event", "KeyboardEvent", "MouseEvent",
  "FocusEvent", "CustomEvent", "DOMParser", "XMLSerializer"]) {
  if (dom.window[key]) globalThis[key] = dom.window[key];
}
globalThis.requestAnimationFrame = (cb) => setTimeout(() => cb(Date.now()), 0);
globalThis.cancelAnimationFrame = clearTimeout;
globalThis.ResizeObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
};
dom.window.ResizeObserver = globalThis.ResizeObserver;

const { createGrid, ModuleRegistry, AllCommunityModule } =
  await import("ag-grid-community");
ModuleRegistry.registerModules([AllCommunityModule]);

// Baseline after jsdom + AG Grid code is loaded, before any data.
const baseline = retainedBytes();
const rows = generateRows();

const t0 = performance.now();
const api = createGrid(document.querySelector("#grid"), {
  columnDefs: [
    { field: "region" },
    { field: "category" },
    { field: "channel" },
    { field: "quarter" },
    { field: "sales" },
    { field: "profit" },
    { field: "units" },
  ],
  rowData: rows,
});
const loadMs = performance.now() - t0;
const displayedRows = api.getDisplayedRowCount();

// Full-column sort of 1M rows through the row model.
const t1 = performance.now();
api.applyColumnState({
  state: [{ colId: "sales", sort: "desc" }],
  defaultState: { sort: null },
});
const sortMs = performance.now() - t1;

const retained = retainedBytes() - baseline;

emit({
  contender: "AG Grid Community (load only)",
  loadMs,
  sortMs,
  displayedRows,
  retainedMB: retained / 1024 / 1024,
  note: "Pivot/row-grouping/aggregation are Enterprise-only; no pivot time exists to measure.",
});

api.destroy();
process.exit(0);
