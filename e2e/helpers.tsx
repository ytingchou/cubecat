/**
 * Minimal render + event helpers for the jsdom integration tests.
 *
 * No @testing-library dependency: react-dom/client + React's act() and
 * real DOM events are enough, and keep the devDependency surface to
 * jsdom alone. Events are dispatched the way a browser would deliver
 * them (bubbling, cancelable), so React synthetic handlers see the same
 * shapes they see in production.
 */
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ColumnarTable, type PivotSpec } from "@cubecat/core";

// React 19 requires this flag for act() outside a test renderer.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

export interface Mounted {
  container: HTMLDivElement;
  rerender: (node: ReactNode) => void;
  unmount: () => void;
}

export function mount(node: ReactNode): Mounted {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root: Root = createRoot(container);
  act(() => {
    root.render(node);
  });
  return {
    container,
    rerender: (next) => {
      act(() => {
        root.render(next);
      });
    },
    unmount: () => {
      act(() => {
        root.unmount();
      });
      container.remove();
    },
  };
}

/** Dispatch a bubbling click, as a user click would arrive. */
export function click(element: Element): void {
  act(() => {
    element.dispatchEvent(
      new window.MouseEvent("click", { bubbles: true, cancelable: true }),
    );
  });
}

export function keyDown(element: Element, key: string): void {
  act(() => {
    element.dispatchEvent(
      new window.KeyboardEvent("keydown", {
        key,
        bubbles: true,
        cancelable: true,
      }),
    );
  });
}

/**
 * Set a controlled input/select value the way typing does: write via the
 * native prototype setter (bypassing React's value tracker) and fire the
 * bubbling input/change events React listens for.
 */
export function setValue(
  element: HTMLInputElement | HTMLSelectElement,
  value: string,
): void {
  const prototype =
    element instanceof window.HTMLSelectElement
      ? window.HTMLSelectElement.prototype
      : window.HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
  act(() => {
    setter?.call(element, value);
    element.dispatchEvent(new window.Event("input", { bubbles: true }));
    element.dispatchEvent(new window.Event("change", { bubbles: true }));
  });
}

/** Toggle a checkbox via its native click (fires change like a user). */
export function toggleCheckbox(element: HTMLInputElement): void {
  act(() => {
    element.click();
  });
}

interface DataTransferMock {
  data: Record<string, string>;
  setData: (type: string, value: string) => void;
  getData: (type: string) => string;
  effectAllowed: string;
  dropEffect: string;
}

function makeDataTransfer(): DataTransferMock {
  const data: Record<string, string> = {};
  return {
    data,
    setData: (type, value) => {
      data[type] = value;
    },
    getData: (type) => data[type] ?? "",
    effectAllowed: "all",
    dropEffect: "none",
  };
}

function dragEvent(type: string, dataTransfer: DataTransferMock): Event {
  const event = new window.Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, "dataTransfer", { value: dataTransfer });
  return event;
}

/**
 * Simulate an HTML5 drag-and-drop: dragstart on the source (which fills
 * the dataTransfer through the component's own handler), then dragover
 * and drop on the target with the same dataTransfer.
 */
export function dragDrop(source: Element, target: Element): void {
  const dataTransfer = makeDataTransfer();
  act(() => {
    source.dispatchEvent(dragEvent("dragstart", dataTransfer));
  });
  act(() => {
    target.dispatchEvent(dragEvent("dragover", dataTransfer));
    target.dispatchEvent(dragEvent("drop", dataTransfer));
  });
}

export function byText(container: ParentNode, selector: string, text: string): Element {
  const found = [...container.querySelectorAll(selector)].find(
    (element) => element.textContent?.trim() === text,
  );
  if (!found) throw new Error(`no ${selector} with text "${text}"`);
  return found;
}

/**
 * Shared fixture. Region totals: East 110, North 180, South 220.
 * Channel totals: Online 390, Retail 120. Grand total 510.
 */
export const salesTable = ColumnarTable.fromRows([
  { region: "North", product: "A", channel: "Online", amount: 100, qty: 2 },
  { region: "North", product: "B", channel: "Online", amount: 50, qty: 1 },
  { region: "North", product: "A", channel: "Retail", amount: 30, qty: 1 },
  { region: "South", product: "A", channel: "Online", amount: 200, qty: 4 },
  { region: "South", product: "B", channel: "Retail", amount: 20, qty: 1 },
  { region: "East", product: "A", channel: "Retail", amount: 70, qty: 3 },
  { region: "East", product: "B", channel: "Online", amount: 40, qty: 1 },
]);

export const baseSpec: PivotSpec = {
  version: 1,
  rows: ["region"],
  columns: ["channel"],
  values: [{ field: "amount", agg: "sum", alias: "Sales" }],
};
