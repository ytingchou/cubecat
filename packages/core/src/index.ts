export {
  ColumnarTable,
  compareScalars,
  memberAt,
  type CodeArray,
  type Column,
} from "./table.js";
export { pivot, explainPivot, type PivotOptions } from "./pivot.js";
export {
  DEFAULT_MAX_RESULT_BYTES,
  DEFAULT_MAX_STATE_BYTES,
  type KernelOptions,
} from "./kernel.js";
export {
  assertResultBudget,
  isResultBudgetError,
  resultMatrixBytes,
  type ResultBudgetOptions,
} from "./budget.js";
export { validatePivotSpec, assertValidPivotSpec } from "./validate.js";
export {
  cellAt,
  type Aggregator,
  type Diagnostic,
  type FieldType,
  type FilterOp,
  type FilterSpec,
  type MeasureSpec,
  type PivotResult,
  type PivotSpec,
  type Scalar,
  type ShowAs,
  type SortSpec,
} from "./types.js";
export { serializeTable, deserializeTable, type SerializedTable } from "./serialize.js";
export { TableBuilder } from "./builder.js";
export { parseCsvStream, parseCsvText, type CsvOptions } from "./csv.js";
export {
  isOpfsAvailable,
  saveToOpfs,
  openFromOpfs,
  listOpfsFiles,
  deleteFromOpfs,
} from "./opfs.js";
export {
  parseDecimal,
  formatDecimal,
  decimalToNumber,
  type DecimalType,
  type FieldTypeOption,
} from "./decimal.js";
export type { TableBuilderOptions } from "./builder.js";
export {
  tableFromJsonStream,
  tableFromJsonResponse,
  tableFromJsonStream as parseJsonStream,
  tableFromJsonStream as parseNdjsonStream,
  type JsonStreamOptions,
} from "./json.js";
export { exportCsv, exportTsv } from "./export.js";
export {
  PivotEngine,
  DEFAULT_MAX_CACHE_BYTES,
  type PivotEngineOptions,
} from "./engine.js";
export { exportXlsx } from "./xlsx.js";
export { drillThrough } from "./drill.js";
export { exportHtml, exportText, exportXml } from "./exportFormats.js";
export {
  columnHeaderLevels,
  headerLevelCount,
  headerSpans,
  rowHeaderLevels,
  type HeaderSpan,
} from "./header.js";
export {
  RollupCache,
  canonicalSpecJson,
  type RollupCacheOptions,
  type RollupCacheStats,
  type RollupStorage,
} from "./rollup.js";
