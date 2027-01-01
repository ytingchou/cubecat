"use client";

import { useMemo, useState } from "react";
import {
  TableBuilder,
  exportCsv,
  pivot,
  type PivotSpec,
  type ShowAs,
} from "@cubecat/core";
import { CanvasPivotGrid, PivotDesigner } from "@cubecat/next";
import "@cubecat/react/styles.css";

/** Advanced pivot demo: 50k sales rows, designer, show-as, Top N. */
export function PivotDemo() {
  const table = useMemo(() => {
    const builder = new TableBuilder([
      "Region", "Category", "Channel", "Quarter", "Sales", "Profit", "Units",
    ]);
    const regions = ["North", "South", "East", "West", "Central"];
    const categories = [
      "Laptops", "Phones", "Tablets", "Monitors", "Servers",
      "Storage", "Network", "Wearables", "Printers", "Accessories",
    ];
    const channels = ["Online", "Retail", "Partner", "Direct"];
    let seed = 7;
    const rand = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    for (let i = 0; i < 50_000; i++) {
      const sales = Math.round(100 + rand() * 5000);
      builder.appendRow([
        regions[Math.floor(rand() * regions.length)],
        categories[Math.floor(rand() * categories.length)],
        channels[Math.floor(rand() * channels.length)],
        `2026Q${1 + Math.floor(rand() * 4)}`,
        sales,
        Math.round(sales * (0.1 + rand() * 0.35)),
        1 + Math.floor(rand() * 20),
      ]);
    }
    return builder.build();
  }, []);

  const [spec, setSpec] = useState<PivotSpec>({
    version: 1,
    rows: ["Region", "Category"],
    columns: ["Quarter"],
    values: [
      { field: "Sales", agg: "sum", alias: "Sales" },
      { field: "Profit", agg: "sum", alias: "Profit" },
    ],
    valuesPosition: "outer",
  });
  const [showAs, setShowAs] = useState<ShowAs>("value");
  const [topN, setTopN] = useState(0);
  const [subtotals, setSubtotals] = useState(true);
  const [margin, setMargin] = useState(true);
  const [conditional, setConditional] = useState<"dataBar" | "colorScale" | "none">("dataBar");

  const effectiveSpec: PivotSpec = {
    ...spec,
    values: spec.values.map((v) => ({ ...v, showAs })),
    ...(topN > 0 ? { topN } : {}),
    ...(subtotals ? { subtotals: true } : {}),
    ...(margin
      ? { calculatedFields: [{ name: "Margin %", expression: "Profit / Sales" }] }
      : {}),
  };
  const result = useMemo(
    () => pivot(table, effectiveSpec),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [table, JSON.stringify(effectiveSpec)],
  );

  return (
    <div>
      <p>
        50,000 sales rows in {(table.memoryBytes() / 1024).toFixed(0)} KB
        columnar. Drag fields between areas, switch show-as, or limit Top N —
        every change re-aggregates in{" "}
        <strong>{result.stats.computeMs.toFixed(1)} ms</strong>.
      </p>
      <div style={{ display: "flex", gap: 16, marginBottom: 12, flexWrap: "wrap" }}>
        <label>
          Show values as:{" "}
          <select value={showAs} onChange={(e) => setShowAs(e.target.value as ShowAs)}>
            <option value="value">Value</option>
            <option value="percentOfGrandTotal">% of grand total</option>
            <option value="percentOfRowTotal">% of row total</option>
            <option value="percentOfColumnTotal">% of column total</option>
            <option value="runningTotalDown">Running total</option>
            <option value="rankInColumn">Rank in column</option>
          </select>
        </label>
        <label>
          Top N rows:{" "}
          <select value={topN} onChange={(e) => setTopN(Number(e.target.value))}>
            <option value={0}>All</option>
            <option value={5}>Top 5</option>
            <option value={10}>Top 10</option>
            <option value={20}>Top 20</option>
          </select>
        </label>
        <label>
          Header:{" "}
          <select
            value={spec.valuesPosition ?? "inner"}
            onChange={(e) =>
              setSpec({ ...spec, valuesPosition: e.target.value as "inner" | "outer" })
            }
          >
            <option value="outer">Measure → Quarter</option>
            <option value="inner">Quarter → Measure</option>
          </select>
        </label>
        <label>
          <input type="checkbox" checked={subtotals} onChange={(e) => setSubtotals(e.target.checked)} />{" "}
          Subtotals
        </label>
        <label>
          <input type="checkbox" checked={margin} onChange={(e) => setMargin(e.target.checked)} />{" "}
          Margin % (calculated)
        </label>
        <label>
          Conditional:{" "}
          <select value={conditional} onChange={(e) => setConditional(e.target.value as typeof conditional)}>
            <option value="dataBar">Data bars</option>
            <option value="colorScale">Color scale</option>
            <option value="none">None</option>
          </select>
        </label>
        <button
          onClick={() => {
            const blob = new Blob([exportCsv(result)], { type: "text/csv" });
            const url = URL.createObjectURL(blob);
            const a = document.createElement("a");
            a.href = url;
            a.download = "cubecat-pivot.csv";
            a.click();
            URL.revokeObjectURL(url);
          }}
        >
          Export CSV
        </button>
      </div>
      <PivotDesigner fields={table.describe()} spec={spec} onChange={setSpec} />
      <div style={{ height: 12 }} />
      <CanvasPivotGrid
        result={result}
        height={480}
        columnWidth={130}
        rowHeaderWidth={280}
        conditionalFormat={conditional === "none" ? undefined : conditional}
        numberFormat={
          showAs.startsWith("percent")
            ? new Intl.NumberFormat("en-US", { style: "percent", maximumFractionDigits: 1 })
            : undefined
        }
      />
    </div>
  );
}
