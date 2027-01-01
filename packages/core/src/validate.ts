import type { ColumnarTable } from "./table.js";
import type { Diagnostic, PivotSpec } from "./types.js";

const AGGREGATORS = new Set([
  "sum", "count", "countDistinct", "avg", "min", "max",
  "median", "stddev", "variance", "first", "last",
]);

/**
 * Validate a spec before computing. Diagnostics carry stable codes and
 * actionable hints so an AI agent can self-repair a generated spec in one
 * round-trip instead of guessing — a core "agent-native" contract.
 */
export function validatePivotSpec(
  spec: PivotSpec,
  table?: ColumnarTable,
): Diagnostic[] {
  const out: Diagnostic[] = [];
  const err = (code: string, path: string, message: string, hint?: string) =>
    out.push({ code, severity: "error", path, message, ...(hint ? { hint } : {}) });
  const warn = (code: string, path: string, message: string, hint?: string) =>
    out.push({ code, severity: "warning", path, message, ...(hint ? { hint } : {}) });

  if (spec.version !== 1) {
    err("CC001", "version", `Unsupported spec version ${String(spec.version)}.`, "Set version to 1.");
  }
  if (!Array.isArray(spec.values) || spec.values.length === 0) {
    err("CC002", "values", "At least one measure is required.", 'Add e.g. { "field": "amount", "agg": "sum" }.');
  }
  if (spec.rows.length === 0 && spec.columns.length === 0) {
    warn("CC003", "rows", "No row or column dimensions: result is a single grand-total cell.");
  }

  const placed = new Map<string, string>();
  const checkField = (field: string, path: string) => {
    if (table && field !== "*" && !table.hasField(field)) {
      if (table.isKnownField(field)) {
        // Projection pushdown: the field exists in the extract schema
        // but its column chunk was not fetched yet. Distinct code so
        // hosts/agents fetch-and-merge instead of fixing the spec.
        err(
          "CC032", path,
          `Field "${field}" is known but not loaded.`,
          `Fetch the column chunk (e.g. ?columns=${field}) and mergeColumns() it into the table, then re-run. Loaded: ${table.fieldNames.join(", ")}.`,
        );
      } else {
        err(
          "CC010", path,
          `Unknown field "${field}".`,
          `Available fields: ${table.knownFieldNames.join(", ")}.`,
        );
      }
    }
  };

  spec.rows.forEach((f, i) => {
    checkField(f, `rows[${i}]`);
    if (placed.has(f)) err("CC011", `rows[${i}]`, `Field "${f}" is placed more than once.`);
    placed.set(f, "rows");
  });
  spec.columns.forEach((f, i) => {
    checkField(f, `columns[${i}]`);
    if (placed.has(f)) err("CC011", `columns[${i}]`, `Field "${f}" is placed more than once.`);
    placed.set(f, "columns");
  });

  const aliases = new Set<string>();
  spec.values.forEach((m, i) => {
    checkField(m.field, `values[${i}].field`);
    if (!AGGREGATORS.has(m.agg)) {
      err("CC020", `values[${i}].agg`, `Unknown aggregator "${m.agg}".`, `Use one of: ${[...AGGREGATORS].join(", ")}.`);
    }
    if (m.field === "*" && m.agg !== "count") {
      err("CC021", `values[${i}].field`, 'Field "*" is only valid with agg "count".');
    }
    if (table && m.field !== "*" && table.hasField(m.field)) {
      const col = table.column(m.field);
      if (col.type !== "number" && col.type !== "decimal" && ["sum", "avg", "median", "stddev", "variance"].includes(m.agg)) {
        err("CC022", `values[${i}].agg`, `Aggregator "${m.agg}" needs a numeric field; "${m.field}" is ${col.type}.`, 'Use "count" or "countDistinct" for non-numeric fields.');
      }
      if (col.dictionary.length > 50_000 && placed.has(m.field)) {
        warn("CC023", `values[${i}].field`, `High-cardinality dimension "${m.field}" (${col.dictionary.length} members) may produce a huge result.`);
      }
    }
    const alias = m.alias ?? `${m.agg} of ${m.field}`;
    if (aliases.has(alias)) err("CC024", `values[${i}].alias`, `Duplicate measure alias "${alias}".`);
    aliases.add(alias);
  });

  (spec.filters ?? []).forEach((f, i) => checkField(f.field, `filters[${i}].field`));

  if (table) {
    for (const f of [...spec.rows, ...spec.columns]) {
      if (table.hasField(f) && table.column(f).codes.length === 0) {
        err(
          "CC031", "rows",
          `Field "${f}" is a high-cardinality measure-only column and cannot be a dimension.`,
          "Use it in values, or bucket it into ranges first.",
        );
      }
    }
    for (const f of [...spec.rows, ...spec.columns]) {
      if (table.hasField(f) && table.column(f).dictionary.length > 100_000) {
        warn("CC030", "rows", `Dimension "${f}" has ${table.column(f).dictionary.length} distinct members; consider filtering or grouping first.`);
      }
    }
  }
  return out;
}

export function assertValidPivotSpec(spec: PivotSpec, table: ColumnarTable): void {
  const errors = validatePivotSpec(spec, table).filter((d) => d.severity === "error");
  if (errors.length > 0) {
    throw new Error(
      "Invalid PivotSpec:\n" +
        errors.map((d) => `  [${d.code}] ${d.path}: ${d.message}${d.hint ? ` Hint: ${d.hint}` : ""}`).join("\n"),
    );
  }
}
