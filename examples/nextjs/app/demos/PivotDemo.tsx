"use client";

import { useEffect, useMemo, useState } from "react";
import {
  PivotEngine,
  RollupCache,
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
  // Projection pushdown demo: start from a column subset (dimensions
  // + Sales), late-fetch Profit/Units and mergeColumns() them in.
  const [projection, setProjection] = useState<"full" | "subset" | "merged">("full");
  const [rollupInfo, setRollupInfo] = useState("rollup: —");
  const rollup = useMemo(
    () => new RollupCache({ dataVersion: "demo-50k-v1", namespace: "cubecat-demo" }),
    [],
  );
  const loadedTable = useMemo(() => {
    if (projection === "full") return table;
    const subset = table
      .selectColumns(["Region", "Category", "Channel", "Quarter", "Sales"])
      .withKnownFields(table.fieldNames);
    return projection === "subset"
      ? subset
      : subset.mergeColumns(table.selectColumns(["Profit", "Units"]));
  }, [table, projection]);
  const [drill, setDrill] = useState<{ title: string; total: number; rows: Array<Record<string, unknown>> } | null>(null);
  const engine = useMemo(() => new PivotEngine(loadedTable), [loadedTable]);

  const effectiveSpec: PivotSpec = {
    ...spec,
    rows: spec.rows.filter((f) => loadedTable.isLoaded(f)),
    columns: spec.columns.filter((f) => loadedTable.isLoaded(f)),
    values: spec.values
      .filter((v) => loadedTable.isLoaded(v.field))
      .map((v) => ({ ...v, showAs })),
    ...(topN > 0 ? { topN, topNOthers: topOthers } : {}),
    ...(subtotals ? { subtotals: true } : {}),
    ...(margin && loadedTable.isLoaded("Profit")
      ? { calculatedFields: [{ name: "Margin %", expression: "Profit / Sales" }] }
      : {}),
    ...(filters.filter((f) => loadedTable.isLoaded(f.field)).length
      ? { filters: filters.filter((f) => loadedTable.isLoaded(f.field)) }
      : {}),
  };
  const result = useMemo(
    () => engine.pivot(effectiveSpec),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [engine, JSON.stringify(effectiveSpec)],
  );

  // Rollup cache: same spec again = hit (OPFS-persistent in Chrome).
  useEffect(() => {
    let live = true;
    const started = performance.now();
    void rollup.getOrCompute(effectiveSpec, () => result).then(({ cached }) => {
      if (!live) return;
      setRollupInfo(
        `rollup: ${cached ? "HIT" : "miss (stored)"} in ${(performance.now() - started).toFixed(1)} ms · ` +
          `${rollup.stats.hits} hits / ${rollup.stats.misses} misses · ` +
          (rollup.stats.persistent ? "OPFS persistent" : "memory fallback"),
      );
    });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rollup, JSON.stringify(effectiveSpec)]);

  return (
    <div>
      <p>
        50,000 sales rows in {(loadedTable.memoryBytes() / 1024).toFixed(0)} KB
        loaded ({loadedTable.fieldNames.length}/{loadedTable.knownFieldNames.length} columns)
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
      <div style={{ display: "flex", gap: 12, marginBottom: 12, flexWrap: "wrap", alignItems: "center" }}>
        <span>
          Projection:{" "}
          <button onClick={() => setProjection("subset")} disabled={projection !== "full"}>
            Load subset (5/7 cols)
          </button>{" "}
          <button onClick={() => setProjection("merged")} disabled={projection !== "subset"}>
            Late-fetch Profit+Units (?columns=Profit,Units)
          </button>{" "}
          <button onClick={() => setProjection("full")} disabled={projection === "full"}>
            Full table
          </button>
        </span>
        <span style={{ color: "#64748b" }}>{rollupInfo}</span>
      </div>
      <details style={{ marginBottom: 12 }}>
        <summary>Arrow+LZ4 vs NDJSON (measured, BFF 6,373×26, Node)</summary>
        <table style={{ borderCollapse: "collapse", fontSize: 13, marginTop: 8 }}>
          <thead>
            <tr>
              {["Format", "Bytes", "Frontend parse"].map((h) => (
                <th key={h} style={{ borderBottom: "2px solid #cbd5e1", padding: "4px 10px", textAlign: "left" }}>{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {[
              ["NDJSON", "3,896,884", "~230–300 ms"],
              ["NDJSON + gzip", "528,867", "~240–250 ms"],
              ["Arrow IPC", "1,586,040", "~6–18 ms"],
              ["Arrow IPC + LZ4_FRAME", "442,992", "~17–21 ms"],
              ["Projection 10/100 cols (100k rows, NDJSON)", "20.8 MB vs 206 MB full", "0.63 s vs 7.7 s · 5.4 MB vs 60.8 MB columnar"],
            ].map((row) => (
              <tr key={row[0]}>
                {row.map((cell) => (
                  <td key={cell} style={{ borderBottom: "1px solid #e2e8f0", padding: "4px 10px" }}>{cell}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </details>
      <PivotSlicers
        fields={[
          { name: "Channel", members: ["Online", "Retail", "Partner", "Direct"] },
          { name: "Region", members: ["North", "South", "East", "West", "Central"] },
        ]}
        filters={filters}
        onChange={setFilters}
      />
      <div style={{ height: 12 }} />
      <PivotFilterBar fields={loadedTable.describe()} filters={filters} onChange={setFilters} />
      <div style={{ height: 12 }} />
      <PivotDesigner
        fields={loadedTable.describe()}
        spec={spec}
        onChange={setSpec}
        fieldGroups={[
          { name: "Geography", fields: ["Region", "Channel"] },
          { name: "Product", fields: ["Category", "Quarter"] },
        ]}
      />
      {showPrefilter && (
        <PrefilterDialog
          fields={loadedTable.describe().map((f) => f.name)}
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
          const detail = drillThrough(loadedTable, effectiveSpec, rowKey, [], 20);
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
