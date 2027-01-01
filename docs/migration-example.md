# 遷移範例：銷售彙總 PivotGrid（DFM → PivotSpec → React）

一個完整的對照範例：Delphi XE 的 `TcxDBPivotGrid` 銷售彙總畫面，
逐項轉成 CubeCat PivotSpec，再接上 React 元件。概念對照表見
[migration-delphi-devexpress.md](migration-delphi-devexpress.md)。

情境：業務主管看「區域 × 產品線」列、「訂單月份」欄，值是
銷售額與成本（Oracle `NUMBER(20,6)`），雙列 header
（Measure → Month，DevExpress 式），含群組小計與毛利率
calculated field，只看已出貨訂單。

---

## 1. 原始 Delphi DFM（虛構但寫實）

```pascal
object frmSalesPivot: TfrmSalesPivot
  Caption = 'Sales Summary'
  object pgSales: TcxDBPivotGrid
    DataSource = dsOrderLines
    OptionsView.ColumnGrandTotal = True
    OptionsView.RowGrandTotal = True
    object pgSalesRegion: TcxDBPivotGridField
      Area = faRow
      AreaIndex = 0
      Caption = 'Region'
      DataBinding.FieldName = 'REGION'
    end
    object pgSalesProductLine: TcxDBPivotGridField
      Area = faRow
      AreaIndex = 1
      Caption = 'Product Line'
      DataBinding.FieldName = 'PRODUCT_LINE'
    end
    object pgSalesOrderDate: TcxDBPivotGridField
      Area = faColumn
      AreaIndex = 0
      Caption = 'Order Month'
      DataBinding.FieldName = 'ORDER_DATE'
      GroupInterval = giDateMonth
    end
    object pgSalesStatus: TcxDBPivotGridField
      Area = faFilter
      AreaIndex = 0
      Caption = 'Status'
      DataBinding.FieldName = 'STATUS'
      // Filter 條件：STATUS = 'SHIPPED'（在程式碼中設定）
    end
    object pgSalesPrice: TcxDBPivotGridField
      Area = faData
      AreaIndex = 0
      Caption = 'Price'
      DataBinding.FieldName = 'PRICE'
      SummaryType = stSum
    end
    object pgSalesCost: TcxDBPivotGridField
      Area = faData
      AreaIndex = 1
      Caption = 'Cost'
      DataBinding.FieldName = 'COST'
      SummaryType = stSum
    end
  end
end
```

另外兩個設定不在 DFM 宣告裡（寫在 Pascal 程式碼），轉換時要一併
盤點：

- 群組小計開啟（Region 層 subtotal）。
- 毛利率 calculated field：`(Price - Cost) / Price`。

## 2. 對應的 PivotSpec JSON

逐項對應（對照表編號見遷移指南第 1 節）：

- `faRow` 依 `AreaIndex` → `rows`（1.1）
- `GroupInterval = giDateMonth` → `groups` 虛擬維度 `OrderMonth`，
  放進 `columns`（1.3）
- `faFilter` + 條件 → `filters`（1.6）
- `faData` + `stSum` + `Caption` → `values[].agg/alias`（1.2）
- DevExpress 雙列 header → `valuesPosition: "outer"`（1.1）
- Grand totals → `totals`；Region 小計 → `subtotals`（1.4）
- 毛利率 → `calculatedFields`（1.7）

```json
{
  "version": 1,
  "rows": ["REGION", "PRODUCT_LINE"],
  "columns": ["OrderMonth"],
  "groups": [
    { "field": "ORDER_DATE", "as": "OrderMonth", "kind": "date-month" }
  ],
  "filters": [
    { "field": "STATUS", "op": "eq", "value": "SHIPPED" }
  ],
  "values": [
    { "field": "PRICE", "agg": "sum", "alias": "Price" },
    { "field": "COST", "agg": "sum", "alias": "Cost" }
  ],
  "valuesPosition": "outer",
  "subtotals": true,
  "totals": { "rowGrandTotal": true, "columnGrandTotal": true },
  "calculatedFields": [
    { "name": "Margin %", "expression": "(Price - Cost) / Price" }
  ]
}
```

注意 `ORDER_DATE` 可以是 ISO 日期（`2026-01-15`）或 Oracle
月份鍵（`202601`），`date-month` 兩種都吃。

## 3. React 使用碼

資料從後端 bulk extract 串流進來（NDJSON，decimal 為字串），
宣告 `NUMBER(20,6)` 保精度；spec 放 `useState`，
`PivotDesigner` 讓使用者拖拉（原畫面若不允許拖拉，拿掉
designer 即可，spec 當常數）。

```tsx
"use client";
import { useEffect, useMemo, useState } from "react";
import {
  PivotEngine,
  tableFromJsonStream,
  validatePivotSpec,
  type ColumnarTable,
  type PivotSpec,
} from "@cubecat/core";
import { CanvasPivotGrid, PivotDesigner } from "@cubecat/next";
import "@cubecat/react/styles.css";

const initialSpec: PivotSpec = {
  version: 1,
  rows: ["REGION", "PRODUCT_LINE"],
  columns: ["OrderMonth"],
  groups: [
    { field: "ORDER_DATE", as: "OrderMonth", kind: "date-month" },
  ],
  filters: [{ field: "STATUS", op: "eq", value: "SHIPPED" }],
  values: [
    { field: "PRICE", agg: "sum", alias: "Price" },
    { field: "COST", agg: "sum", alias: "Cost" },
  ],
  valuesPosition: "outer",
  subtotals: true,
  totals: { rowGrandTotal: true, columnGrandTotal: true },
  calculatedFields: [
    { name: "Margin %", expression: "(Price - Cost) / Price" },
  ],
};

export default function SalesPivotPage() {
  const [table, setTable] = useState<ColumnarTable | null>(null);
  const [spec, setSpec] = useState<PivotSpec>(initialSpec);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      // 後端 async job 完成後串流 NDJSON 結果（見 examples/spring-boot
      // 與 /async-job demo）；這裡簡化為直接 fetch 結果串流。
      const response = await fetch("/api/queries/extract/result");
      if (!response.body) return;
      const loaded = await tableFromJsonStream(
        response.body as unknown as AsyncIterable<Uint8Array>,
        {
          fieldTypes: {
            PRICE: { type: "decimal", precision: 20, scale: 6 },
            COST: { type: "decimal", precision: 20, scale: 6 },
          },
        },
      );
      if (!cancelled) setTable(loaded);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // PivotEngine：改 showAs/排序/subtotal/calculated 時重用彙總結果。
  const engine = useMemo(
    () => (table ? new PivotEngine(table) : null),
    [table],
  );
  const diagnostics = useMemo(
    () => (table ? validatePivotSpec(spec, table) : []),
    [spec, table],
  );
  const result = useMemo(
    () => (engine && diagnostics.length === 0 ? engine.pivot(spec) : null),
    [engine, spec, diagnostics],
  );

  if (!table) return <p>Loading extract…</p>;
  return (
    <>
      <PivotDesigner fields={table.describe()} spec={spec} onChange={setSpec} />
      {diagnostics.map((d) => (
        <p key={d.code + d.path} role="alert">
          {d.code}: {d.message}
          {d.hint ? ` — ${d.hint}` : ""}
        </p>
      ))}
      {result && (
        <CanvasPivotGrid
          result={result}
          height={560}
          columnWidth={150}
          rowHeaderWidth={280}
          conditionalFormat="dataBar"
        />
      )}
    </>
  );
}
```

## 4. 預期結果形狀

```
                    Price                    Cost                   Margin %
              2026-01   2026-02   Total   2026-01  ...   Total   2026-01  ...
North / A       ...       ...       ...     ...           ...     ...
North / B       ...       ...       ...     ...           ...     ...
North Subtotal  ...       ...       ...     ...           ...     ...
South / A       ...       ...       ...     ...           ...     ...
South Subtotal  ...       ...       ...     ...           ...     ...
Grand Total     ...       ...       ...     ...           ...     ...
```

- `Price` / `Cost` 欄的精確值在 `result.exactText`
  （BigInt 精確加總），renderer 優先顯示精確文字。
- `Margin %` 是彙總後計算：每個 cell 用該 cell 的
  Price/Cost 總和算，不是列毛利率平均（指南 1.7）。
- 小計列 `result.rowKinds[i] === "subtotal"`，
  總計列 `"grandTotal"`。

## 5. 驗證這個畫面轉對了

照指南 4.3 的 end-to-end 策略：同一份 extract 餵 Delphi 原程式
匯出 golden CSV，CubeCat 端 `exportCsv(result)` 逐格比對
（decimal 用 `exactText`、空白與 `NaN` 等價）。這個畫面至少
涵蓋三組：原始 layout、收合 North 群組
（`collapsedGroups: ["North"]`）、Price 改
`showAs: "percentOfGrandTotal"` 並列一筆。
