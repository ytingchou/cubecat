/**
 * Arrow-capable pivot worker entry: `@cubecat/arrow/worker`.
 *
 * Why this lives here and not in core: `@cubecat/core` is
 * zero-dependency, so it defines the worker protocol/client
 * (including `loadArrow` / `loadArrowUrl`) but cannot decode
 * Arrow IPC. This entry injects the decoder from this package
 * (apache-arrow + bundled LZ4 frame codec) into core's handler.
 * Everything else — CSV/JSON/NDJSON loads, the long-lived
 * PivotEngine cache, zero-copy result transfer — is core's.
 *
 * Usage (Vite/Next):
 *   const worker = new Worker(
 *     new URL("@cubecat/arrow/worker", import.meta.url),
 *     { type: "module" },
 *   );
 *   const client = createPivotWorkerClient(worker); // @cubecat/core/worker
 *   await client.loadArrowUrl(bffArrowUrl, { onProgress });
 *   const result = await client.pivot(spec);
 */
import {
  createWorkerHandler,
  type WorkerRequest,
  type WorkerResponse,
} from "@cubecat/core/worker";
import { fromArrowIPC } from "./index.js";

/** Core worker handler with the Arrow IPC loader injected. */
export function createArrowWorkerHandler(
  onProgress?: (response: WorkerResponse) => void,
): (
  request: WorkerRequest,
) => Promise<{ response: WorkerResponse; transferables: ArrayBuffer[] }> {
  return createWorkerHandler(onProgress, {
    arrowLoader: (source, report) =>
      fromArrowIPC(source, { onProgress: report }),
  });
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
  const handler = createArrowWorkerHandler((progress) => {
    scope.self!.postMessage(progress);
  });
  scope.self!.onmessage = (event: MessageEvent<WorkerRequest>) => {
    void handler(event.data).then(({ response, transferables }) => {
      scope.self!.postMessage(response, { transfer: transferables });
    });
  };
}
