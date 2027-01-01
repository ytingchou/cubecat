"use client";

import { useEffect, useMemo, useState } from "react";
import {
  pivot,
  type ColumnarTable,
  type PivotSpec,
} from "@cubecat/core";
import { CanvasPivotGrid, PivotDesigner } from "@cubecat/next";
import "@cubecat/react/styles.css";
import { generateOracleTable, ORACLE_FIELDS } from "./oracleData";

/**
 * Big-data demo: simulated Oracle extract, 100 columns × 100,000 rows
 * (10M cells) — text dimensions, NUMBER(20) IDs beyond 2^53, and
 * NUMBER(20,6) pricing/cost as exact decimals.
 *
 * Default pivot is the classic double header: first row Price | Cost,
 * second row 202501…202612 under each (valuesPosition: "outer").
 */
export default function BigDataPage() {
  const [table, setTable] = useState<ColumnarTable | null>(null);
  const [stats, setStats] = useState<{
    generateMs: number;
    estimatedRowObjectBytes: number;
  } | null>(null);
  const [progress, setProgress] = useState(0);
  const [rows, setRows] = useState(100_000);
  const [spec, setSpec] = useState<PivotSpec>({
    version: 1,
    rows: ["REGION", "PRODUCT_LINE"],
    columns: ["TXN_MONTH"],
    values: [
      { field: "PRICE", agg: "sum", alias: "Price" },
      { field: "COST", agg: "sum", alias: "Cost" },
    ],
    valuesPosition: "outer",
  });

  const load = async (rowCount: number) => {
    setTable(null);
    setProgress(0);
    const result = await generateOracleTable(rowCount, setProgress);
    setTable(result.table);
    setStats({
      generateMs: result.generateMs,
      estimatedRowObjectBytes: result.estimatedRowObjectBytes,
    });
  };

  useEffect(() => {
    void load(100_000);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const result = useMemo(
    () => (table ? pivot(table, spec) : null),
    [table, spec],
  );

  const heapMb =
    typeof performance !== "undefined" &&
    "memory" in performance &&
    performance.memory
      ? (performance.memory as { usedJSHeapSize: number }).usedJSHeapSize /
        1024 /
        1024
      : null;

  return (
    <main style={{ padding: 24, fontFamily: "system-ui", maxWidth: 1400 }}>
      <h1>CubeCat big-data demo — Oracle extract, 100 columns</h1>
      <p>
        Simulated Oracle table: 24 text dimensions + TXN_MONTH + 35 integer
        fields + 40 pricing/cost <code>NUMBER(20,6)</code> columns;{" "}
        <code>ORDER_ID</code> is <code>NUMBER(20)</code> beyond 2^53.
        Price/Cost sums are exact decimals, not Float64.
      </p>
      <p>
        <label>
          Rows:{" "}
          <select
            value={rows}
            onChange={(e) => {
              const next = Number(e.target.value);
              setRows(next);
              void load(next);
            }}
          >
            <option value={100_000}>100,000</option>
            <option value={300_000}>300,000</option>
            <option value={1_000_000}>1,000,000</option>
          </select>
        </label>{" "}
        <label>
          Header:{" "}
          <select
            value={spec.valuesPosition ?? "inner"}
            onChange={(e) =>
              setSpec({
                ...spec,
                valuesPosition: e.target.value as "inner" | "outer",
              })
            }
          >
            <option value="outer">Price | Cost → months (double header)</option>
            <option value="inner">Months → Price/Cost</option>
          </select>
        </label>
      </p>

      {!table && (
        <p>
          Generating {rows.toLocaleString()} rows × {ORACLE_FIELDS.length}{" "}
          columns… {progress.toLocaleString()} / {rows.toLocaleString()}
        </p>
      )}

      {table && stats && result && (
        <>
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit,minmax(180px,1fr))",
              gap: 12,
              margin: "16px 0",
            }}
          >
            <Stat label="Source cells" value={`${(table.rowCount * ORACLE_FIELDS.length / 1e6).toFixed(1)}M`} />
            <Stat label="Generate + encode" value={`${stats.generateMs.toFixed(0)} ms`} />
            <Stat
              label="Columnar memory"
              value={`${(table.memoryBytes() / 1024 / 1024).toFixed(1)} MB`}
            />
            <Stat
              label="As row objects (est.)"
              value={`${(stats.estimatedRowObjectBytes / 1024 / 1024).toFixed(0)} MB`}
            />
            <Stat label="Pivot compute" value={`${result.stats.computeMs.toFixed(1)} ms`} />
            <Stat
              label="Result"
              value={`${result.rowCount} × ${result.columnCount}`}
            />
            {heapMb !== null && (
              <Stat label="JS heap (Chrome)" value={`${heapMb.toFixed(0)} MB`} />
            )}
          </div>
          <PivotDesigner
            fields={table.describe()}
            spec={spec}
            onChange={setSpec}
          />
          <div style={{ height: 16 }} />
          <CanvasPivotGrid
            result={result}
            height={560}
            columnWidth={150}
            rowHeaderWidth={260}
          />
          <p style={{ color: "#64748b" }}>
            Scroll, drag fields, arrow-key around, Ctrl+C copies TSV.
            Canvas paints only the viewport — DOM node count is O(1) in
            the data, so the tab stays smooth instead of crashing.
          </p>
        </>
      )}
    </main>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div
      style={{
        border: "1px solid #d9dee7",
        borderRadius: 10,
        padding: "10px 14px",
        background: "#f8fafc",
      }}
    >
      <div style={{ fontSize: 12, color: "#64748b" }}>{label}</div>
      <div style={{ fontSize: 22, fontWeight: 700 }}>{value}</div>
    </div>
  );
}
