/**
 * Full Chrome measurement matrix (docs/BENCHMARKS.md):
 *   ndjson  170k rows x 100 cols, >300 MB pre-gzip NDJSON streamed
 *           Flask BFF -> browser fetch -> tableFromJsonStream ->
 *           pivot -> Canvas scroll + header/dimension interactions
 *   arrow   same shape via Arrow IPC + LZ4 (pyarrow -> fromArrowIPC)
 *   sparse  10k x 10k high-cardinality: TopN sparse success,
 *           unreduced CC033 without crashing the page
 *
 * Serves the Next.js example (/chrome-full) and the Flask example
 * (examples/flask, simulated Oracle extract; needs
 * `pip install -r examples/flask/requirements.txt`), drives
 * Playwright's headless Chromium, fresh page per round.
 * Heap = performance.memory.usedJSHeapSize with
 * --enable-precise-memory-info, peak sampled every 100 ms in-page,
 * retained after forced GC (--expose-gc).
 *
 * Usage: node bench-compare/chrome/run-full.mjs [--skip-build]
 * Output: bench-compare/chrome/results-full.json + console table.
 */
import { spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
const NEXT_PORT = 3201;
const FLASK_PORT = 5001;
const ROWS = 170_000;
const PLAN = [
  { scenario: "ndjson", rounds: 2 },
  { scenario: "arrow", rounds: 2 },
  { scenario: "sparse", rounds: 3 },
];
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

// Flask example: simulated Oracle extract. PYTHONPATH picks up a
// user-site pip install when user site is disabled in this env.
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
  await waitForServer(`http://127.0.0.1:${NEXT_PORT}/chrome-full`);
  const browser = await chromium.launch({
    args: [
      "--enable-precise-memory-info",
      "--js-flags=--expose-gc",
      "--no-sandbox",
    ],
  });
  const version = browser.version();
  const runs = [];
  for (const { scenario, rounds } of PLAN) {
    for (let round = 0; round < rounds; round++) {
      const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
      const url =
        `http://127.0.0.1:${NEXT_PORT}/chrome-full?scenario=${scenario}` +
        `&rows=${ROWS}&api=http://127.0.0.1:${FLASK_PORT}`;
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
          scenario,
          rows: ROWS,
          status: "timeout-or-crash",
          error: String(error).slice(0, 300),
        };
      }
      result.round = round;
      result.wallMs = Date.now() - started;
      runs.push(result);
      console.log(
        `${scenario} round=${round} status=${result.status} ` +
          `streamed=${result.streamedMb ?? "-"}MB parse=${result.parseMs ?? "-"}ms ` +
          `peakHeap=${result.heapPeakMb?.toFixed?.(0) ?? "-"}MB ` +
          `retained=${result.heapRetainedMb?.toFixed?.(0) ?? "-"}MB ` +
          `pivot=${result.pivotMs ?? result.topNMs ?? "-"}ms fps=${result.scrollFps ?? "-"}` +
          (result.error ? ` error=${result.error}` : ""),
      );
      await page.close().catch(() => {});
    }
  }
  await browser.close();

  const summary = {};
  for (const { scenario } of PLAN) {
    const ok = runs.filter((r) => r.scenario === scenario && r.status === "done");
    const keys = [
      "firstByteMs", "parseMs", "e2eLoadMs", "streamedMb", "columnarMb",
      "pivotMs", "renderMs", "heapBaselineMb", "heapPeakMb",
      "heapRetainedMb", "domNodes", "scrollFps", "scrollWorstFrameMs",
      "scrollLongTasks", "scrollLongTaskMaxMs", "longTasks",
      "longTaskMaxMs", "headerSortMs", "headerFilterOpenMs",
      "headerFilterApplyMs", "redimensionMs", "buildMs", "unreducedMs",
      "topNMs",
    ];
    summary[scenario] = {
      completedRounds: ok.length,
      ...Object.fromEntries(keys.map((k) => [k, median(ok.map((r) => r[k]))])),
    };
  }
  const output = {
    date: new Date().toISOString(),
    chromium: version,
    rows: ROWS,
    shape:
      "Flask simulated Oracle extract projected to 100 cols " +
      "(22 dims + TXN_MONTH + 35 ints + 42 NUMBER(20,6) decimal-text)",
    summary,
    runs,
  };
  writeFileSync(join(here, "results-full.json"), JSON.stringify(output, null, 2));
  console.log(JSON.stringify(summary, null, 2));
} finally {
  server.kill("SIGTERM");
  flask.kill("SIGTERM");
  setTimeout(() => process.exit(0), 500).unref();
}
