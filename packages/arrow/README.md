# @cubecat/arrow

Apache Arrow adapter for CubeCat: Arrow tables and IPC streams
(including LZ4_FRAME buffer compression, via the bundled decoder)
into the columnar pivot engine. Dictionary, Decimal128
(Oracle `NUMBER(20,6)`), Int64, Date, Bool and numeric columns
convert through typed arrays — no per-row objects, no decimal
string round-trip.

```ts
import { fromArrowIPC, fromArrowTable } from "@cubecat/arrow";

const table = await fromArrowIPC(response.body, {
  onProgress: ({ rows, bytes }) => { /* cumulative */ },
});
```

## Worker loading

`@cubecat/core` is zero-dependency, so Arrow decoding inside a
Web Worker is injected by this package's worker entry. Point the
Worker at `@cubecat/arrow/worker` and use core's client as usual:

```ts
import { createPivotWorkerClient } from "@cubecat/core/worker";

const worker = new Worker(
  new URL("@cubecat/arrow/worker", import.meta.url),
  { type: "module" },
);
const client = createPivotWorkerClient(worker);
await client.loadArrowUrl(bffArrowUrl, { onProgress });
const result = await client.pivot(spec);
```

`loadArrow(arrayBuffer)` (transferred, not copied) is also
available. The core worker entry (`@cubecat/core/worker`) rejects
Arrow loads with an error naming this entry. CSV/JSON/NDJSON
loads and engine-cached pivots work identically in both entries.

See the [root README](../../README.md) and
[ROADMAP](../../docs/ROADMAP.md).
