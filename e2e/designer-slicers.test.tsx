/**
 * PivotDesigner / PivotSlicers / PrefilterDialog integration tests
 * (jsdom, real React render). Designer drag-and-drop is simulated with
 * HTML5 drag events carrying a dataTransfer mock — see helpers.dragDrop.
 */
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FilterSpec, PivotSpec } from "@cubecat/core";
import {
  PivotDesigner,
  type DesignerField,
} from "../packages/react/src/PivotDesigner.js";
import { PivotSlicers } from "../packages/react/src/PivotSlicers.js";
import { PrefilterDialog } from "../packages/react/src/PrefilterDialog.js";
import { byText, click, dragDrop, mount, setValue, type Mounted } from "./helpers.js";

let mounted: Mounted | null = null;
afterEach(() => {
  mounted?.unmount();
  mounted = null;
});

const FIELDS: DesignerField[] = [
  { name: "region", type: "string", cardinality: 3 },
  { name: "channel", type: "string", cardinality: 2 },
  { name: "amount", type: "number", cardinality: 7 },
  { name: "qty", type: "number", cardinality: 4 },
];

function zone(container: ParentNode, title: string): Element {
  const found = [...container.querySelectorAll(".cc-zone")].find(
    (element) => element.querySelector(".cc-zone-title")?.textContent?.trim() === title,
  );
  if (!found) throw new Error(`zone "${title}" not found`);
  return found;
}

function fieldChip(container: ParentNode, name: string): Element {
  const found = [...container.querySelectorAll(".cc-field")].find((element) =>
    element.textContent?.includes(name),
  );
  if (!found) throw new Error(`field "${name}" not in field list`);
  return found;
}

describe("PivotDesigner drag-and-drop", () => {
  const spec: PivotSpec = {
    version: 1,
    rows: ["region"],
    columns: [],
    values: [{ field: "amount", agg: "sum", alias: "Sales" }],
  };

  it("dragging a field into Rows emits a spec with it appended", () => {
    const onChange = vi.fn();
    mounted = mount(<PivotDesigner fields={FIELDS} spec={spec} onChange={onChange} />);
    const { container } = mounted;

    dragDrop(fieldChip(container, "channel"), zone(container, "Rows"));

    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0]![0]).toMatchObject({
      rows: ["region", "channel"],
      columns: [],
    });
  });

  it("dragging a numeric field into Values defaults to sum", () => {
    const onChange = vi.fn();
    mounted = mount(<PivotDesigner fields={FIELDS} spec={spec} onChange={onChange} />);
    const { container } = mounted;

    dragDrop(fieldChip(container, "qty"), zone(container, "Values"));

    const next = onChange.mock.calls[0]![0] as PivotSpec;
    expect(next.values).toEqual([
      { field: "amount", agg: "sum", alias: "Sales" },
      { field: "qty", agg: "sum" },
    ]);
  });

  it("dragging a field group places its fields together, in order", () => {
    const onChange = vi.fn();
    mounted = mount(
      <PivotDesigner
        fields={FIELDS}
        spec={{ version: 1, rows: [], columns: [], values: spec.values }}
        onChange={onChange}
        fieldGroups={[{ name: "Geo", fields: ["region", "channel"] }]}
      />,
    );
    const { container } = mounted;

    dragDrop(fieldChip(container, "Geo"), zone(container, "Rows"));

    expect(onChange.mock.calls[0]![0]).toMatchObject({
      rows: ["region", "channel"],
    });
  });

  it("removing a placed chip emits a spec without it", () => {
    const onChange = vi.fn();
    mounted = mount(<PivotDesigner fields={FIELDS} spec={spec} onChange={onChange} />);
    const { container } = mounted;

    click(container.querySelector('button[aria-label="Remove region"]')!);

    expect(onChange.mock.calls[0]![0]).toMatchObject({ rows: [] });
  });
});

describe("PivotSlicers", () => {
  function SlicerHarness({ onChange }: { onChange?: (filters: FilterSpec[]) => void }) {
    const [filters, setFilters] = useState<FilterSpec[]>([
      { field: "channel", op: "eq", value: "Online" },
    ]);
    return (
      <PivotSlicers
        fields={[
          { name: "region", members: ["East", "North", "South"] },
          { name: "channel", members: ["Online", "Retail"] },
        ]}
        filters={filters}
        onChange={(next) => {
          onChange?.(next);
          setFilters(next);
        }}
      />
    );
  }

  function memberButton(container: ParentNode, label: string): Element {
    return byText(container, "button", label);
  }

  it("toggling members builds eq → in → eq filters, preserving other fields", () => {
    const onChange = vi.fn();
    mounted = mount(<SlicerHarness onChange={onChange} />);
    const { container } = mounted;

    click(memberButton(container, "North"));
    expect(onChange).toHaveBeenLastCalledWith([
      { field: "channel", op: "eq", value: "Online" },
      { field: "region", op: "eq", value: "North" },
    ]);
    expect(memberButton(container, "North").getAttribute("aria-pressed")).toBe("true");

    click(memberButton(container, "South"));
    expect(onChange).toHaveBeenLastCalledWith([
      { field: "channel", op: "eq", value: "Online" },
      { field: "region", op: "in", value: ["North", "South"] },
    ]);

    click(memberButton(container, "North"));
    expect(onChange).toHaveBeenLastCalledWith([
      { field: "channel", op: "eq", value: "Online" },
      { field: "region", op: "eq", value: "South" },
    ]);
    expect(memberButton(container, "North").getAttribute("aria-pressed")).toBe("false");
  });

  it("Clear removes only that field's filter", () => {
    const onChange = vi.fn();
    mounted = mount(<SlicerHarness onChange={onChange} />);
    const { container } = mounted;

    click(memberButton(container, "East"));
    // Two Clear buttons now (region + channel); region's is first.
    const clearButtons = [...container.querySelectorAll("button")].filter(
      (button) => button.textContent?.trim() === "Clear",
    );
    expect(clearButtons).toHaveLength(2);
    click(clearButtons[0]!);

    expect(onChange).toHaveBeenLastCalledWith([
      { field: "channel", op: "eq", value: "Online" },
    ]);
  });
});

describe("PrefilterDialog", () => {
  it("Apply emits parsed filters (numeric coercion) and closes", () => {
    const onChange = vi.fn();
    const onClose = vi.fn();
    mounted = mount(
      <PrefilterDialog
        fields={["region", "amount"]}
        filters={[]}
        onChange={onChange}
        onClose={onClose}
      />,
    );
    const { container } = mounted;

    setValue(
      container.querySelector<HTMLSelectElement>('select[aria-label="Field"]')!,
      "amount",
    );
    setValue(
      container.querySelector<HTMLSelectElement>('select[aria-label="Operator"]')!,
      "gt",
    );
    setValue(
      container.querySelector<HTMLInputElement>('input[aria-label="Value"]')!,
      "100",
    );
    expect(onChange).not.toHaveBeenCalled(); // nothing until Apply

    click(byText(container, "button", "Apply"));
    expect(onChange).toHaveBeenCalledWith([{ field: "amount", op: "gt", value: 100 }]);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("Cancel discards the draft", () => {
    const onChange = vi.fn();
    const onClose = vi.fn();
    mounted = mount(
      <PrefilterDialog
        fields={["region", "amount"]}
        filters={[{ field: "region", op: "eq", value: "North" }]}
        onChange={onChange}
        onClose={onClose}
      />,
    );
    const { container } = mounted;

    setValue(
      container.querySelector<HTMLInputElement>('input[aria-label="Value"]')!,
      "South",
    );
    click(byText(container, "button", "Cancel"));

    expect(onChange).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
