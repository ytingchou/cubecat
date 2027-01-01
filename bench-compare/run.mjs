/**
 * Orchestrator: runs each contender in its own Node process
 * (--expose-gc) so memory measurements don't contaminate each other,
 * repeats the fast contenders 3x and reports medians.
 * Usage: node run.mjs [--skip-aggrid]
 */
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { median } from "./data.mjs";

const skipAgGrid = process.argv.includes("--skip-aggrid");

function runOnce(script, args = []) {
  const out = execFileSync(
    process.execPath,
    ["--expose-gc", script, ...args],
    { encoding: "utf8", cwd: new URL(".", import.meta.url).pathname },
  );
  const line = out.trim().split("\n").at(-1);
  return JSON.parse(line);
}

function runRepeated(script, args, repeats) {
  const runs = [];
  for (let i = 0; i < repeats; i++) {
    process.stderr.write(`  ${script} ${args.join(" ")} run ${i + 1}/${repeats}\n`);
    runs.push(runOnce(script, args));
  }
  const agg = { contender: runs[0].contender, processRuns: repeats };
  for (const key of ["ingestMs", "loadMs", "sortMs", "pivotMsMedian", "retainedMB", "columnarMB"]) {
    const values = runs.map((r) => r[key]).filter((v) => typeof v === "number");
    if (values.length) agg[key] = median(values);
  }
  for (const key of ["resultShape", "grandSales", "grandProfit", "displayedRows", "note"]) {
    if (runs[0][key] !== undefined) agg[key] = runs[0][key];
  }
  agg.allRuns = runs;
  return agg;
}

const results = [];
results.push(runRepeated("cubecat.mjs", ["builder"], 3));
results.push(runRepeated("cubecat.mjs", ["fromRows"], 3));
results.push(runRepeated("naive.mjs", [], 3));
if (!skipAgGrid) results.push(runRepeated("aggrid.mjs", [], 1));

// Correctness cross-check: every pivot-capable contender must agree.
const totals = results
  .filter((r) => r.grandSales !== undefined)
  .map((r) => `${r.grandSales}/${r.grandProfit}`);
const agree = new Set(totals).size === 1;

const env = {
  node: process.version,
  platform: `${process.platform} ${process.arch}`,
  date: new Date().toISOString(),
};
writeFileSync(
  new URL("./results.json", import.meta.url),
  JSON.stringify({ env, agree, results }, null, 2) + "\n",
);

const fmt = (v, digits = 0) =>
  v === undefined ? "—" : v.toLocaleString("en-US", { maximumFractionDigits: digits, minimumFractionDigits: digits });
console.log(`\nEnvironment: Node ${env.node}, ${env.platform}, ${env.date}`);
console.log(`Grand totals agree across pivot contenders: ${agree} (${totals[0]})`);
console.log("\n| Contender | Ingest/load (ms) | Pivot median (ms) | Retained (MB) |");
console.log("|---|---:|---:|---:|");
for (const r of results) {
  console.log(
    `| ${r.contender} | ${fmt(r.ingestMs ?? r.loadMs)} | ${fmt(r.pivotMsMedian)} | ${fmt(r.retainedMB, 1)} |`,
  );
}
const ag = results.find((r) => r.sortMs !== undefined);
if (ag) console.log(`\nAG Grid Community full-column sort: ${fmt(ag.sortMs)} ms (jsdom, no layout/paint)`);
