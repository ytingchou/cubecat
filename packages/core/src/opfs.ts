/**
 * OPFS (Origin Private File System) helpers — Chrome-first storage for
 * 300 MB source files.
 *
 * The pattern: user drops a 300 MB CSV once → stream it into OPFS →
 * every later session streams it from OPFS into the worker parser.
 * The file never sits in the JS heap, survives reloads, and needs no
 * server. All functions capability-check and throw a clear error where
 * OPFS is unavailable (older Safari/Firefox) so callers can fall back
 * to in-memory File handling.
 */

interface OpfsDirectory {
  getFileHandle(
    name: string,
    options?: { create?: boolean },
  ): Promise<OpfsFileHandle>;
  removeEntry(name: string): Promise<void>;
  keys(): AsyncIterable<string>;
}

interface OpfsFileHandle {
  getFile(): Promise<File>;
  createWritable(): Promise<{
    write(data: BufferSource | Blob | string): Promise<void>;
    close(): Promise<void>;
  }>;
}

async function root(): Promise<OpfsDirectory> {
  const storage = (
    globalThis as { navigator?: { storage?: { getDirectory?: unknown } } }
  ).navigator?.storage;
  if (!storage || typeof storage.getDirectory !== "function") {
    throw new Error(
      "OPFS is not available in this browser. CubeCat targets Chrome for 300 MB datasets; fall back to holding the File in memory.",
    );
  }
  return (storage.getDirectory as () => Promise<OpfsDirectory>).call(storage);
}

export function isOpfsAvailable(): boolean {
  const storage = (
    globalThis as { navigator?: { storage?: { getDirectory?: unknown } } }
  ).navigator?.storage;
  return typeof storage?.getDirectory === "function";
}

/** Stream a File/Blob into OPFS without loading it into the heap. */
export async function saveToOpfs(name: string, source: Blob): Promise<void> {
  const dir = await root();
  const handle = await dir.getFileHandle(name, { create: true });
  const writable = await handle.createWritable();
  try {
    const reader = source.stream().getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) await writable.write(value);
    }
  } finally {
    await writable.close();
  }
}

/** Open a stored file; stream it with file.stream() into parseCsvStream. */
export async function openFromOpfs(name: string): Promise<File> {
  const dir = await root();
  const handle = await dir.getFileHandle(name);
  return handle.getFile();
}

export async function listOpfsFiles(): Promise<string[]> {
  const dir = await root();
  const names: string[] = [];
  for await (const name of dir.keys()) names.push(name);
  return names;
}

export async function deleteFromOpfs(name: string): Promise<void> {
  const dir = await root();
  await dir.removeEntry(name);
}
