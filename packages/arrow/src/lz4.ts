/**
 * Minimal LZ4 frame decoder (RFC: lz4_Frame_format.md).
 *
 * apache-arrow JS ships the IPC compression *registry* but no codec:
 * reading an LZ4_FRAME stream throws "codec not found" until the host
 * registers one. CubeCat registers this decoder from fromArrowIPC so
 * BFF-produced Arrow+LZ4 works out of the box with zero extra deps.
 *
 * Supports standard frames (independent or linked blocks, optional
 * block/content checksums and content size) and skippable frames.
 * Checksums are verified with xxHash32 — a corrupt frame must fail
 * loudly, never silently feed wrong buffers into the pivot kernel.
 */

const FRAME_MAGIC = 0x184d2204;
const SKIPPABLE_MAGIC_MIN = 0x184d2a50;
const SKIPPABLE_MAGIC_MAX = 0x184d2a5f;
const BLOCK_MAX_SIZES = [0, 0, 0, 0, 64 * 1024, 256 * 1024, 1024 * 1024, 4 * 1024 * 1024];

function readU32LE(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset]! |
      (bytes[offset + 1]! << 8) |
      (bytes[offset + 2]! << 16) |
      (bytes[offset + 3]! << 24)) >>>
    0
  );
}

/** xxHash32, seed 0 — the checksum LZ4 frames use. */
export function xxhash32(bytes: Uint8Array, seed = 0): number {
  const PRIME32_1 = 0x9e3779b1;
  const PRIME32_2 = 0x85ebca77;
  const PRIME32_3 = 0xc2b2ae3d;
  const PRIME32_4 = 0x27d4eb2f;
  const PRIME32_5 = 0x165667b1;
  const rotl = (x: number, r: number): number => ((x << r) | (x >>> (32 - r))) >>> 0;
  const round = (acc: number, input: number): number =>
    Math.imul(rotl((acc + Math.imul(input, PRIME32_2)) >>> 0, 13), PRIME32_1) >>> 0;

  const len = bytes.length;
  let pos = 0;
  let hash: number;
  if (len >= 16) {
    let v1 = (seed + PRIME32_1 + PRIME32_2) >>> 0;
    let v2 = (seed + PRIME32_2) >>> 0;
    let v3 = seed >>> 0;
    let v4 = (seed - PRIME32_1) >>> 0;
    const limit = len - 16;
    while (pos <= limit) {
      v1 = round(v1, readU32LE(bytes, pos));
      v2 = round(v2, readU32LE(bytes, pos + 4));
      v3 = round(v3, readU32LE(bytes, pos + 8));
      v4 = round(v4, readU32LE(bytes, pos + 12));
      pos += 16;
    }
    // XXH32 convergence is a plain rotated sum — the mergeRound
    // step belongs to XXH64, not here.
    hash =
      (rotl(v1, 1) + rotl(v2, 7) + rotl(v3, 12) + rotl(v4, 18)) >>> 0;
  } else {
    hash = (seed + PRIME32_5) >>> 0;
  }
  hash = (hash + len) >>> 0;
  while (pos + 4 <= len) {
    hash = (hash + Math.imul(readU32LE(bytes, pos), PRIME32_3)) >>> 0;
    hash = Math.imul(rotl(hash, 17), PRIME32_4) >>> 0;
    pos += 4;
  }
  while (pos < len) {
    hash = (hash + Math.imul(bytes[pos]!, PRIME32_5)) >>> 0;
    hash = Math.imul(rotl(hash, 11), PRIME32_1) >>> 0;
    pos++;
  }
  hash ^= hash >>> 15;
  hash = Math.imul(hash, PRIME32_2) >>> 0;
  hash ^= hash >>> 13;
  hash = Math.imul(hash, PRIME32_3) >>> 0;
  hash ^= hash >>> 16;
  return hash >>> 0;
}

class OutputBuffer {
  private buffer: Uint8Array;
  length = 0;

  constructor(capacity: number) {
    this.buffer = new Uint8Array(Math.max(64, capacity));
  }

  ensure(extra: number): void {
    const needed = this.length + extra;
    if (needed <= this.buffer.length) return;
    let capacity = this.buffer.length;
    while (capacity < needed) capacity *= 2;
    const next = new Uint8Array(capacity);
    next.set(this.buffer.subarray(0, this.length));
    this.buffer = next;
  }

  append(bytes: Uint8Array): void {
    this.ensure(bytes.length);
    this.buffer.set(bytes, this.length);
    this.length += bytes.length;
  }

  /** Raw view for block decoding; call ensure() first. */
  get raw(): Uint8Array {
    return this.buffer;
  }

  finish(): Uint8Array {
    return this.buffer.slice(0, this.length);
  }
}

/**
 * Decode one LZ4 block into `out` at out.length. Matches may reference
 * up to 64 KiB of previously decoded output (linked blocks), so the
 * whole frame output stays addressable while decoding.
 */
function decodeBlock(
  src: Uint8Array,
  srcStart: number,
  srcEnd: number,
  out: OutputBuffer,
  blockMaxSize: number,
): void {
  let pos = srcStart;
  const blockStart = out.length;
  while (pos < srcEnd) {
    const token = src[pos++]!;
    let literalLength = token >>> 4;
    if (literalLength === 15) {
      let extra: number;
      do {
        if (pos >= srcEnd) throw new Error("LZ4: truncated literal length");
        extra = src[pos++]!;
        literalLength += extra;
      } while (extra === 255);
    }
    if (pos + literalLength > srcEnd) {
      throw new Error("LZ4: literal run overruns block");
    }
    out.append(src.subarray(pos, pos + literalLength));
    pos += literalLength;
    if (pos >= srcEnd) break; // last sequence: literals only

    if (pos + 2 > srcEnd) throw new Error("LZ4: truncated match offset");
    const offset = src[pos]! | (src[pos + 1]! << 8);
    pos += 2;
    if (offset === 0 || offset > out.length) {
      throw new Error(`LZ4: invalid match offset ${offset}`);
    }
    let matchLength = token & 0x0f;
    if (matchLength === 15) {
      let extra: number;
      do {
        if (pos >= srcEnd) throw new Error("LZ4: truncated match length");
        extra = src[pos++]!;
        matchLength += extra;
      } while (extra === 255);
    }
    matchLength += 4;
    if (out.length - blockStart + matchLength > blockMaxSize) {
      throw new Error("LZ4: block exceeds declared max size");
    }
    out.ensure(matchLength);
    const raw = out.raw;
    let from = out.length - offset;
    for (let i = 0; i < matchLength; i++) {
      raw[out.length + i] = raw[from + i]!;
    }
    out.length += matchLength;
  }
  if (out.length - blockStart > blockMaxSize) {
    throw new Error("LZ4: block exceeds declared max size");
  }
}

/** Decode a complete LZ4 frame (Arrow IPC compresses each buffer as one). */
export function decodeLz4Frame(input: Uint8Array): Uint8Array {
  let pos = 0;
  const out = new OutputBuffer(input.length * 3);

  while (pos < input.length) {
    if (pos + 4 > input.length) throw new Error("LZ4: truncated frame magic");
    const magic = readU32LE(input, pos);
    pos += 4;
    if (magic >= SKIPPABLE_MAGIC_MIN && magic <= SKIPPABLE_MAGIC_MAX) {
      if (pos + 4 > input.length) throw new Error("LZ4: truncated skippable frame");
      const skip = readU32LE(input, pos);
      pos += 4 + skip;
      if (pos > input.length) throw new Error("LZ4: skippable frame overruns input");
      continue;
    }
    if (magic !== FRAME_MAGIC) {
      throw new Error(`LZ4: bad frame magic 0x${magic.toString(16)}`);
    }
    if (pos + 2 > input.length) throw new Error("LZ4: truncated frame header");
    const headerStart = pos;
    const flg = input[pos++]!;
    const bd = input[pos++]!;
    const version = flg >>> 6;
    if (version !== 1) throw new Error(`LZ4: unsupported frame version ${version}`);
    const blockChecksum = (flg & 0x10) !== 0;
    const hasContentSize = (flg & 0x08) !== 0;
    const contentChecksum = (flg & 0x04) !== 0;
    const hasDictId = (flg & 0x01) !== 0;
    const blockMaxSize = BLOCK_MAX_SIZES[(bd >>> 4) & 0x07]!;
    if (blockMaxSize === 0) throw new Error("LZ4: invalid block max size");
    let contentSize = -1;
    if (hasContentSize) {
      if (pos + 8 > input.length) throw new Error("LZ4: truncated content size");
      const low = readU32LE(input, pos);
      const high = readU32LE(input, pos + 4);
      contentSize = high * 2 ** 32 + low;
      pos += 8;
    }
    if (hasDictId) pos += 4;
    if (pos >= input.length) throw new Error("LZ4: truncated header checksum");
    const headerChecksum = input[pos++]!;
    const expectedHeaderChecksum =
      (xxhash32(input.subarray(headerStart, pos - 1)) >>> 8) & 0xff;
    if (headerChecksum !== expectedHeaderChecksum) {
      throw new Error("LZ4: header checksum mismatch");
    }

    const frameStart = out.length;
    for (;;) {
      if (pos + 4 > input.length) throw new Error("LZ4: truncated block size");
      const blockSizeField = readU32LE(input, pos);
      pos += 4;
      if (blockSizeField === 0) break; // EndMark
      const uncompressed = (blockSizeField & 0x80000000) !== 0;
      const blockSize = blockSizeField & 0x7fffffff;
      if (blockSize > blockMaxSize) {
        throw new Error("LZ4: compressed block exceeds max size");
      }
      if (pos + blockSize > input.length) {
        throw new Error("LZ4: block overruns input");
      }
      const blockStart = pos;
      const block = input.subarray(pos, pos + blockSize);
      pos += blockSize;
      if (blockChecksum) {
        if (pos + 4 > input.length) throw new Error("LZ4: truncated block checksum");
        const stored = readU32LE(input, pos);
        pos += 4;
        if (stored !== xxhash32(block)) {
          throw new Error("LZ4: block checksum mismatch");
        }
      }
      if (uncompressed) out.append(block);
      else decodeBlock(input, blockStart, blockStart + blockSize, out, blockMaxSize);
    }
    if (contentSize >= 0 && out.length - frameStart !== contentSize) {
      throw new Error("LZ4: content size mismatch");
    }
    if (contentChecksum) {
      if (pos + 4 > input.length) throw new Error("LZ4: truncated content checksum");
      const stored = readU32LE(input, pos);
      pos += 4;
      if (stored !== xxhash32(out.raw.subarray(frameStart, out.length))) {
        throw new Error("LZ4: content checksum mismatch");
      }
    }
  }
  return out.finish();
}
