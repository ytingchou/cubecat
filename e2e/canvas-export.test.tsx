/**
 * CanvasPivotGrid smoke test (jsdom has no 2d context, so a recording
 * stub stands in — this verifies the paint path runs and draws the
 * expected labels/values, not pixel output) plus export-function
 * content checks (CSV/TSV text, XLSX zip magic bytes and parts).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { exportCsv, exportTsv, exportXlsx, pivot } from "@cubecat/core";
import { CanvasPivotGrid } from "../packages/react/src/CanvasPivotGrid.js";
import { baseSpec, mount, salesTable, type Mounted } from "./helpers.js";

let mounted: Mounted | null = null;
afterEach(() => {
  mounted?.unmount();
  mounted = null;
  vi.restoreAllMocks();
});

describe("CanvasPivotGrid (mocked 2d context)", () => {
  it("paints headers and values via fillText", () => {
    const drawn: string[] = [];
    const contextStub = new Proxy(
      {},
      {
        get: (_target, property) => {
          if (property === "fillText") {
            return (text: string) => {
              drawn.push(String(text));
            };
          }
          if (property === "measureText") {
            return (text: string) => ({ width: String(text).length * 7 });
          }
          return () => undefined;
        },
        set: () => true,
      },
    );
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
      contextStub as unknown as CanvasRenderingContext2D,
    );
    // jsdom has no ResizeObserver and reports clientWidth 0; give the
    // grid a real viewport so the paint window covers the fixture.
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe(): void {}
        unobserve(): void {}
        disconnect(): void {}
      },
    );
    Object.defineProperty(HTMLElement.prototype, "clientWidth", {
      configurable: true,
      get: () => 960,
    });

    try {
      const result = pivot(salesTable, baseSpec);
      mounted = mount(<CanvasPivotGrid result={result} />);

      expect(mounted.container.querySelector("canvas")).not.toBeNull();
      expect(drawn).toContain("East");
      expect(drawn).toContain("Online");
      expect(drawn).toContain("40"); // East × Online
      expect(drawn).toContain("510"); // grand total
    } finally {
      // Remove the prototype getter so other tests see jsdom defaults.
      delete (HTMLElement.prototype as { clientWidth?: unknown }).clientWidth;
      vi.unstubAllGlobals();
    }
  });
});

describe("export functions", () => {
  const result = pivot(salesTable, baseSpec);

  it("exportCsv carries multi-level headers, values and totals", () => {
    const csv = exportCsv(result);
    const lines = csv.split("\n");
    expect(lines[0]).toContain("Online");
    expect(lines[0]).toContain("Retail");
    expect(lines[0]).toContain("Grand Total");
    expect(csv).toContain("North,150,30,180");
    expect(csv).toContain("South,200,20,220");
    expect(csv).toContain("Grand Total,390,120,510");
  });

  it("exportTsv is tab-delimited (pastes into Excel as cells)", () => {
    const tsv = exportTsv(result);
    expect(tsv).toContain("North\t150\t30\t180");
    expect(tsv).not.toContain("North,150");
  });

  it("exportXlsx produces a ZIP package with workbook parts and values", () => {
    const bytes = exportXlsx(result);
    // ZIP local-file-header magic PK\x03\x04
    expect([...bytes.slice(0, 4)]).toEqual([0x50, 0x4b, 0x03, 0x04]);
    expect(bytes.length).toBeGreaterThan(500);
    const text = new TextDecoder().decode(bytes);
    expect(text).toContain("[Content_Types].xml");
    expect(text).toContain("xl/workbook.xml");
    expect(text).toContain("xl/worksheets/sheet1.xml");
    expect(text).toContain("PK\x05\x06"); // end-of-central-directory
    expect(text).toContain("<v>180</v>"); // North total
    expect(text).toContain("<v>510</v>"); // grand total
  });
});
