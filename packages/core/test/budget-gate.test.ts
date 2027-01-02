import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Structural gate (external review round 2 prevention): every
 * dense result-matrix allocation must go through budget.ts
 * (allocateResultCells / allocateResultExactText / copyResultCells)
 * so maxResultBytes cannot be bypassed by a future post-processing
 * path. This test greps the result-producing modules; a raw
 * `new Float64Array` / `new Array<...>` there fails verify unless
 * the line (or the line above) carries a `budget-exempt:` comment
 * naming the other budget that bounds it.
 *
 * Documented exemptions:
 * - kernel.ts aggregation-state planes + dense show-as plane:
 *   bounded by maxStateBytes via the planner (sparse beyond it).
 * - showAs.ts single-measure snapshot: bounded by the input
 *   result/state plane it copies from.
 * - rollup.ts deserialize copy: bounded by the stored payload
 *   length, verified before allocation.
 * - post.ts grouping labels: per source row, not a result matrix.
 *
 * Out of scope (not result matrices): table.ts / builder.ts /
 * serialize.ts / csv.ts / json.ts columnar ingest storage, and
 * budget.ts itself (the gate).
 */

const srcDir = join(dirname(fileURLToPath(import.meta.url)), "..", "src");
const SCANNED = ["kernel.ts", "pivot.ts", "engine.ts", "post.ts", "showAs.ts", "rollup.ts"];
const ALLOCATION = /new Float64Array|new Array</;

describe("budget gate: no ungated result-matrix allocations", () => {
  it("raw allocations in result modules are budget-exempt-marked", () => {
    const violations: string[] = [];
    for (const file of SCANNED) {
      const lines = readFileSync(join(srcDir, file), "utf8").split("\n");
      lines.forEach((line, i) => {
        if (!ALLOCATION.test(line)) return;
        const marked =
          line.includes("budget-exempt:") ||
          (lines[i - 1]?.includes("budget-exempt:") ?? false);
        if (!marked) violations.push(`${file}:${i + 1}: ${line.trim()}`);
      });
    }
    expect(
      violations,
      "route through budget.ts allocate helpers or add a budget-exempt: justification",
    ).toEqual([]);
  });

  it("kernel/pivot/engine/post allocate through budget.ts", () => {
    for (const file of ["kernel.ts", "pivot.ts", "engine.ts", "post.ts"]) {
      const source = readFileSync(join(srcDir, file), "utf8");
      expect(source, file).toContain('from "./budget.js"');
      expect(source, file).toMatch(
        /allocateResultCells|allocateResultExactText|copyResultCells/,
      );
    }
  });
});
