/**
 * Real-Chrome head-to-head: CubeCat vs AG Grid Community.
 *
 * Serves the Next.js example (which hosts /vs-aggrid), drives it
 * with Playwright's bundled headless Chromium, 3 rounds per
 * engine x row-tier, fresh page each round, medians reported.
 * Heap is performance.memory.usedJSHeapSize with
 * --enable-precise-memory-info; window.gc via --expose-gc so the
 * source row arrays are really dropped before heap is read.
 *
 * Usage: node bench-compare/chrome/run.mjs [--skip-build]
 * Output: bench-compare/chrome/results.json + console table.
 */
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
const PORT = 3200;
const ROUNDS = 3;
const TIERS = [50_000, 170_000];
const ENGINES = ["cubecat", "aggrid"];
const skipBuild = process.argv.includes("--skip-build");

function run(cmd, args, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, stdio: "inherit" });
    child.on("exit", (code) =>
      code === 0 ? resolve() : reject(new Error(`${cmd} ${args.join(" ")} -> ${code}`)),
    );
  });
}

async function waitForServer(url, timeoutMs = 120_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`server did not come up at ${url}`);
}

const median = (values) => {
  const nums = values.filter((v) => typeof v === "number").sort((a, b) => a - b);
  return nums.length ? nums[Math.floor(nums.length / 2)] : null;
};

if (!skipBuild) {
  await run("npm", ["run", "build"], root);
  await run("npm", ["run", "build"], join(root, "examples/nextjs"));
}
const server = spawn("npx", ["next", "start", "-p", String(PORT)], {
  cwd: join(root, "examples/nextjs"),
  stdio: "pipe",
});
try {
  await waitForServer(`http://127.0.0.1:${PORT}/vs-aggrid`);
  const browser = await chromium.launch({
    args: [
      "--enable-precise-memory-info",
      "--js-flags=--expose-gc",
      "--no-sandbox",
    ],
  });
  const version = browser.version();
  const runs = [];
  for (const rows of TIERS) {
    for (const engine of ENGINES) {
      for (let round = 0; round < ROUNDS; round++) {
        const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
        const url = `http://127.0.0.1:${PORT}/vs-aggrid?engine=${engine}&rows=${rows}`;
        const started = Date.now();
        let result;
        try {
          await page.goto(url, { waitUntil: "load", timeout: 60_000 });
          await page.waitForFunction(
            () => document.title === "bench-done" || document.title === "bench-error",
            null,
            { timeout: 240_000 },
          );
          result = await page.evaluate(() => window.__benchResult);
        } catch (error) {
          result = {
            engine,
            rows,
            status: "timeout-or-crash",
            error: String(error).slice(0, 300),
          };
        }
        result.round = round;
        result.wallMs = Date.now() - started;
        runs.push(result);
        console.log(
          `${engine} rows=${rows} round=${round} status=${result.status} ` +
            `ingest=${result.ingestMs ?? "-"}ms heap=${result.heapAfterMb?.toFixed?.(0) ?? "-"}MB ` +
            `dom=${result.domNodes ?? "-"} fps=${result.scrollFps ?? "-"}`,
        );
        await page.close().catch(() => {});
      }
    }
  }
  await browser.close();

  const summary = {};
  for (const rows of TIERS) {
    for (const engine of ENGINES) {
      const ok = runs.filter((r) => r.rows === rows && r.engine === engine && r.status === "done");
      const keys = [
        "generateMs", "ingestMs", "objectifyMs", "loadRenderMs", "pivotMs",
        "renderMs", "redimensionMs", "sortMs", "heapBaselineMb", "heapAfterMb",
        "heapFinalMb", "columnarMb", "domNodes", "scrollFps",
        "scrollWorstFrameMs", "scrollLongTasks", "scrollLongTaskMaxMs",
      ];
      summary[`${engine}-${rows}`] = {
        completedRounds: ok.length,
        ...Object.fromEntries(keys.map((k) => [k, median(ok.map((r) => r[k]))])),
      };
      const s = summary[`${engine}-${rows}`];
      if (s.heapAfterMb != null && s.heapBaselineMb != null) {
        s.heapDeltaMb = Math.round((s.heapAfterMb - s.heapBaselineMb) * 10) / 10;
      }
    }
  }
  const output = {
    date: new Date().toISOString(),
    chromium: version,
    agGrid: "ag-grid-community 33.3.2 (Community; pivot/grouping are Enterprise)",
    rounds: ROUNDS,
    summary,
    runs,
  };
  writeFileSync(join(here, "results.json"), JSON.stringify(output, null, 2));
  console.log(JSON.stringify(summary, null, 2));
} finally {
  server.kill("SIGTERM");
  // next-server grandchildren can hold stdio pipes open; don't hang.
  setTimeout(() => process.exit(0), 500).unref();
}
