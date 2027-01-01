/**
 * PivotGrid integration tests (jsdom, real React render).
 * Covers rendering, header sort, header filter dropdown and cell-edit
 * validation through the same callbacks a host app would wire up.
 */
import { useMemo, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { pivot, type PivotSpec } from "@cubecat/core";
import { PivotGrid } from "../packages/react/src/PivotGrid.js";
import {
  baseSpec,
  byText,
  click,
  keyDown,
  mount,
  salesTable,
  setValue,
  toggleCheckbox,
  type Mounted,
} from "./helpers.js";

let mounted: Mounted | null = null;
afterEach(() => {
  mounted?.unmount();
  mounted = null;
});

/** Host-app harness: owns the spec, re-pivots on every spec change. */
function Harness({ onSpecChange }: { onSpecChange?: (spec: PivotSpec) => void }) {
  const [spec, setSpec] = useState<PivotSpec>(baseSpec);
  const result = useMemo(() => pivot(salesTable, spec), [spec]);
  return (
    <PivotGrid
      result={result}
      onSpecChange={(next) => {
        onSpecChange?.(next);
        setSpec(next);
      }}
    />
  );
}

function rowHeaderLabels(container: ParentNode): string[] {
  return [...container.querySelectorAll(".cc-row-header")]
    .map((element) => element.textContent?.trim() ?? "")
    .filter((label) => label !== "");
}

function cellTexts(container: ParentNode): string[] {
  return [...container.querySelectorAll('[role="gridcell"]')].map(
    (element) => element.textContent?.trim() ?? "",
  );
}

describe("PivotGrid rendering", () => {
  it("renders row/column headers, values and grand totals", () => {
    mounted = mount(<Harness />);
    const { container } = mounted;

    expect(rowHeaderLabels(container)).toEqual([
      "East",
      "North",
      "South",
      "Grand Total",
    ]);
    const colHeaders = [...container.querySelectorAll(".cc-col-header")].map(
      (element) => element.textContent?.trim(),
    );
    expect(colHeaders).toContain("Online");
    expect(colHeaders).toContain("Retail");
    expect(colHeaders).toContain("Sales");

    const cells = cellTexts(container);
    expect(cells).toContain("40"); // East × Online
    expect(cells).toContain("180"); // North total
    expect(cells).toContain("510"); // grand total
    expect(container.querySelector('[role="grid"]')).not.toBeNull();
  });
});

describe("PivotGrid header sort", () => {
  it("clicking a measure header sorts rows by that measure, toggling direction", () => {
    const onSpecChange = vi.fn();
    mounted = mount(<Harness onSpecChange={onSpecChange} />);
    const { container } = mounted;

    click(byText(container, ".cc-col-header", "Sales"));
    expect(onSpecChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        rowSort: { by: "Sales", direction: "desc" },
      }),
    );
    expect(rowHeaderLabels(container)).toEqual([
      "South",
      "North",
      "East",
      "Grand Total",
    ]);

    // Header now carries the sort arrow; click it again to flip.
    click(byText(container, ".cc-col-header", "Sales ▼"));
    expect(onSpecChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        rowSort: { by: "Sales", direction: "asc" },
      }),
    );
    expect(rowHeaderLabels(container)).toEqual([
      "East",
      "North",
      "South",
      "Grand Total",
    ]);
  });

  it("corner field button sorts by key and toggles", () => {
    const onSpecChange = vi.fn();
    mounted = mount(<Harness onSpecChange={onSpecChange} />);
    const { container } = mounted;
    const sortButton = () => container.querySelector('button[title="Sort by region"]')!;

    click(sortButton());
    expect(onSpecChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ rowSort: { by: "key", direction: "asc" } }),
    );

    click(sortButton());
    expect(onSpecChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ rowSort: { by: "key", direction: "desc" } }),
    );
    expect(rowHeaderLabels(container)).toEqual([
      "South",
      "North",
      "East",
      "Grand Total",
    ]);
  });
});

describe("PivotGrid header filter dropdown", () => {
  it("unchecking a member emits an `in` filter and removes the row", () => {
    const onSpecChange = vi.fn();
    mounted = mount(<Harness onSpecChange={onSpecChange} />);
    const { container } = mounted;

    click(container.querySelector('button[aria-label="Filter region"]')!);
    const checkboxes = [
      ...container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'),
    ];
    expect(checkboxes).toHaveLength(3);
    expect(checkboxes.every((box) => box.checked)).toBe(true);

    const southLabel = [...container.querySelectorAll("label")].find(
      (label) => label.textContent?.trim() === "South",
    )!;
    toggleCheckbox(southLabel.querySelector("input")!);

    expect(onSpecChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        filters: [{ field: "region", op: "in", value: ["East", "North"] }],
      }),
    );
    expect(rowHeaderLabels(container)).toEqual(["East", "North", "Grand Total"]);
    expect(cellTexts(container)).not.toContain("220"); // South total gone
  });
});

describe("PivotGrid cell editing validation", () => {
  function mountEditor(
    onCellEdit: (r: number, c: number, v: number | string) => boolean | void,
  ) {
    const result = pivot(salesTable, baseSpec);
    mounted = mount(
      <PivotGrid
        result={result}
        onCellEdit={onCellEdit}
        cellEditor={{
          type: "number",
          min: 0,
          max: 1000,
          validate: (value) => (value === 13 ? "Unlucky number" : null),
        }}
      />,
    );
    return mounted.container;
  }

  function openEditor(container: ParentNode): HTMLInputElement {
    keyDown(container.querySelector('[role="grid"]')!, "Enter");
    const editor = container.querySelector<HTMLInputElement>("input.cc-editor");
    if (!editor) throw new Error("editor did not open");
    return editor;
  }

  it("invalid input shows an error and does not commit; valid input commits", () => {
    const onCellEdit = vi.fn();
    const container = mountEditor(onCellEdit);

    const editor = openEditor(container);
    expect(editor.value).toBe("40"); // East × Online, the active cell

    setValue(editor, "-5");
    keyDown(editor, "Enter");
    expect(onCellEdit).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("Minimum is 0");
    expect(editor.getAttribute("aria-invalid")).toBe("true");
    expect(container.querySelector("input.cc-editor")).not.toBeNull();

    setValue(editor, "13");
    keyDown(editor, "Enter");
    expect(onCellEdit).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "Unlucky number",
    );

    setValue(editor, "55");
    keyDown(editor, "Enter");
    expect(onCellEdit).toHaveBeenCalledTimes(1);
    expect(onCellEdit).toHaveBeenCalledWith(0, 0, 55);
    expect(container.querySelector("input.cc-editor")).toBeNull();
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it("host veto (returning false) keeps the editor open with an error", () => {
    const onCellEdit = vi.fn(() => false);
    const container = mountEditor(onCellEdit);

    const editor = openEditor(container);
    setValue(editor, "55");
    keyDown(editor, "Enter");

    expect(onCellEdit).toHaveBeenCalledWith(0, 0, 55);
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "Edit rejected",
    );
    expect(container.querySelector("input.cc-editor")).not.toBeNull();
  });

  it("Escape cancels without committing", () => {
    const onCellEdit = vi.fn();
    const container = mountEditor(onCellEdit);

    const editor = openEditor(container);
    setValue(editor, "55");
    keyDown(editor, "Escape");

    expect(onCellEdit).not.toHaveBeenCalled();
    expect(container.querySelector("input.cc-editor")).toBeNull();
  });
});
