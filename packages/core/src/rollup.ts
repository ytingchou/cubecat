import { deleteFromOpfs, isOpfsAvailable, listOpfsFiles, openFromOpfs, saveToOpfs } from "./opfs.js";
import type { PivotResult, PivotSpec } from "./types.js";

/**
 * Rollup cache: persist an aggregated PivotResult keyed by
 * (dataVersion, spec) so reopening a fixed report skips re-pivoting
 * the full extract. Storage is OPFS when available (survives reload,
 * Chrome-first like the rest of the 300 MB story) with an in-memory
 * LRU in front; without OPFS it degrades to memory-only.
 *
 * Invalidation is by data version, not by time guessing: the caller
 * supplies a version token for the underlying extract (parameter
 * hash, extract timestamp, ETag…). A new version simply misses —
 * stale rollups are never served for new data. An optional TTL
 * additionally expires entries by age. The stored payload embeds the
 * canonical spec JSON and the data version, and both are verified on
 * read, so a hash collision can only cause a miss, never wrong data.
 */

export interface RollupStorage {
  get(key: string): Promise<Uint8Array | null>;
  set(key: string, value: Uint8Array): Promise<void>;
  delete(key: string): Promise<void>;
  /** Keys under a prefix, for clear(). */
  list(prefix: string): Promise<string[]>;
}

export interface RollupCacheOptions {
  /**
   * Version token of the underlying data (extract parameter hash,
   * job id, timestamp…). Required: it is the invalidation key.
   */
  dataVersion: string;
  /** Storage namespace; isolates apps/reports sharing an origin. */
  namespace?: string;
  /** In-memory LRU capacity (entries). Default 32. */
  maxMemoryEntries?: number;
  /** Optional age limit; expired entries miss and are deleted. */
  ttlMs?: number;
  /** Custom storage (tests, non-OPFS hosts). Default: OPFS or memory. */
  storage?: RollupStorage;
  /** Clock injection for tests. */
  now?: () => number;
}

export interface RollupCacheStats {
  hits: number;
  misses: number;
  stores: number;
  /** True when persistent OPFS storage backs this cache. */
  persistent: boolean;
}

const MAGIC = "CCROLL1\n";

interface RollupHeader {
  dataVersion: string;
  specJson: string;
  storedAt: number;
  rowKeys: PivotResult["rowKeys"];
  columnKeys: PivotResult["columnKeys"];
  measureNames: string[];
  exactText?: Array<string | null>;
  rowCount: number;
  columnCount: number;
  hasRowGrandTotal: boolean;
  hasColumnGrandTotal: boolean;
  valuesPosition: PivotResult["valuesPosition"];
  rowKinds: PivotResult["rowKinds"];
  inputRows: number;
  filteredRows: number;
}

/** Stable JSON: object keys sorted recursively, arrays preserved. */
export function canonicalSpecJson(spec: PivotSpec): string {
  const sort = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(sort);
    if (value !== null && typeof value === "object") {
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(value).sort()) {
        const inner = (value as Record<string, unknown>)[key];
        if (inner !== undefined) out[key] = sort(inner);
      }
      return out;
    }
    return value;
  };
  return JSON.stringify(sort(spec));
}

/** FNV-1a 64-bit over UTF-8 — filename-grade hash, verified on read. */
function fnv1a64(text: string): string {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = (1n << 64n) - 1n;
  for (const byte of new TextEncoder().encode(text)) {
    hash ^= BigInt(byte);
    hash = (hash * prime) & mask;
  }
  return hash.toString(16).padStart(16, "0");
}

function serializeRollup(
  result: PivotResult,
  dataVersion: string,
  specJson: string,
  storedAt: number,
): Uint8Array {
  const header: RollupHeader = {
    dataVersion,
    specJson,
    storedAt,
    rowKeys: result.rowKeys,
    columnKeys: result.columnKeys,
    measureNames: result.measureNames,
    ...(result.exactText ? { exactText: result.exactText } : {}),
    rowCount: result.rowCount,
    columnCount: result.columnCount,
    hasRowGrandTotal: result.hasRowGrandTotal,
    hasColumnGrandTotal: result.hasColumnGrandTotal,
    valuesPosition: result.valuesPosition,
    rowKinds: result.rowKinds,
    inputRows: result.stats.inputRows,
    filteredRows: result.stats.filteredRows,
  };
  const headerBytes = new TextEncoder().encode(JSON.stringify(header));
  const cells = new Uint8Array(
    result.cells.buffer,
    result.cells.byteOffset,
    result.cells.byteLength,
  );
  // Layout: magic | u32 header length | header JSON | pad to 8 | cells.
  const headerEnd = MAGIC.length + 4 + headerBytes.length;
  const cellsStart = Math.ceil(headerEnd / 8) * 8;
  const out = new Uint8Array(cellsStart + cells.length);
  out.set(new TextEncoder().encode(MAGIC), 0);
  new DataView(out.buffer).setUint32(MAGIC.length, headerBytes.length, true);
  out.set(headerBytes, MAGIC.length + 4);
  out.set(cells, cellsStart);
  return out;
}

function deserializeRollup(
  bytes: Uint8Array,
  spec: PivotSpec,
  dataVersion: string,
  specJson: string,
): { result: PivotResult; storedAt: number } | null {
  try {
    if (bytes.length < MAGIC.length + 4) return null;
    if (new TextDecoder().decode(bytes.subarray(0, MAGIC.length)) !== MAGIC) {
      return null;
    }
    const headerLength = new DataView(
      bytes.buffer,
      bytes.byteOffset,
      bytes.byteLength,
    ).getUint32(MAGIC.length, true);
    const headerStart = MAGIC.length + 4;
    const header = JSON.parse(
      new TextDecoder().decode(bytes.subarray(headerStart, headerStart + headerLength)),
    ) as RollupHeader;
    // Collision / version guard: never serve another spec's rollup.
    if (header.dataVersion !== dataVersion || header.specJson !== specJson) {
      return null;
    }
    const cellsStart = Math.ceil((headerStart + headerLength) / 8) * 8;
    const cellCount = header.rowCount * header.columnCount;
    const cellBytes = bytes.subarray(cellsStart, cellsStart + cellCount * 8);
    if (cellBytes.length !== cellCount * 8) return null;
    // Copy into a fresh aligned buffer; the cached bytes stay immutable.
    const cells = new Float64Array(cellCount); // budget-exempt: bounded by stored payload length (checked above)
    new Uint8Array(cells.buffer).set(cellBytes);
    return {
      storedAt: header.storedAt,
      result: {
        spec,
        rowKeys: header.rowKeys,
        columnKeys: header.columnKeys,
        measureNames: header.measureNames,
        cells,
        ...(header.exactText ? { exactText: header.exactText } : {}),
        rowCount: header.rowCount,
        columnCount: header.columnCount,
        hasRowGrandTotal: header.hasRowGrandTotal,
        hasColumnGrandTotal: header.hasColumnGrandTotal,
        valuesPosition: header.valuesPosition,
        rowKinds: header.rowKinds,
        stats: {
          inputRows: header.inputRows,
          filteredRows: header.filteredRows,
          computeMs: 0, // cache hit: no aggregation happened
          resultBytes: cells.byteLength,
        },
      },
    };
  } catch {
    return null; // corrupt entry = miss, never a crash
  }
}

class MemoryStorage implements RollupStorage {
  private readonly map = new Map<string, Uint8Array>();
  async get(key: string): Promise<Uint8Array | null> {
    return this.map.get(key) ?? null;
  }
  async set(key: string, value: Uint8Array): Promise<void> {
    this.map.set(key, value);
  }
  async delete(key: string): Promise<void> {
    this.map.delete(key);
  }
  async list(prefix: string): Promise<string[]> {
    return [...this.map.keys()].filter((k) => k.startsWith(prefix));
  }
}

class OpfsStorage implements RollupStorage {
  async get(key: string): Promise<Uint8Array | null> {
    try {
      const file = await openFromOpfs(key);
      return new Uint8Array(await file.arrayBuffer());
    } catch {
      return null;
    }
  }
  async set(key: string, value: Uint8Array): Promise<void> {
    await saveToOpfs(key, new Blob([value as BlobPart]));
  }
  async delete(key: string): Promise<void> {
    try {
      await deleteFromOpfs(key);
    } catch {
      /* already gone */
    }
  }
  async list(prefix: string): Promise<string[]> {
    return (await listOpfsFiles()).filter((k) => k.startsWith(prefix));
  }
}

export class RollupCache {
  readonly stats: RollupCacheStats;
  private readonly dataVersion: string;
  private readonly prefix: string;
  private readonly maxMemoryEntries: number;
  private readonly ttlMs: number | undefined;
  private readonly storage: RollupStorage;
  private readonly now: () => number;
  /** LRU of serialized payloads in front of persistent storage. */
  private readonly memory = new Map<string, Uint8Array>();

  constructor(options: RollupCacheOptions) {
    if (!options.dataVersion) {
      throw new Error(
        "RollupCache requires dataVersion: it is the invalidation key for the underlying extract.",
      );
    }
    this.dataVersion = options.dataVersion;
    const namespace = (options.namespace ?? "cubecat-rollup").replace(
      /[^a-zA-Z0-9._-]/g,
      "_",
    );
    this.prefix = `${namespace}-`;
    this.maxMemoryEntries = options.maxMemoryEntries ?? 32;
    this.ttlMs = options.ttlMs;
    this.now = options.now ?? Date.now;
    const persistent = !options.storage && isOpfsAvailable();
    this.storage = options.storage ?? (persistent ? new OpfsStorage() : new MemoryStorage());
    this.stats = { hits: 0, misses: 0, stores: 0, persistent };
  }

  private keyFor(specJson: string): string {
    return `${this.prefix}${fnv1a64(`${this.dataVersion}\n${specJson}`)}.rollup`;
  }

  async get(spec: PivotSpec): Promise<PivotResult | null> {
    const specJson = canonicalSpecJson(spec);
    const key = this.keyFor(specJson);
    let bytes = this.memory.get(key) ?? null;
    if (bytes) {
      // LRU touch.
      this.memory.delete(key);
      this.memory.set(key, bytes);
    } else {
      bytes = await this.storage.get(key);
      if (bytes) this.remember(key, bytes);
    }
    if (!bytes) {
      this.stats.misses++;
      return null;
    }
    const decoded = deserializeRollup(bytes, spec, this.dataVersion, specJson);
    if (!decoded) {
      this.stats.misses++;
      await this.evict(key);
      return null;
    }
    if (this.ttlMs !== undefined && this.now() - decoded.storedAt > this.ttlMs) {
      this.stats.misses++;
      await this.evict(key);
      return null;
    }
    this.stats.hits++;
    return decoded.result;
  }

  async set(spec: PivotSpec, result: PivotResult): Promise<void> {
    const specJson = canonicalSpecJson(spec);
    const key = this.keyFor(specJson);
    const bytes = serializeRollup(result, this.dataVersion, specJson, this.now());
    this.remember(key, bytes);
    await this.storage.set(key, bytes);
    this.stats.stores++;
  }

  /** Cache-aside: return the rollup, or compute, store, and return it. */
  async getOrCompute(
    spec: PivotSpec,
    compute: () => PivotResult | Promise<PivotResult>,
  ): Promise<{ result: PivotResult; cached: boolean }> {
    const hit = await this.get(spec);
    if (hit) return { result: hit, cached: true };
    const result = await compute();
    await this.set(spec, result);
    return { result, cached: false };
  }

  /** Drop every rollup in this namespace (all data versions). */
  async clear(): Promise<void> {
    this.memory.clear();
    for (const key of await this.storage.list(this.prefix)) {
      await this.storage.delete(key);
    }
  }

  private remember(key: string, bytes: Uint8Array): void {
    this.memory.delete(key);
    this.memory.set(key, bytes);
    while (this.memory.size > this.maxMemoryEntries) {
      const oldest = this.memory.keys().next().value;
      if (oldest === undefined) break;
      this.memory.delete(oldest);
    }
  }

  private async evict(key: string): Promise<void> {
    this.memory.delete(key);
    await this.storage.delete(key);
  }
}
