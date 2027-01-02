/**
 * Web Worker entry + client for off-main-thread pivot computation.
 *
 * Why: dragging a field in the designer triggers a full re-aggregation.
 * On the main thread that janks scrolling; in a worker the UI stays at
 * 60fps while the kernel crunches. This is the single biggest perceived-
 * performance difference vs naive in-page grids at 300 MB scale.
 *
 * Usage (Vite/Next):
 *   const worker = new Worker(
 *     new URL("@cubecat/core/worker", import.meta.url),
 *     { type: "module" },
 *   );
 *   const client = createPivotWorkerClient(worker);
 *   await client.load(table);
 *   const result = await client.pivot(spec);
 *
 * Arrow: the protocol/client below speak `loadArrow` /
 * `loadArrowUrl`, but core stays zero-dependency, so the actual
 * Arrow IPC decoding is injected by `@cubecat/arrow/worker`.
 * Point the Worker at that entry instead and the same client
 * gains Arrow+LZ4 loading inside the worker:
 *   new Worker(new URL("@cubecat/arrow/worker", import.meta.url),
 *     { type: "module" })
 * Using the core worker entry, Arrow loads fail with an error
 * naming the arrow entry (never a silent fallback).
 */
import { parseCsvStream } from "./csv.js";
import type { FieldTypeOption } from "./decimal.js";
import { tableFromJsonStream } from "./json.js";
import { PivotEngine, type PivotEngineOptions } from "./engine.js";
import { deserializeTable, serializeTable, type SerializedTable } from "./serialize.js";
import type { ColumnarTable } from "./table.js";
import type { PivotResult, PivotSpec } from "./types.js";

export type WorkerRequest =
  | {
      id: number;
      kind: "load";
      table: SerializedTable;
      engineOptions?: PivotEngineOptions;
    }
  | {
      id: number;
      kind: "loadCsv";
      file: Blob;
      delimiter?: string;
      engineOptions?: PivotEngineOptions;
    }
  | {
      id: number;
      kind: "loadJson";
      file: Blob;
      fieldTypes?: Record<string, FieldTypeOption>;
      engineOptions?: PivotEngineOptions;
    }
  | {
      id: number;
      kind: "loadUrl";
      url: string;
      headers?: Record<string, string>;
      fieldTypes?: Record<string, FieldTypeOption>;
      engineOptions?: PivotEngineOptions;
    }
  | {
      id: number;
      kind: "loadArrow";
      /** Arrow IPC stream bytes; transferred, not copied. */
      buffer: ArrayBuffer;
      engineOptions?: PivotEngineOptions;
    }
  | {
      id: number;
      kind: "loadArrowUrl";
      url: string;
      headers?: Record<string, string>;
      engineOptions?: PivotEngineOptions;
    }
  | { id: number; kind: "pivot"; spec: PivotSpec };

/**
 * Injected Arrow IPC decoder (see `@cubecat/arrow/worker`).
 * Receives the byte stream and a progress reporter; resolves to
 * the columnar table the handler adopts. Core defines the shape
 * only — no apache-arrow dependency leaks into core.
 */
export type ArrowWorkerLoader = (
  source: AsyncIterable<Uint8Array>,
  onProgress: (progress: { rows: number; bytes: number }) => void,
) => Promise<ColumnarTable>;

export interface WorkerHandlerOptions {
  arrowLoader?: ArrowWorkerLoader;
}

export type WorkerResponse =
  | { id: number; kind: "loaded"; rowCount: number }
  | { id: number; kind: "progress"; rows: number; bytes: number }
  | { id: number; kind: "result"; result: PivotResult }
  | { id: number; kind: "error"; message: string };

/** Pure message handler — unit-testable without a real Worker. */
export function createWorkerHandler(
  onProgress?: (response: WorkerResponse) => void,
  options?: WorkerHandlerOptions,
): (
  request: WorkerRequest,
) => Promise<{ response: WorkerResponse; transferables: ArrayBuffer[] }> {
  let table: ColumnarTable | null = null;
  // Long-lived incremental engine over the loaded table: showAs /
  // sort / TopN / subtotal changes reuse cached aggregations
  // instead of re-scanning source rows on every drag.
  let engine: PivotEngine | null = null;
  const adopt = (loaded: ColumnarTable, engineOptions?: PivotEngineOptions): number => {
    table = loaded;
    engine = new PivotEngine(loaded, engineOptions);
    return loaded.rowCount;
  };
  return async (request) => {
    try {
      if (request.kind === "loadCsv") {
        // Parse inside the worker: a 300 MB CSV never touches the
        // main thread; progress events keep the UI informed.
        const loaded = await parseCsvStream(request.file.stream(), {
          ...(request.delimiter ? { delimiter: request.delimiter } : {}),
          onProgress: ({ rows, bytes }) =>
            onProgress?.({ id: request.id, kind: "progress", rows, bytes }),
        });
        return {
          response: {
            id: request.id,
            kind: "loaded",
            rowCount: adopt(loaded, request.engineOptions),
          },
          transferables: [],
        };
      }
      if (request.kind === "loadJson" || request.kind === "loadUrl") {
        // Fetch + parse inside the worker: a 234 MB NDJSON extract
        // never blocks the main thread (measured 6.9 s parse in
        // Chrome — that time belongs off the UI thread).
        const stream =
          request.kind === "loadJson"
            ? request.file.stream()
            : await fetch(request.url, {
                ...(request.headers ? { headers: request.headers } : {}),
              }).then((response) => {
                if (!response.ok || !response.body) {
                  throw new Error(`fetch ${request.url} failed: ${response.status}`);
                }
                return response.body;
              });
        const loaded = await tableFromJsonStream(
          stream as unknown as AsyncIterable<Uint8Array>,
          {
            ...(request.fieldTypes ? { fieldTypes: request.fieldTypes } : {}),
            onProgress: ({ rows, bytes }) =>
              onProgress?.({ id: request.id, kind: "progress", rows, bytes }),
          },
        );
        return {
          response: {
            id: request.id,
            kind: "loaded",
            rowCount: adopt(loaded, request.engineOptions),
          },
          transferables: [],
        };
      }
      if (request.kind === "loadArrow" || request.kind === "loadArrowUrl") {
        // Fetch + Arrow IPC decode inside the worker: the BFF's
        // Arrow+LZ4 stream (65 MB on the wire for the 330 MB
        // NDJSON shape) never blocks or bloats the main thread.
        // Decoding itself is injected — core has no Arrow dep.
        const loader = options?.arrowLoader;
        if (!loader) {
          throw new Error(
            "Arrow loading needs the @cubecat/arrow/worker entry " +
              "(core is zero-dependency and cannot decode Arrow IPC). " +
              "Point the Worker at \"@cubecat/arrow/worker\" instead of " +
              "\"@cubecat/core/worker\".",
          );
        }
        const source: AsyncIterable<Uint8Array> =
          request.kind === "loadArrow"
            ? (async function* () {
                yield new Uint8Array(request.buffer);
              })()
            : await fetch(request.url, {
                ...(request.headers ? { headers: request.headers } : {}),
              }).then((response) => {
                if (!response.ok || !response.body) {
                  throw new Error(`fetch ${request.url} failed: ${response.status}`);
                }
                return response.body as unknown as AsyncIterable<Uint8Array>;
              });
        const loaded = await loader(source, ({ rows, bytes }) =>
          onProgress?.({ id: request.id, kind: "progress", rows, bytes }),
        );
        return {
          response: {
            id: request.id,
            kind: "loaded",
            rowCount: adopt(loaded, request.engineOptions),
          },
          transferables: [],
        };
      }
      if (request.kind === "load") {
        return {
          response: {
            id: request.id,
            kind: "loaded",
            rowCount: adopt(deserializeTable(request.table), request.engineOptions),
          },
          transferables: [],
        };
      }
      if (!table || !engine) {
        throw new Error("No table loaded. Call load() first.");
      }
      // PivotEngine results are independent copies (post-processing
      // allocates a fresh matrix per call), so transferring
      // result.cells.buffer cannot detach cached aggregation state.
      const result = engine.pivot(request.spec);
      return {
        response: { id: request.id, kind: "result", result },
        // Transfer the result matrix back zero-copy.
        transferables: [result.cells.buffer as ArrayBuffer],
      };
    } catch (error) {
      return {
        response: {
          id: request.id,
          kind: "error",
          message: error instanceof Error ? error.message : String(error),
        },
        transferables: [],
      };
    }
  };
}

export interface PivotWorkerClient {
  load(
    table: ColumnarTable,
    options?: { engineOptions?: PivotEngineOptions },
  ): Promise<number>;
  /** Stream-parse a CSV File/Blob inside the worker. */
  loadCsv(
    file: Blob,
    onProgress?: (progress: { rows: number; bytes: number }) => void,
    options?: { engineOptions?: PivotEngineOptions },
  ): Promise<number>;
  /** Stream-parse a JSON/NDJSON Blob inside the worker. */
  loadJson(
    file: Blob,
    options?: {
      fieldTypes?: Record<string, FieldTypeOption>;
      onProgress?: (progress: { rows: number; bytes: number }) => void;
      engineOptions?: PivotEngineOptions;
    },
  ): Promise<number>;
  /** Fetch a JSON/NDJSON URL and parse it inside the worker. */
  loadUrl(
    url: string,
    options?: {
      headers?: Record<string, string>;
      fieldTypes?: Record<string, FieldTypeOption>;
      onProgress?: (progress: { rows: number; bytes: number }) => void;
      engineOptions?: PivotEngineOptions;
    },
  ): Promise<number>;
  /**
   * Decode Arrow IPC bytes inside the worker. Requires the
   * worker to run `@cubecat/arrow/worker`; the buffer is
   * transferred (detached on the main thread), not copied.
   */
  loadArrow(
    buffer: ArrayBuffer,
    options?: {
      onProgress?: (progress: { rows: number; bytes: number }) => void;
      engineOptions?: PivotEngineOptions;
    },
  ): Promise<number>;
  /**
   * Fetch an Arrow IPC (optionally LZ4-compressed) URL and
   * decode it inside the worker. Requires `@cubecat/arrow/worker`.
   */
  loadArrowUrl(
    url: string,
    options?: {
      headers?: Record<string, string>;
      onProgress?: (progress: { rows: number; bytes: number }) => void;
      engineOptions?: PivotEngineOptions;
    },
  ): Promise<number>;
  pivot(spec: PivotSpec): Promise<PivotResult>;
  terminate(): void;
}

export function createPivotWorkerClient(worker: Worker): PivotWorkerClient {
  let nextId = 1;
  const pending = new Map<
    number,
    {
      resolve: (r: WorkerResponse) => void;
      reject: (e: Error) => void;
      onProgress?: (progress: { rows: number; bytes: number }) => void;
    }
  >();
  worker.addEventListener("message", (event: MessageEvent<WorkerResponse>) => {
    const entry = pending.get(event.data.id);
    if (!entry) return;
    if (event.data.kind === "progress") {
      entry.onProgress?.({ rows: event.data.rows, bytes: event.data.bytes });
      return;
    }
    pending.delete(event.data.id);
    if (event.data.kind === "error") entry.reject(new Error(event.data.message));
    else entry.resolve(event.data);
  });

  const send = (
    request: WorkerRequest,
    transferables: ArrayBuffer[] = [],
    onProgress?: (progress: { rows: number; bytes: number }) => void,
  ): Promise<WorkerResponse> =>
    new Promise((resolve, reject) => {
      pending.set(request.id, {
        resolve,
        reject,
        ...(onProgress ? { onProgress } : {}),
      });
      worker.postMessage(request, { transfer: transferables });
    });

  return {
    async load(table, options) {
      const { data, transferables } = serializeTable(table);
      const response = await send(
        {
          id: nextId++,
          kind: "load",
          table: data,
          ...(options?.engineOptions ? { engineOptions: options.engineOptions } : {}),
        },
        transferables,
      );
      return response.kind === "loaded" ? response.rowCount : 0;
    },
    async loadCsv(file, onProgress, options) {
      const response = await send(
        {
          id: nextId++,
          kind: "loadCsv",
          file,
          ...(options?.engineOptions ? { engineOptions: options.engineOptions } : {}),
        },
        [],
        onProgress,
      );
      return response.kind === "loaded" ? response.rowCount : 0;
    },
    async loadJson(file, options) {
      const response = await send(
        {
          id: nextId++,
          kind: "loadJson",
          file,
          ...(options?.fieldTypes ? { fieldTypes: options.fieldTypes } : {}),
          ...(options?.engineOptions ? { engineOptions: options.engineOptions } : {}),
        },
        [],
        options?.onProgress,
      );
      return response.kind === "loaded" ? response.rowCount : 0;
    },
    async loadUrl(url, options) {
      const response = await send(
        {
          id: nextId++,
          kind: "loadUrl",
          url,
          ...(options?.headers ? { headers: options.headers } : {}),
          ...(options?.fieldTypes ? { fieldTypes: options.fieldTypes } : {}),
          ...(options?.engineOptions ? { engineOptions: options.engineOptions } : {}),
        },
        [],
        options?.onProgress,
      );
      return response.kind === "loaded" ? response.rowCount : 0;
    },
    async loadArrow(buffer, options) {
      const response = await send(
        {
          id: nextId++,
          kind: "loadArrow",
          buffer,
          ...(options?.engineOptions ? { engineOptions: options.engineOptions } : {}),
        },
        [buffer],
        options?.onProgress,
      );
      return response.kind === "loaded" ? response.rowCount : 0;
    },
    async loadArrowUrl(url, options) {
      const response = await send(
        {
          id: nextId++,
          kind: "loadArrowUrl",
          url,
          ...(options?.headers ? { headers: options.headers } : {}),
          ...(options?.engineOptions ? { engineOptions: options.engineOptions } : {}),
        },
        [],
        options?.onProgress,
      );
      return response.kind === "loaded" ? response.rowCount : 0;
    },
    async pivot(spec) {
      const response = await send({ id: nextId++, kind: "pivot", spec });
      if (response.kind !== "result") throw new Error("Unexpected response.");
      // Structured clone may deliver cells as a plain Float64Array already.
      return response.result;
    },
    terminate() {
      worker.terminate();
    },
  };
}

// Worker bootstrap: only when actually running inside a dedicated worker.
const scope = globalThis as unknown as {
  WorkerGlobalScope?: unknown;
  self?: {
    postMessage: (m: unknown, o?: { transfer: ArrayBuffer[] }) => void;
    onmessage: unknown;
  };
};
if (
  typeof scope.WorkerGlobalScope !== "undefined" &&
  scope.self instanceof (scope.WorkerGlobalScope as never)
) {
  const handler = createWorkerHandler((progress) => {
    scope.self!.postMessage(progress);
  });
  scope.self!.onmessage = (event: MessageEvent<WorkerRequest>) => {
    void handler(event.data).then(({ response, transferables }) => {
      scope.self!.postMessage(response, { transfer: transferables });
    });
  };
}
