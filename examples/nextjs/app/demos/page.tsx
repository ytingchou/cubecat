"use client";

import { useState } from "react";
import { SheetGrid } from "./SheetGrid";
import {
  excelDemoData,
  financialDemoData,
  inventoryDemoData,
} from "./demoData";
import { PivotDemo } from "./PivotDemo";

const TABS = [
  { id: "excel", label: "📊 Complex Excel sheet" },
  { id: "financial", label: "💰 DCF financial model" },
  { id: "inventory", label: "📦 Inventory management" },
  { id: "pivot", label: "🧊 Pivot grid (advanced)" },
] as const;

type TabId = (typeof TABS)[number]["id"];

export default function DemosPage() {
  const [tab, setTab] = useState<TabId>("excel");
  return (
    <main style={{ padding: 24, fontFamily: "system-ui", maxWidth: 1400 }}>
      <h1>CubeCat demos — complex Excel, in the browser</h1>
      <p style={{ color: "#475569" }}>
        Every sheet below is live: click a cell to see its formula in the
        formula bar, double-click to edit, and dependents recalculate.
        Also see the{" "}
        <a href="../big-data/">Oracle 100-column × 100k-row pivot demo</a>.
      </p>
      <nav style={{ display: "flex", gap: 8, flexWrap: "wrap", margin: "16px 0" }}>
        {TABS.map((item) => (
          <button
            key={item.id}
            onClick={() => setTab(item.id)}
            style={{
              padding: "8px 14px",
              borderRadius: 999,
              border: "1px solid #cbd5e1",
              background: tab === item.id ? "#1e3a5f" : "#fff",
              color: tab === item.id ? "#fff" : "#1e293b",
              cursor: "pointer",
              fontWeight: 600,
            }}
          >
            {item.label}
          </button>
        ))}
      </nav>
      {tab === "excel" && <ExcelDemo />}
      {tab === "financial" && <FinancialDemo />}
      {tab === "inventory" && <InventoryDemo />}
      {tab === "pivot" && <PivotDemo />}
    </main>
  );
}

function ExcelDemo() {
  const { data, rows } = excelDemoData();
  return (
    <section>
      <p>
        Sales workbook: revenue/profit/margin formulas, nested IF ratings,
        VLOOKUP managers, SUMIFS/COUNTIFS/INDEX+MATCH summary block (columns
        M:N). Margin cells are conditional-formatted; edit any Qty or price
        and watch totals, ratings and the reconciliation check update.
        Channel cells have data-validation dropdowns.
      </p>
      <SheetGrid
        initialData={data}
        rowCount={rows}
        columns={[
          { width: 170 }, { width: 90 }, { width: 100 }, { width: 70, format: "int" },
          { width: 100, format: "currency" }, { width: 120, format: "currency" },
          { width: 100, format: "currency" }, { width: 120, format: "currency" },
          { width: 90, format: "percent" }, { width: 120 }, { width: 140 },
          { width: 30 }, { width: 170 }, { width: 150, format: "currency" },
        ]}
        validations={Object.fromEntries(
          Array.from({ length: rows - 2 }, (_, i) => [
            `C${i + 2}`,
            ["Online", "Retail", "Partner"],
          ]),
        )}
        cellStyle={(ref, value) => {
          if (ref.startsWith("I") && typeof value === "number") {
            return {
              background:
                value >= 0.4 ? "#dcfce7" : value >= 0.3 ? "#fef9c3" : "#fee2e2",
              fontWeight: 600,
            };
          }
          if (ref.startsWith("A") && value === "TOTAL") {
            return { fontWeight: 700, background: "#e0e7ff" };
          }
          if (typeof value === "string" && value.startsWith("★")) {
            return { color: "#15803d", fontWeight: 600 };
          }
          return undefined;
        }}
      />
    </section>
  );
}

function FinancialDemo() {
  const { data, rows } = financialDemoData();
  return (
    <section>
      <p>
        Five-year DCF: change any yellow assumption (growth, WACC, terminal
        growth…) and the projection, enterprise value and implied share
        price recalculate through the formula chain.
      </p>
      <SheetGrid
        initialData={data}
        rowCount={rows}
        frozenRows={1}
        columns={[
          { width: 220 }, { width: 150, format: "number2" },
          { width: 150, format: "number2" }, { width: 150, format: "number2" },
          { width: 150, format: "number2" }, { width: 150, format: "number2" },
        ]}
        cellStyle={(ref, value) => {
          if (/^C([2-9]|1[0-2])$/.test(ref)) {
            return { background: "#fef9c3", fontWeight: 600 };
          }
          if (ref === "B27") {
            return { background: "#dcfce7", fontWeight: 800, fontSize: 16 };
          }
          if (/^A2[1-3]$/.test(ref) || /^A2[5-8]$/.test(ref)) {
            return { fontWeight: 700 };
          }
          if (typeof value === "number" && value < 0) return { color: "#dc2626" };
          return undefined;
        }}
      />
    </section>
  );
}

function InventoryDemo() {
  const { data, rows } = inventoryDemoData();
  return (
    <section>
      <p>
        60 SKUs with reorder logic: status is a nested IF formula, stock
        value and days-cover compute per row, low stock is
        conditional-formatted. Edit On Hand and status flips live.
      </p>
      <SheetGrid
        initialData={data}
        rowCount={rows}
        columns={[
          { width: 110 }, { width: 110 }, { width: 120 }, { width: 110 },
          { width: 90, format: "int" }, { width: 120, format: "int" },
          { width: 100, format: "currency" }, { width: 120, format: "currency" },
          { width: 100, format: "int" }, { width: 150 },
        ]}
        cellStyle={(ref, value, sheet) => {
          if (ref.startsWith("J")) {
            if (value === "⛔ Out of stock") return { background: "#fee2e2", fontWeight: 700 };
            if (value === "⚠ Reorder") return { background: "#fef9c3", fontWeight: 600 };
            if (value === "✓ OK") return { color: "#15803d" };
          }
          if (ref.startsWith("E") && typeof value === "number") {
            const reorder = sheet.value(`F${ref.slice(1)}`);
            if (typeof reorder === "number" && value < reorder) {
              return { background: "#fee2e2", fontWeight: 700 };
            }
            // Data bar via background gradient proportion.
            const pct = Math.min(100, (value / 500) * 100);
            return {
              background: `linear-gradient(to right, #bfdbfe ${pct}%, transparent ${pct}%)`,
            };
          }
          return undefined;
        }}
      />
    </section>
  );
}
