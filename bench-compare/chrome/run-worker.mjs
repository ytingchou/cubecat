/**
 * Worker-path Chrome measurement (docs/BENCHMARKS.md): same shape
 * as run-full.mjs ndjson (170k rows x 100 cols, >300 MB pre-gzip
 * NDJSON from the Flask BFF) but fetch+parse+pivot run in the
 * @cubecat/core/worker Web Worker via loadUrl + PivotEngine, and
 * Arrow+LZ4 via @cubecat/arrow/worker loadArrowUrl.
 * Main-thread long tasks / heap should stay near baseline during
 * load; the worker heap itself is not observable from the page.
 *
 * Usage: node bench-compare/chrome/run-worker.mjs [--skip-build]
 * Output: bench-compare/chrome/results-worker.json + console table.
 */
import { spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
const NEXT_PORT = 3202;
const FLASK_PORT = 5002;
const ROWS = 170_000;
const ROUNDS = 2;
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
  if (!nums.length) return null;
  const mid = Math.floor(nums.length / 2);
  return nums.length % 2 ? nums[mid] : Math.round(((nums[mid - 1] + nums[mid]) / 2) * 10) / 10;
};

if (!skipBuild) {
  await run("npm", ["run", "build"], root);
  await run("npm", ["run", "build"], join(root, "examples/nextjs"));
}

const userSite = join(homedir(), ".local/lib/python3.12/site-packages");
const flaskEnv = {
  ...process.env,
  PORT: String(FLASK_PORT),
  CUBECAT_CACHE_DIR: join(here, ".flask-cache"),
  ...(existsSync(userSite)
    ? { PYTHONPATH: [userSite, process.env.PYTHONPATH].filter(Boolean).join(":") }
    : {}),
};
const flask = spawn("python3", ["app.py"], {
  cwd: join(root, "examples/flask"),
  env: flaskEnv,
  stdio: "pipe",
});
flask.stderr.on("data", (d) => process.stderr.write(`[flask] ${d}`));
const server = spawn("npx", ["next", "start", "-p", String(NEXT_PORT)], {
  cwd: join(root, "examples/nextjs"),
  stdio: "pipe",
});
try {
  await waitForServer(`http://127.0.0.1:${FLASK_PORT}/healthz`);
  await waitForServer(`http://127.0.0.1:${NEXT_PORT}/chrome-worker`);
  const browser = await chromium.launch({
    args: [
      "--enable-precise-memory-info",
      "--js-flags=--expose-gc",
      "--no-sandbox",
    ],
  });
  const version = browser.version();
  const runs = [];
  for (const format of ["ndjson", "arrow"]) {
  for (let round = 0; round < ROUNDS; round++) {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
    const url =
      `http://127.0.0.1:${NEXT_PORT}/chrome-worker?rows=${ROWS}` +
      `&format=${format}&api=http://127.0.0.1:${FLASK_PORT}`;
    const started = Date.now();
    let result;
    try {
      await page.goto(url, { waitUntil: "load", timeout: 60_000 });
      await page.waitForFunction(
        () => document.title === "bench-done" || document.title === "bench-error",
        null,
        { timeout: 420_000 },
      );
      result = await page.evaluate(() => window.__benchResult);
    } catch (error) {
      result = {
        scenario: `worker-${format}`,
        rows: ROWS,
        status: "timeout-or-crash",
        error: String(error).slice(0, 300),
      };
    }
    result.round = round;
    result.wallMs = Date.now() - started;
    runs.push(result);
    console.log(
      `worker-${format} round=${round} status=${result.status} ` +
        `load=${result.loadWallMs ?? "-"}ms progress=${result.progressEvents ?? "-"} ` +
        `peakHeap=${result.heapPeakMb?.toFixed?.(0) ?? "-"}MB ` +
        `retained=${result.heapRetainedMb?.toFixed?.(0) ?? "-"}MB ` +
        `longTasks=${result.longTasks ?? "-"} pivot=${result.pivotRoundtripMs ?? "-"}ms ` +
        `repeat=${result.repeatPivotMs ?? "-"}ms fps=${result.scrollFps ?? "-"}` +
        (result.error ? ` error=${result.error}` : ""),
    );
    await page.close().catch(() => {});
  }
  }
  await browser.close();

  const ok = runs.filter((r) => r.status === "done");
  const byScenario = (name) => ok.filter((r) => r.scenario === name);
  const keys = [
    "loadWallMs", "streamedMb", "progressEvents", "progressGapMedianMs",
    "progressGapMaxMs", "progressFirstMs", "heapBaselineMb", "heapPeakMb",
    "heapRetainedMb", "longTasks", "longTaskMaxMs", "longTaskTotalMs",
    "pivotRoundtripMs", "pivotRenderMs", "repeatPivotMs", "showAsPivotMs",
    "sortPivotMs", "domNodes", "scrollFps", "scrollWorstFrameMs",
    "scrollLongTasks", "scrollLongTaskMaxMs", "headerSortMs",
    "headerFilterOpenMs", "headerFilterApplyMs", "redimensionMs",
  ];
  const summary = Object.fromEntries(
    ["worker-ndjson", "worker-arrow"].map((name) => [
      name,
      {
        completedRounds: byScenario(name).length,
        ...Object.fromEntries(
          keys.map((k) => [k, median(byScenario(name).map((r) => r[k]))]),
        ),
      },
    ]),
  );
  const output = {
    date: new Date().toISOString(),
    chromium: version,
    rows: ROWS,
    shape:
      "Flask simulated Oracle extract projected to 100 cols " +
      "(22 dims + TXN_MONTH + 35 ints + 42 NUMBER(20,6) decimal-text), " +
      "fetch+parse+pivot in worker: NDJSON via @cubecat/core/worker " +
      "loadUrl, Arrow+LZ4 via @cubecat/arrow/worker loadArrowUrl",
    summary,
    runs,
  };
  writeFileSync(join(here, "results-worker.json"), JSON.stringify(output, null, 2));
  console.log(JSON.stringify(summary, null, 2));
} finally {
  server.kill("SIGTERM");
  flask.kill("SIGTERM");
  setTimeout(() => process.exit(0), 500).unref();
}
