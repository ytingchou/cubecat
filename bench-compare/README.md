# bench-compare

Honest head-to-head benchmark. See [`../docs/BENCHMARKS.md`](../docs/BENCHMARKS.md)
for methodology, results, and limitations.

```bash
cd bench-compare
npm install
node run.mjs              # all contenders (AG Grid run is slow)
node run.mjs --skip-aggrid
```

Each contender runs in its own Node process with `--expose-gc`;
raw output lands in `results.json`.
