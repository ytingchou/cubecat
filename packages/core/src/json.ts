import { TableBuilder, type TableBuilderOptions } from "./builder.js";
import type { ColumnarTable } from "./table.js";

/**
 * Streaming JSON ingest for bulk API extracts.
 *
 * Reality this is built for: a backend that runs one complex Oracle
 * query (minutes) and returns the whole result as a JSON array —
 * worst case ~100 MB, gzip on the wire, no pagination. Calling
 * response.json() on that blocks the main thread for seconds and
 * peaks at 3-5x the payload in heap (row objects + source text),
 * which is what crashes tabs.
 *
 * This parser consumes the body as a stream, extracts one flat row
 * object at a time (string/number/boolean/null values — the shape of
 * an Oracle result set), and feeds the columnar TableBuilder directly.
 * Peak memory is the columnar result plus one network chunk.
 * Decimal columns declared via fieldTypes receive the raw number text,
 * so NUMBER(20,6) precision survives if the API sends them as strings
 * (JSON numbers are Float64 and have already lost it).
 */
export interface JsonStreamOptions {
  /** Column order; defaults to keys of the first row object. */
  fields?: string[];
  fieldTypes?: TableBuilderOptions["fieldTypes"];
  onProgress?: (progress: { rows: number; bytes: number }) => void;
  /**
   * Parse number tokens by hand to recover exact decimal text.
   * Only needed when the API sends NUMBER(p,s) as JSON numbers;
   * if it sends them as strings (recommended), JSON.parse per row
   * is several times faster and equally exact.
   */
  exactDecimalNumbers?: boolean;
}

/** Raw JSON number token, kept as text for exact decimal parsing. */
interface RawNumber { rawNumber: string }
type Scalar = string | boolean | null | RawNumber;

class RowExtractor {
  constructor(private exactNumbers: boolean) {}
  private buffer = "";
  private started = false;
  private depth = 0;
  private inString = false;
  private escaped = false;
  private objectStart = -1;
  private scanFrom = 0;

  /** Feed a text chunk; returns complete top-level row objects. */
  push(chunk: string): Array<Record<string, Scalar>> {
    this.buffer += chunk;
    const rows: Array<Record<string, Scalar>> = [];
    let i = this.scanFrom;
    for (; i < this.buffer.length; i++) {
      const ch = this.buffer[i]!;
      if (this.inString) {
        if (this.escaped) this.escaped = false;
        else if (ch === "\\") this.escaped = true;
        else if (ch === '"') this.inString = false;
        continue;
      }
      if (ch === '"') {
        this.inString = true;
        continue;
      }
      if (!this.started) {
        // JSON array "[{...}]" or NDJSON "{...}\n{...}".
        if (ch === "[") { this.started = true; continue; }
        if (ch === "{") this.started = true;
        else continue;
      }
      if (ch === "{") {
        if (this.depth === 0) this.objectStart = i;
        this.depth++;
      } else if (ch === "}") {
        this.depth--;
        if (this.depth === 0 && this.objectStart >= 0) {
          const text = this.buffer.slice(this.objectStart, i + 1);
          rows.push(this.exactNumbers ? parseFlatObject(text) : JSON.parse(text));
          this.objectStart = -1;
        }
      }
    }
    // Drop consumed prefix, keep any partial object.
    const keepFrom = this.objectStart >= 0 ? this.objectStart : i;
    this.buffer = this.buffer.slice(keepFrom);
    this.scanFrom = this.buffer.length;
    if (this.objectStart >= 0) this.objectStart = 0;
    return rows;
  }
}

/**
 * Parse one flat JSON object. Written by hand (not JSON.parse) so
 * number values keep their raw text for decimal columns.
 */
function parseFlatObject(text: string): Record<string, Scalar> {
  const row: Record<string, Scalar> = {};
  let i = 1;
  const skipWs = () => {
    while (i < text.length) {
      const code = text.charCodeAt(i);
      if (code !== 32 && code !== 9 && code !== 10 && code !== 13) break;
      i++;
    }
  };
  const parseString = (): string => {
    // Fast path: no escapes (the overwhelmingly common case).
    const end = text.indexOf('"', i + 1);
    if (end > 0 && !text.slice(i + 1, end).includes("\\")) {
      const out = text.slice(i + 1, end);
      i = end + 1;
      return out;
    }
    let j = i + 1;
    let out = "";
    while (j < text.length) {
      const ch = text[j]!;
      if (ch === "\\") {
        const esc = text[j + 1]!;
        out +=
          esc === "n" ? "\n"
          : esc === "t" ? "\t"
          : esc === "r" ? "\r"
          : esc === "u" ? String.fromCharCode(parseInt(text.slice(j + 2, j + 6), 16))
          : esc;
        j += esc === "u" ? 6 : 2;
        continue;
      }
      if (ch === '"') break;
      out += ch;
      j++;
    }
    i = j + 1;
    return out;
  };
  skipWs();
  if (text[i] === "}") return row;
  while (i < text.length) {
    skipWs();
    const key = parseString();
    skipWs();
    i++; // ':'
    skipWs();
    const ch = text[i]!;
    if (ch === '"') {
      row[key] = parseString();
    } else if (text.startsWith("null", i)) {
      row[key] = null;
      i += 4;
    } else if (text.startsWith("true", i)) {
      row[key] = true;
      i += 4;
    } else if (text.startsWith("false", i)) {
      row[key] = false;
      i += 5;
    } else {
      // Number: keep raw text in a wrapper the builder can parse
      // exactly for decimal fields; numeric fields convert later.
      let j = i;
      while (j < text.length && "-+0123456789.eE".includes(text[j]!)) j++;
      row[key] = { rawNumber: text.slice(i, j) };
      i = j;
    }
    skipWs();
    if (text[i] === ",") {
      i++;
      continue;
    }
    break;
  }
  return row;
}

export async function tableFromJsonStream(
  stream: AsyncIterable<Uint8Array | string>,
  options: JsonStreamOptions = {},
): Promise<ColumnarTable> {
  const extractor = new RowExtractor(options.exactDecimalNumbers ?? false);
  const decoder = new TextDecoder();
  let builder: TableBuilder | null = null;
  let fields = options.fields ?? null;
  let rows = 0;
  let bytes = 0;

  const ensureBuilder = (firstRow: Record<string, Scalar>) => {
    if (!builder) {
      fields ??= Object.keys(firstRow);
      builder = new TableBuilder(
        fields,
        options.fieldTypes ? { fieldTypes: options.fieldTypes } : {},
      );
    }
    return builder;
  };

  for await (const chunk of stream) {
    bytes += typeof chunk === "string" ? chunk.length : chunk.byteLength;
    const text =
      typeof chunk === "string"
        ? chunk
        : decoder.decode(chunk, { stream: true });
    for (const row of extractor.push(text)) {
      const active = ensureBuilder(row);
      active.appendRow(
        fields!.map((field) => {
          const value = row[field] ?? null;
          if (typeof value === "number") return value;
          if (value !== null && typeof value === "object") {
            // JSON number token: decimal fields parse the raw text
            // exactly; plain numeric fields convert to JS number.
            return options.fieldTypes?.[field]?.type === "decimal"
              ? value.rawNumber
              : Number(value.rawNumber);
          }
          return value;
        }),
      );
      rows++;
    }
    options.onProgress?.({ rows, bytes });
  }
  if (!builder) {
    builder = new TableBuilder(fields ?? []);
  }
  return builder.build();
}

/** Convenience: stream a fetch Response body (gzip handled by fetch). */
export async function tableFromJsonResponse(
  response: Response,
  options: JsonStreamOptions = {},
): Promise<ColumnarTable> {
  if (!response.body) {
    throw new Error("Response has no readable body stream.");
  }
  return tableFromJsonStream(response.body as unknown as AsyncIterable<Uint8Array>, options);
}
