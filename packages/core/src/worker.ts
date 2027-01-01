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
 */
import { pivot } from "./pivot.js";
import {
  deserializeTable,
  serializeTable,
  type SerializedTable,
} from "./serialize.js";
import type { ColumnarTable } from "./table.js";
import type { PivotResult, PivotSpec } from "./types.js";

export type WorkerRequest =
  | { id: number; kind: "load"; table: SerializedTable }
  | { id: number; kind: "pivot"; spec: PivotSpec };

export type WorkerResponse =
  | { id: number; kind: "loaded"; rowCount: number }
  | { id: number; kind: "result"; result: PivotResult }
  | { id: number; kind: "error"; message: string };

/** Pure message handler — unit-testable without a real Worker. */
export function createWorkerHandler(): (
  request: WorkerRequest,
) => { response: WorkerResponse; transferables: ArrayBuffer[] } {
  let table: ColumnarTable | null = null;
  return (request) => {
    try {
      if (request.kind === "load") {
        table = deserializeTable(request.table);
        return {
          response: { id: request.id, kind: "loaded", rowCount: table.rowCount },
          transferables: [],
        };
      }
      if (!table) throw new Error("No table loaded. Call load() first.");
      const result = pivot(table, request.spec);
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
  load(table: ColumnarTable): Promise<number>;
  pivot(spec: PivotSpec): Promise<PivotResult>;
  terminate(): void;
}

export function createPivotWorkerClient(worker: Worker): PivotWorkerClient {
  let nextId = 1;
  const pending = new Map<
    number,
    { resolve: (r: WorkerResponse) => void; reject: (e: Error) => void }
  >();
  worker.addEventListener("message", (event: MessageEvent<WorkerResponse>) => {
    const entry = pending.get(event.data.id);
    if (!entry) return;
    pending.delete(event.data.id);
    if (event.data.kind === "error") entry.reject(new Error(event.data.message));
    else entry.resolve(event.data);
  });

  const send = (
    request: WorkerRequest,
    transferables: ArrayBuffer[] = [],
  ): Promise<WorkerResponse> =>
    new Promise((resolve, reject) => {
      pending.set(request.id, { resolve, reject });
      worker.postMessage(request, { transfer: transferables });
    });

  return {
    async load(table) {
      const { data, transferables } = serializeTable(table);
      const response = await send(
        { id: nextId++, kind: "load", table: data },
        transferables,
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
  self?: { postMessage: (m: unknown, o?: { transfer: ArrayBuffer[] }) => void; onmessage: unknown };
};
if (
  typeof scope.WorkerGlobalScope !== "undefined" &&
  scope.self instanceof (scope.WorkerGlobalScope as never)
) {
  const handler = createWorkerHandler();
  scope.self!.onmessage = (event: MessageEvent<WorkerRequest>) => {
    const { response, transferables } = handler(event.data);
    scope.self!.postMessage(response, { transfer: transferables });
  };
}
