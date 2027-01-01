"use client";

import { useMemo, useState } from "react";
import {
  PivotEngine,
  TableBuilder,
  drillThrough,
  exportCsv,
  exportXlsx,
  type FilterSpec,
  type PivotSpec,
  type ShowAs,
} from "@cubecat/core";
import { CanvasPivotGrid, PivotChart, PivotDesigner, PivotFilterBar, PivotGrid, PivotSlicers, PrefilterDialog } from "@cubecat/next";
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
  const [conditional, setConditional] = useState<"dataBar" | "colorScale" | "iconSet" | "none">("dataBar");
  const [renderer, setRenderer] = useState<"canvas" | "dom">("canvas");
  const [showChart, setShowChart] = useState(false);
  const [showPrefilter, setShowPrefilter] = useState(false);
  const [topOthers, setTopOthers] = useState(true);
  const [filters, setFilters] = useState<FilterSpec[]>([]);
  const [drill, setDrill] = useState<{ title: string; total: number; rows: Array<Record<string, unknown>> } | null>(null);
  const engine = useMemo(() => new PivotEngine(table), [table]);

  const effectiveSpec: PivotSpec = {
    ...spec,
    values: spec.values.map((v) => ({ ...v, showAs })),
    ...(topN > 0 ? { topN, topNOthers: topOthers } : {}),
    ...(subtotals ? { subtotals: true } : {}),
    ...(margin
      ? { calculatedFields: [{ name: "Margin %", expression: "Profit / Sales" }] }
      : {}),
    ...(filters.length ? { filters } : {}),
  };
  const result = useMemo(
    () => engine.pivot(effectiveSpec),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [engine, JSON.stringify(effectiveSpec)],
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
            <option value="percentOfParentRowTotal">% of parent row</option>
            <option value="index">Index</option>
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
            <option value="iconSet">KPI icons</option>
            <option value="none">None</option>
          </select>
        </label>
        <label>
          Renderer:{" "}
          <select value={renderer} onChange={(e) => setRenderer(e.target.value as typeof renderer)}>
            <option value="canvas">Canvas</option>
            <option value="dom">DOM (header sort/filter + editing)</option>
          </select>
        </label>
        <label>
          <input type="checkbox" checked={showChart} onChange={(e) => setShowChart(e.target.checked)} />{" "}
          Chart
        </label>
        <label>
          <input type="checkbox" checked={topOthers} onChange={(e) => setTopOthers(e.target.checked)} />{" "}
          Top N Others
        </label>
        <button onClick={() => setShowPrefilter(true)}>Prefilter…</button>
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
        <button
          onClick={() => {
            const blob = new Blob([exportXlsx(result) as BlobPart], {
              type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            });
            const url = URL.createObjectURL(blob);
            const a = document.createElement("a");
            a.href = url;
            a.download = "cubecat-pivot.xlsx";
            a.click();
            URL.revokeObjectURL(url);
          }}
        >
          Export XLSX
        </button>
        <span style={{ color: "#64748b" }}>
          engine: {engine.stats.fullComputes} full computes,{" "}
          {engine.stats.cacheHits} cache hits · double-click a cell to drill through
        </span>
      </div>
      <PivotSlicers
        fields={[
          { name: "Channel", members: ["Online", "Retail", "Partner", "Direct"] },
          { name: "Region", members: ["North", "South", "East", "West", "Central"] },
        ]}
        filters={filters}
        onChange={setFilters}
      />
      <div style={{ height: 12 }} />
      <PivotFilterBar fields={table.describe()} filters={filters} onChange={setFilters} />
      <div style={{ height: 12 }} />
      <PivotDesigner
        fields={table.describe()}
        spec={spec}
        onChange={setSpec}
        fieldGroups={[
          { name: "Geography", fields: ["Region", "Channel"] },
          { name: "Product", fields: ["Category", "Quarter"] },
        ]}
      />
      {showPrefilter && (
        <PrefilterDialog
          fields={table.describe().map((f) => f.name)}
          filters={filters}
          onChange={setFilters}
          onClose={() => setShowPrefilter(false)}
        />
      )}
      {showChart && <PivotChart result={result} type="bar" />}
      <div style={{ height: 12 }} />
      {renderer === "dom" ? (
        <PivotGrid
          result={result}
          height={480}
          columnWidth={130}
          rowHeaderWidth={280}
          conditionalFormat={
            conditional === "dataBar" || conditional === "colorScale"
              ? conditional
              : undefined
          }
          onSpecChange={(next) => {
            setSpec(next);
            if (next.filters) setFilters(next.filters);
          }}
          cellEditor={{ type: "number", min: 0 }}
          onCellEdit={() => false}
        />
      ) : (
      <CanvasPivotGrid
        result={result}
        height={480}
        columnWidth={130}
        rowHeaderWidth={280}
        conditionalFormat={conditional === "none" ? undefined : conditional}
        onDrillThrough={(row, column) => {
          const rowKey = result.rowKeys[row] ?? [];
          const detail = drillThrough(table, effectiveSpec, rowKey, [], 20);
          setDrill({
            title: rowKey.filter(Boolean).join(" / "),
            total: detail.total,
            rows: detail.rows as Array<Record<string, unknown>>,
          });
          void column;
        }}
        numberFormat={
          showAs.startsWith("percent")
            ? new Intl.NumberFormat("en-US", { style: "percent", maximumFractionDigits: 1 })
            : undefined
        }
      />
      )}
      {drill && (
        <div
          style={{
            position: "fixed", inset: 0, background: "rgba(15,23,42,0.45)",
            display: "flex", alignItems: "center", justifyContent: "center", zIndex: 50,
          }}
          onClick={() => setDrill(null)}
        >
          <div
            style={{ background: "#fff", borderRadius: 12, padding: 20, maxWidth: 900, maxHeight: "80vh", overflow: "auto" }}
            onClick={(e) => e.stopPropagation()}
          >
            <h3 style={{ marginTop: 0 }}>
              Drill-through: {drill.title} — {drill.total.toLocaleString()} source rows
            </h3>
            <table style={{ borderCollapse: "collapse", fontSize: 13 }}>
              <thead>
                <tr>
                  {Object.keys(drill.rows[0] ?? {}).map((key) => (
                    <th key={key} style={{ borderBottom: "2px solid #cbd5e1", padding: "4px 10px", textAlign: "left" }}>{key}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {drill.rows.map((row, i) => (
                  <tr key={i}>
                    {Object.values(row).map((value, j) => (
                      <td key={j} style={{ borderBottom: "1px solid #e2e8f0", padding: "4px 10px" }}>{String(value ?? "")}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
            <p style={{ color: "#64748b" }}>Showing first {drill.rows.length} of {drill.total.toLocaleString()}.</p>
            <button onClick={() => setDrill(null)}>Close</button>
          </div>
        </div>
      )}
    </div>
  );
}
