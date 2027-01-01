import { TableBuilder, type TableBuilderOptions } from "./builder.js";
import type { ColumnarTable } from "./table.js";

export interface CsvOptions {
  delimiter?: string;
  hasHeader?: boolean;
  /** Field names when hasHeader is false; defaults to col1..colN. */
  fields?: string[];
  /** Declared types, e.g. Oracle NUMBER(20,6) decimal columns. */
  fieldTypes?: TableBuilderOptions["fieldTypes"];
  onProgress?: (progress: { rows: number; bytes: number }) => void;
  progressEveryRows?: number;
}

/**
 * Streaming CSV → ColumnarTable.
 *
 * The parser is a resumable state machine fed by decoded text chunks:
 * quoted fields, embedded commas/newlines, escaped quotes ("") and CRLF
 * all survive chunk boundaries at any byte offset. Rows are encoded into
 * columnar chunks as they complete; the source text is never retained.
 * Feed it a File stream, an OPFS file stream, or a fetch body — in a
 * worker, a 300 MB CSV parses without touching the main thread.
 */
export async function parseCsvStream(
  source: AsyncIterable<Uint8Array> | ReadableStream<Uint8Array>,
  options: CsvOptions = {},
): Promise<ColumnarTable> {
  const parser = new CsvParser(options);
  const decoder = new TextDecoder("utf-8");
  let bytes = 0;
  for await (const chunk of asAsyncIterable(source)) {
    bytes += chunk.byteLength;
    parser.feed(decoder.decode(chunk, { stream: true }), bytes);
  }
  parser.feed(decoder.decode(), bytes);
  return parser.finish(bytes);
}

export function parseCsvText(text: string, options: CsvOptions = {}): ColumnarTable {
  const parser = new CsvParser(options);
  parser.feed(text, text.length);
  return parser.finish(text.length);
}

async function* asAsyncIterable(
  source: AsyncIterable<Uint8Array> | ReadableStream<Uint8Array>,
): AsyncIterable<Uint8Array> {
  if (Symbol.asyncIterator in source) {
    yield* source as AsyncIterable<Uint8Array>;
    return;
  }
  const reader = (source as ReadableStream<Uint8Array>).getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) yield value;
    }
  } finally {
    reader.releaseLock();
  }
}

class CsvParser {
  private readonly delimiter: string;
  private readonly hasHeader: boolean;
  private readonly options: CsvOptions;
  private builder: TableBuilder | null = null;
  private fieldParts: string[] = [];
  private row: string[] = [];
  private inQuotes = false;
  private quotePending = false; // saw '"' inside quotes; next char decides
  private fieldStarted = false;
  private skipLf = false; // just consumed '\r'
  private rows = 0;

  constructor(options: CsvOptions) {
    this.options = options;
    this.delimiter = options.delimiter ?? ",";
    this.hasHeader = options.hasHeader ?? true;
  }

  feed(text: string, bytesSoFar: number): void {
    // Fast path: whole unquoted lines (the overwhelmingly common CSV)
    // split in one native call instead of the char state machine.
    // Only when parser state is clean at a line boundary.
    if (
      !this.inQuotes &&
      !this.quotePending &&
      !this.fieldStarted &&
      this.row.length === 0 &&
      this.fieldParts.length === 0
    ) {
      let start = 0;
      for (;;) {
        const nl = text.indexOf("\n", start);
        if (nl === -1) break;
        let line = text.slice(start, nl);
        if (line.endsWith("\r")) line = line.slice(0, -1);
        if (line.includes('"')) break;
        this.row = line.split(this.delimiter);
        this.endRow(bytesSoFar);
        start = nl + 1;
      }
      if (start > 0) {
        text = text.slice(start);
        if (text.length === 0) return;
      }
    }
    let i = 0;
    const n = text.length;
    while (i < n) {
      if (this.quotePending) {
        this.quotePending = false;
        if (text[i] === '"') {
          this.fieldParts.push('"');
          i++;
          continue;
        }
        this.inQuotes = false;
        // fall through: current char is delimiter/newline/etc.
      }
      if (this.inQuotes) {
        const next = text.indexOf('"', i);
        if (next === -1) {
          this.fieldParts.push(text.slice(i));
          i = n;
        } else {
          this.fieldParts.push(text.slice(i, next));
          this.quotePending = true;
          i = next + 1;
        }
        continue;
      }
      const ch = text[i]!;
      if (this.skipLf) {
        this.skipLf = false;
        if (ch === "\n") {
          i++;
          continue;
        }
      }
      if (ch === '"' && !this.fieldStarted) {
        this.inQuotes = true;
        this.fieldStarted = true;
        i++;
      } else if (ch === this.delimiter) {
        this.endField();
        i++;
      } else if (ch === "\n" || ch === "\r") {
        this.endField();
        this.endRow(bytesSoFar);
        if (ch === "\r") this.skipLf = true;
        i++;
      } else {
        // Consume a run of ordinary characters in one slice.
        let j = i + 1;
        while (j < n) {
          const c = text[j]!;
          if (c === this.delimiter || c === "\n" || c === "\r" || c === '"') break;
          j++;
        }
        this.fieldParts.push(text.slice(i, j));
        this.fieldStarted = true;
        i = j;
      }
    }
  }

  finish(bytes: number): ColumnarTable {
    if (this.fieldStarted || this.row.length > 0 || this.fieldParts.length > 0) {
      this.endField();
      this.endRow(bytes);
    }
    if (!this.builder) {
      const fields = this.options.fields ?? [];
      this.builder = new TableBuilder(fields, this.options.fieldTypes ? { fieldTypes: this.options.fieldTypes } : {});
    }
    this.options.onProgress?.({ rows: this.rows, bytes });
    return this.builder.build();
  }

  private endField(): void {
    this.row.push(this.fieldParts.join(""));
    this.fieldParts = [];
    this.fieldStarted = false;
  }

  private endRow(bytes: number): void {
    const row = this.row;
    this.row = [];
    if (row.length === 1 && row[0] === "" && this.builder === null && !this.hasHeader) {
      return; // leading blank line
    }
    if (!this.builder) {
      const fields = this.hasHeader
        ? dedupe(row.map((h, i) => h.trim() || `col${i + 1}`))
        : (this.options.fields ?? row.map((_, i) => `col${i + 1}`));
      this.builder = new TableBuilder(fields, this.options.fieldTypes ? { fieldTypes: this.options.fieldTypes } : {});
      if (this.hasHeader) return;
    }
    // Skip fully blank lines inside the file.
    if (row.length === 1 && row[0] === "") return;
    this.builder.appendStringRow(row);
    this.rows++;
    const every = this.options.progressEveryRows ?? 50_000;
    if (this.rows % every === 0) {
      this.options.onProgress?.({ rows: this.rows, bytes });
    }
  }
}

function dedupe(names: string[]): string[] {
  const seen = new Map<string, number>();
  return names.map((name) => {
    const count = seen.get(name) ?? 0;
    seen.set(name, count + 1);
    return count === 0 ? name : `${name}_${count + 1}`;
  });
}
