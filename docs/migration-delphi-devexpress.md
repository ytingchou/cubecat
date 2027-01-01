# Delphi / DevExpress VCL PivotGrid → CubeCat 遷移指南

把 Delphi XE 時代的 `TcxDBPivotGrid`（DevExpress VCL ExpressPivotGrid）
搬到瀏覽器時，你不需要把整套元件行為重新發明一次。CubeCat 的設計起點
就是這個場景：**PivotSpec 是宣告式、JSON 可序列化、版本化的規格**，
DevExpress 在 DFM 裡宣告的 Fields / Areas / SummaryType，幾乎可以逐項
機械式對應到 PivotSpec，再由 `@cubecat/react` / `@cubecat/next` 渲染。

本指南包含：

1. 核心概念對照表（Areas、SummaryType、GroupInterval、Totals、
   ShowAs、Top N、Calculated fields、篩選與排序）
2. 資料層對應（TDataSet / Oracle → columnar ingest，含
   `NUMBER(20)` / `NUMBER(20,6)` 精確 decimal）
3. 未支援項目與替代方案（CustomTotals、OLAP mode 等，誠實標示）
4. Pythia 整合：轉換器如何從 DFM 產生 PivotSpec、第三方元件推斷、
   end-to-end 測試策略
5. 誠實缺口清單與 workaround

完整範例（DFM → PivotSpec JSON → React）見
[migration-example.md](migration-example.md)。

> 版本提醒：DevExpress VCL 各版屬性名稱略有差異（例如 Show Values As
> 相關設定在不同版號位置不同）。下表以常見的 `TcxDBPivotGridField`
> 屬性為準；轉換器實作時請以你專案實際的 DevExpress 版號文件核對。

---

## 1. 核心概念對照

### 1.1 Fields 與 Areas → rows / columns / filters / values

DevExpress 用一個 Fields collection，每個 field 有 `Area`
（`faRow` / `faColumn` / `faFilter` / `faData`）與 `AreaIndex`
決定順序。CubeCat 把四個 area 拆成四個陣列，陣列順序即
`AreaIndex` 順序：

| DevExpress | CubeCat PivotSpec |
|---|---|
| `Field.Area = faRow`，依 `AreaIndex` 排序 | `rows: string[]` |
| `Field.Area = faColumn` | `columns: string[]` |
| `Field.Area = faFilter` + 篩選條件 | `filters: FilterSpec[]` |
| `Field.Area = faData` | `values: MeasureSpec[]` |
| `Field.Caption` | `values[].alias`（維度欄位名稱即欄位名） |
| `Field.DataBinding.FieldName` | 欄位名稱字串（`rows`/`columns`/`values[].field`） |
| `Field.Visible = False` | 不放入 spec（或放入 `filters` 只篩選不顯示） |
| Measure 在 column header 的位置（DevExpress 雙列 header：Measure → Month） | `valuesPosition: "outer"`；Excel 式 Month → Measure 用 `"inner"`（預設） |

差異要注意：

- **Measure 放進 rows**（DevExpress 允許 data field 拖到 row area）：
  CubeCat 目前 measure 固定在 column header 階層（inner/outer 兩種），
  不支援 measure-in-rows。Workaround 見第 5 節。
- **同欄位出現多次**（例如同一欄位同時當 row 維度又當 data 平均）：
  CubeCat 允許——`rows` 放欄位名、`values` 再放一筆同欄位 measure。
  但同一欄位用不同 GroupInterval 出現兩次（例如 OrderDate 按年又按月）
  要用 `groups` 的 `as` 給不同虛擬名稱（見 1.3）。

### 1.2 SummaryType → values[].agg

| DevExpress `SummaryType` | CubeCat `agg` |
|---|---|
| `stSum` | `"sum"` |
| `stCount` | `"count"` |
| `stAverage` | `"avg"` |
| `stMin` | `"min"` |
| `stMax` | `"max"` |
| `stStdDev` / `stStdDevP` | `"stddev"`（母體/樣本差異見下） |
| `stVariance` / `stVarianceP` | `"variance"`（同上） |
| （無對應，Excel Data Model 有） | `"countDistinct"`、`"median"`、`"first"`、`"last"` |

注意：

- 行數計數（DevExpress 對任意欄位 `stCount`）在 CubeCat 用
  `{ field: "*", agg: "count" }`。
- `stStdDev`（樣本）與 `stStdDevP`（母體）的區別，CubeCat 目前
  只有單一 `"stddev"` / `"variance"`，轉換時請先確認你舊報表用的是
  哪一種，並在 end-to-end 比對（第 4.3 節）中驗證數值；若不一致，
  這是已知的語意缺口，不要默默接受。
- 數字格式：DevExpress field 的 `Properties.DisplayFormat` 對應
  `values[].format`，內容是 JSON 可序列化的
  `Intl.NumberFormatOptions`（例如
  `{ style: "currency", currency: "TWD", maximumFractionDigits: 0 }`）。

### 1.3 GroupInterval → groups

DevExpress 在 field 上設 `GroupInterval` 把日期/數字分組。
CubeCat 用 spec 層級的虛擬維度 `groups`，以 `as` 命名後放進
`rows` / `columns`：

| DevExpress | CubeCat |
|---|---|
| `GroupInterval = giDateMonth` | `{ field, as: "OrderMonth", kind: "date-month" }` |
| `GroupInterval = giDateYear` | `{ field, as: "OrderYear", kind: "date-year" }` |
| `GroupInterval = giNumericRange` + `GroupIntervalRange = N` | `{ field, as: "PriceBand", kind: "number-bin", binSize: N }` |
| `giDateDay` / `giDateWeek` / `giDateQuarter` / `giAlphabetical` | ❌ 未支援，見第 5 節 workaround（後端先算好欄位） |

日期輸入格式：`date-month` / `date-year` 接受 ISO 日期
（`2026-01-15`）與 Oracle 月份鍵（`202601`）兩種——後者正是
Oracle `TO_CHAR(d, 'YYYYMM')` 的常見輸出，不必先轉格式。

### 1.4 Totals / Subtotals / GrandTotals → subtotals / totals

| DevExpress | CubeCat |
|---|---|
| Grand total 列（column grand total） | `totals.columnGrandTotal`（預設開） |
| Grand total 欄（row grand total） | `totals.rowGrandTotal`（預設開） |
| Subtotal（群組小計列） | `subtotals: true`（`"bottom"` 預設）或 `"top"` |
| Outline 收合群組 | `collapsedGroups: string[]`（第一維度成員標籤，隱含 subtotals） |
| 每層都顯示 subtotal | ⚠️ 目前只支援第一個 row 維度的 subtotal，見第 5 節 |
| `CustomTotals`（自訂小計彙總方式） | ❌ 未支援，見第 3 節 |

結果列的種類在 `PivotResult.rowKinds`
（`"data" | "subtotal" | "grandTotal"`），renderer 已依此上粗體/底色；
自訂渲染時用它區分，不要用標籤文字猜。

### 1.5 ShowAs（Show Values As）→ showAs

| DevExpress / Excel | CubeCat `showAs` |
|---|---|
| （原始值） | `"value"`（預設） |
| % of Grand Total | `"percentOfGrandTotal"` |
| % of Row Total | `"percentOfRowTotal"` |
| % of Column Total | `"percentOfColumnTotal"` |
| Running Total（向下/向右） | `"runningTotalDown"` / `"runningTotalAcross"` |
| Difference From Previous（列） | `"differenceFromPreviousRow"` |
| % Difference From Previous（列） | `"percentDifferenceFromPreviousRow"` |
| Rank（欄內/列內） | `"rankInColumn"` / `"rankInRow"` |
| % of Parent Row/Column Total、Index | ❌ 未支援，見第 5 節 |

CubeCat 的 show-as 是 post-aggregation 運算子：同一個 measure 可以
在 spec 裡放兩筆（一筆原始值、一筆百分比），這正是 Excel/DevExpress
使用者常見的「金額 + 占比並列」排版，轉換時直接展開成兩筆
`values` 即可。

### 1.6 Top N、排序、篩選

| DevExpress | CubeCat |
|---|---|
| Top N（依 measure 取前 N 個 row 群組） | `topN: number`（依第一個 measure） |
| 依維度成員排序 | `rowSort: { by: "key", direction }` / `columnSort` |
| 依 measure 值排序 | `rowSort: { by: "<measure alias>", direction }` |
| Field filter（等於/包含/範圍…） | `filters: [{ field, op, value }]`，`op` 有 `eq`、`neq`、`in`、`notIn`、`gt`、`gte`、`lt`、`lte`、`between`、`isNull`、`isNotNull`、`contains`、`startsWith` |
| Filter area 拖放 UI | `PivotFilterBar` 元件（`@cubecat/react`） |
| Slicer / Timeline | ❌ 無專用元件；用 `PivotFilterBar` 或自製控制項寫回 `filters` |

注意：`topN` 目前只作用在 row 群組且依第一個 measure；
DevExpress 的「每個父群組內 Top N」未支援（第 5 節）。

### 1.7 Calculated fields → calculatedFields

DevExpress 的 calculated field / 自訂表達式欄位，對應：

```json
"calculatedFields": [
  { "name": "Margin %", "expression": "(Price - Cost) / Price" }
]
```

- 表達式引用的是 **measure alias**（不是原始欄位），支援
  `+ - * /` 與括號，alias 以最長優先比對，含空格的 alias 不需跳脫。
- 語意是「先彙總、後計算」（per-cell 用彙總後的值算），與 Excel
  calculated field 的列層級計算不同——這通常正是財務報表要的
  （毛利率 = 總毛利 / 總營收，而不是每列毛利率的平均）。
  轉換前先確認舊 Delphi 報表的計算時機，兩者結果會不同。
- 不支援函數呼叫（`IF(...)`、`ROUND(...)` 等）與引用原始欄位；
  需要時在後端 extract 先算好欄位，或拆成多個 measure 再組合。

### 1.8 互動與輸出

| DevExpress | CubeCat |
|---|---|
| 拖拉欄位 designer（Customization Form） | `PivotDesigner`（`@cubecat/react` / `@cubecat/next`） |
| 雙擊 cell drill-down 明細 | `PivotGrid` / `CanvasPivotGrid` 的 `onDrillThrough(row, column)` + core `drillThrough(table, spec, rowKey, columnKey, limit)` |
| 匯出 Excel / CSV | core `exportXlsx(result)`、`exportCsv(result)`、`exportTsv(result)`（TSV 貼回 Excel 即儲存格） |
| 條件格式 / data bars | renderer prop `conditionalFormat: "dataBar" \| "colorScale"` |
| Cell 編輯 | `onCellEdit(row, column, value)`——host 決定 write-back / delta / 否決語意（pivot cell 是彙總值，沒有自動回寫） |
| 列印版面 | ❌ 未支援，用瀏覽器列印或匯出 xlsx 後處理 |

---

## 2. 資料層對應

DevExpress 綁 `TDataSet`（BDE/ADO/FireDAC 查詢結果）。Web 版的對應
不是「把 DataSet 搬到瀏覽器」，而是 **bulk extract → columnar**：

- 後端（例如 Spring Boot 直連 Oracle）執行複雜 SQL，一次串流回傳
  整份結果（NDJSON 或 JSON array，gzip），前端用
  `tableFromJsonStream` / `tableFromJsonResponse` 串流解析進
  columnar table——不經過 row objects，峰值記憶體約等於 columnar
  結果加一個 chunk。CSV 用 `parseCsvStream`，Arrow 用
  `@cubecat/arrow`。架構決策見
  [ADR-0003](adr/0003-backend-bulk-extract.md) 與
  [backend-spring-boot.md](backend-spring-boot.md)，
  可跑範例在 `examples/spring-boot`。
- **Oracle `NUMBER(20)` / `NUMBER(20,6)`**：宣告
  `fieldTypes: { PRICE: { type: "decimal", precision: 20, scale: 6 } }`，
  CubeCat 以 scaled decimal128 儲存、`sum` 用 BigInt 精確加總，
  `PivotResult.exactText` 給每格精確文字，Float64 不碰錢。
  後端務必把 decimal 序列化為 JSON **字串**（Spring Boot 用
  `BigDecimal` 轉字串），不要用 `doubleValue()`，否則精度在離開
  後端前就已經遺失。
- 查詢很貴（複雜 CTE+join、分鐘級、無分頁）時，用 async job +
  參數 hash 快取 + OPFS 前端快取，拖拉維度永遠只做本地 pivot、
  不重查後端。範例頁：`examples/nextjs` 的 `/async-job`。
- 計算位置：`pivot(table, spec)` 同步即可；只改 showAs/排序/
  subtotal/calculated 等後處理時用 `PivotEngine` 重用彙總結果
  （incremental）；大資料可放 Worker（`@cubecat/core/worker`），
  繪製可用 `CanvasPivotGrid` 或 `WorkerCanvasPivotGrid`
  （OffscreenCanvas）。

---

## 3. 未支援項目與替代方案（誠實標示）

| DevExpress 功能 | 狀態 | 替代方案 |
|---|---|---|
| `CustomTotals`（小計用不同彙總，如小計顯示平均而非加總） | ❌ | 把該彙總做成獨立 measure 並列；或後端 extract 預算 |
| OLAP mode（連 SSAS cube、MDX、KPI、named sets） | ❌ | CubeCat 是本地 columnar 引擎，不是 OLAP client；改走 bulk extract 把 cube 結果或明細拉下來本地 pivot |
| Server mode / 大資料伺服器端彙總 | ⚠️ 概念不同 | CubeCat 是「整份 extract 下來本地算」；資料量超過瀏覽器可負荷時，在 Oracle 端先 `GROUP BY` 縮小 extract（見 ADR-0003 的 aggregation pushdown 取捨） |
| Measure 放 row area / 多個 data area | ❌ | measure 固定 column 階層（inner/outer）；需要轉置時交換 rows/columns |
| 每層 subtotal、父群組內 Top N、% of Parent | ❌ | 目前 subtotal 只做第一維度；其餘用 calculatedFields 近似或後端預算 |
| Field 的 `GroupInterval` 日/週/季/字母分組 | ❌ | 後端 extract 先算好分組欄位（例如 `TXN_WEEK`、`TXN_QUARTER`），前端當一般維度用 |
| 自訂彙總函數（`OnCalculateCustomSummary`） | ❌ | 先用 11 種內建 aggregator + calculatedFields 組合；真的需要時提 issue，這是 kernel 擴充點 |
| 儲存/還原 layout（`StoreToStream` 等） | ✅ 等價 | PivotSpec 本身就是 JSON，直接存 DB / localStorage / URL；`validatePivotSpec(spec, table)` 回傳穩定診斷碼（`CC0xx`）+ hint，舊 layout 失效時可自動修復或提示 |
| 列印、圖表連動 | ❌ | 匯出 xlsx 列印；圖表用 `PivotResult.cells` 自行餵圖表庫 |

---

## 4. Pythia 整合

Pythia 的目標是把 Delphi XE（Pascal + DFM）轉成 React/Next.js +
Python/Spring Boot。PivotGrid 是其中最適合「宣告式轉換」的元件：
DFM 裡的 field 設定本來就是宣告，轉換器的工作是把它翻譯成
PivotSpec，而不是產生一堆命令式 UI 程式碼。

### 4.1 轉換器如何從 DFM 產生 PivotSpec

1. **解析 DFM**：找出 `TcxDBPivotGrid` 物件與其 Fields collection，
   每個 field 讀 `DataBinding.FieldName`、`Caption`、`Area`、
   `AreaIndex`、`SummaryType`、`GroupInterval`、
   `GroupIntervalRange`、`Visible` 與篩選相關屬性。
2. **逐項對應**（第 1 節表格）：`faRow` 依 `AreaIndex` 排序 →
   `rows`；`faData` → `values`（`SummaryType` → `agg`、
   `Caption` → `alias`）；`GroupInterval` → `groups` 虛擬維度；
   GrandTotals/Subtotals 設定 → `totals` / `subtotals`。
3. **欄位型別對照**：從 DataSet 的 persistent fields 或後端
   schema 取得型別；Oracle `NUMBER(p,s)` 產生 ingest 端的
   `fieldTypes` 宣告（這不進 PivotSpec，進資料載入程式碼）。
4. **驗證**：產生的 spec 先過 `validatePivotSpec(spec, table)`
   與 JSON Schema（`schemas/pivot-spec.schema.json`）。診斷碼
   穩定且帶 hint，轉換器（或 AI agent）可以依 hint 自動修復，
   修不了的列入人工確認清單，不要靜默丟棄 field。
5. **產生 React 程式碼**：spec 以 JSON 字面值嵌入元件，
   `useState<PivotSpec>` + `PivotDesigner`（若原程式允許使用者
   拖拉）或唯讀 `CanvasPivotGrid`（若原程式是固定報表）。
   完整範例見 [migration-example.md](migration-example.md)。

DFM 沒有宣告、寫在 Pascal 事件處理器裡的邏輯（`OnCalculateCustomSummary`、
自訂篩選、條件上色事件）無法機械轉換，轉換器應把這些事件列成
「需人工移植」清單並附原始碼位置，而不是假裝轉完了。

### 4.2 第三方 grid 元件依用途推斷

沒有 source 的第三方元件，依「它在畫面上扮演的角色」推斷對應：

| 觀察到的用途 | 推斷對應 |
|---|---|
| 欄位可拖拉到列/欄/值區域、顯示彙總矩陣 | PivotGrid → PivotSpec + `PivotDesigner` |
| 固定版式彙總報表（不可拖拉） | PivotSpec（唯讀）+ `CanvasPivotGrid` |
| 明細列 grid（逐列編輯、master/detail） | 不是 pivot；用一般 grid 元件，CubeCat 不涵蓋明細編輯 grid |
| 交叉表但欄位固定寫死在程式碼 | PivotSpec 靜態產生，不加 designer |
| 連 OLAP cube 的分析畫面 | 先評估改 bulk extract；無法改則不在 CubeCat 範圍 |

推斷原則：**先看資料形狀與互動，再看元件名稱**。同一個
DevExpress grid 在不同畫面可能分別扮演明細 grid 與彙總報表，
轉換策略完全不同。

### 4.3 End-to-end 測試策略

轉換正確性的證明方式是「同一份資料、兩邊算、逐格比對」：

1. **固定資料集**：從 Oracle 匯出一份代表性 extract（NDJSON/CSV，
   decimal 保持字串），同時餵給 Delphi 原程式（或其匯出結果）
   與 CubeCat。
2. **黃金結果**：Delphi 端把 PivotGrid 結果匯出成 CSV/Excel
   （含 subtotal、grand total 列），作為 golden file 進版控。
3. **逐格比對**：CubeCat 端 `exportCsv(result)` 後與 golden
   比對；decimal 欄位用 `exactText` 比對精確文字，浮點欄位用
   明確的容差（例如相對誤差 1e-9）並記錄理由。空交叉格：
   CubeCat 是 `NaN`（Excel 空白語意），比對時把 golden 的空白
   與 `NaN` 視為相等，不要把空白當 0。
4. **涵蓋變體**：每個轉換過的畫面至少測原始 layout 一組；
   有 showAs / Top N / calculated field 的畫面，各加一組對應
   spec 變體。`stddev`/`variance` 的母體/樣本語意（1.2 節）
   在這一步會被抓出來。
5. **回歸**：golden file 與 spec 一起進版控，CubeCat 升級或
   spec 修改時重跑比對；差異必須逐格解釋，不接受「大概一樣」。

---

## 5. 誠實缺口清單與 workaround

以下 DevExpress/Excel 功能 CubeCat **目前沒有**，遷移時請先確認
你的畫面是否用到：

- **Measure in rows / 多 data area**：measure 只能在 column 階層。
  Workaround：交換 rows/columns，或把不同 measure 拆成多張 pivot。
- **多層 subtotal**（每個 row 維度都小計）：目前只有第一維度。
  Workaround：把最重要的維度放第一層；其餘層級用 drill-through
  或第二張 pivot 看。
- **% of Parent Row/Column、Index show-as**：未支援。
  Workaround：`percentOfRowTotal` / `percentOfColumnTotal` 近似，
  或後端預算占比欄位。
- **日期日/週/季分組、字母分組**：只有月/年/數字分箱。
  Workaround：extract 時在 SQL 算好 `TXN_WEEK` 等欄位。
- **父群組內 Top N、欄方向 Top N**：只有 row 群組依第一 measure
  的全域 Top N。Workaround：先 filter 再 pivot，或後端排序截斷。
- **Calculated field 函數與列層級計算**：只有 alias 四則運算、
  彙總後計算。Workaround：列層級公式在 SQL/extract 先算成欄位。
- **CustomTotals、自訂彙總函數、OLAP mode**：見第 3 節。
- **Slicer/Timeline 專用 UI、列印版面、圖表連動、欄寬拖拉/
  欄位重排**：未支援或 roadmap 中（見
  [ROADMAP.md](ROADMAP.md)）；篩選先用 `PivotFilterBar`，
  列印先匯出 xlsx。
- **明細編輯 grid**：CubeCat 是 pivot 引擎 + pivot grid，
  不是 `TcxGrid` 明細編輯的替代品；master/detail 明細畫面
  需要另外的 grid 元件。

反過來，CubeCat 有而 DevExpress VCL 沒有的：宣告式版本化
PivotSpec + JSON Schema、AI agent 診斷碼自我修復、可組合
show-as、瀏覽器內 300MB 量級 columnar 運算、MIT 授權。
遷移不只是平移——layout 從此可以存版控、被程式產生、被測試
逐格驗證。
