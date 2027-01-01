/**
 * Mini Excel formula engine for the demos.
 *
 * Supports cell refs (A1, $A$1), ranges (A1:B9), arithmetic, comparison,
 * concatenation, and the functions a complex workbook actually uses:
 * SUM AVERAGE MIN MAX COUNT COUNTA IF IFERROR AND OR NOT ROUND ABS
 * VLOOKUP INDEX MATCH SUMIF SUMIFS COUNTIF COUNTIFS.
 * Errors render as Excel does: #DIV/0! #VALUE! #REF! #N/A.
 */

export type CellValue = number | string | boolean | null;
export type SheetData = Record<string, string>; // ref -> raw input ("=SUM(A1:A9)" or literal)

export function colName(index: number): string {
  let name = "";
  let n = index;
  do {
    name = String.fromCharCode(65 + (n % 26)) + name;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return name;
}

export function parseRef(ref: string): { col: number; row: number } {
  const match = ref.replace(/\$/g, "").match(/^([A-Z]+)(\d+)$/)!;
  let col = 0;
  for (const ch of match[1]!) col = col * 26 + (ch.charCodeAt(0) - 64);
  return { col: col - 1, row: Number(match[2]) - 1 };
}

export function refOf(col: number, row: number): string {
  return `${colName(col)}${row + 1}`;
}

class ExcelError extends Error {
  constructor(public code: string) {
    super(code);
  }
}

interface Token {
  kind: "num" | "str" | "ref" | "range" | "name" | "op" | "lparen" | "rparen" | "comma";
  text: string;
}

function tokenize(formula: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < formula.length) {
    const ch = formula[i]!;
    if (ch === " " || ch === "\t") { i++; continue; }
    if (ch === '"') {
      let j = i + 1;
      let text = "";
      while (j < formula.length) {
        if (formula[j] === '"') {
          if (formula[j + 1] === '"') { text += '"'; j += 2; continue; }
          break;
        }
        text += formula[j++];
      }
      tokens.push({ kind: "str", text });
      i = j + 1;
      continue;
    }
    const rest = formula.slice(i);
    const range = rest.match(/^\$?[A-Za-z]+\$?\d+:\$?[A-Za-z]+\$?\d+/);
    if (range) { tokens.push({ kind: "range", text: range[0].toUpperCase() }); i += range[0].length; continue; }
    const ref = rest.match(/^\$?[A-Za-z]+\$?\d+(?![\d(])/);
    if (ref) { tokens.push({ kind: "ref", text: ref[0].toUpperCase() }); i += ref[0].length; continue; }
    const num = rest.match(/^\d+\.?\d*(?:[eE][+-]?\d+)?|^\.\d+/);
    if (num) { tokens.push({ kind: "num", text: num[0] }); i += num[0].length; continue; }
    const name = rest.match(/^[A-Za-z][A-Za-z0-9.]*/);
    if (name) { tokens.push({ kind: "name", text: name[0].toUpperCase() }); i += name[0].length; continue; }
    const two = rest.slice(0, 2);
    if (["<=", ">=", "<>"].includes(two)) { tokens.push({ kind: "op", text: two }); i += 2; continue; }
    if ("+-*/^%=<>&".includes(ch)) { tokens.push({ kind: "op", text: ch }); i++; continue; }
    if (ch === "(") { tokens.push({ kind: "lparen", text: ch }); i++; continue; }
    if (ch === ")") { tokens.push({ kind: "rparen", text: ch }); i++; continue; }
    if (ch === ",") { tokens.push({ kind: "comma", text: ch }); i++; continue; }
    throw new ExcelError("#VALUE!");
  }
  return tokens;
}

type Node =
  | { kind: "num"; value: number }
  | { kind: "str"; value: string }
  | { kind: "ref"; ref: string }
  | { kind: "range"; from: string; to: string }
  | { kind: "call"; name: string; args: Node[] }
  | { kind: "bin"; op: string; left: Node; right: Node }
  | { kind: "neg"; expr: Node }
  | { kind: "pct"; expr: Node };

class Parser {
  private pos = 0;
  constructor(private tokens: Token[]) {}

  parse(): Node {
    const node = this.comparison();
    if (this.pos < this.tokens.length) throw new ExcelError("#VALUE!");
    return node;
  }
  private peek(): Token | undefined { return this.tokens[this.pos]; }
  private next(): Token { return this.tokens[this.pos++]!; }

  private comparison(): Node {
    let left = this.concat();
    while (this.peek()?.kind === "op" && ["=", "<>", "<", ">", "<=", ">="].includes(this.peek()!.text)) {
      const op = this.next().text;
      left = { kind: "bin", op, left, right: this.concat() };
    }
    return left;
  }
  private concat(): Node {
    let left = this.addSub();
    while (this.peek()?.text === "&") {
      this.next();
      left = { kind: "bin", op: "&", left, right: this.addSub() };
    }
    return left;
  }
  private addSub(): Node {
    let left = this.mulDiv();
    while (this.peek()?.text === "+" || this.peek()?.text === "-") {
      const op = this.next().text;
      left = { kind: "bin", op, left, right: this.mulDiv() };
    }
    return left;
  }
  private mulDiv(): Node {
    let left = this.power();
    while (this.peek()?.text === "*" || this.peek()?.text === "/") {
      const op = this.next().text;
      left = { kind: "bin", op, left, right: this.power() };
    }
    return left;
  }
  private power(): Node {
    const base = this.postfix();
    if (this.peek()?.text === "^") {
      this.next();
      return { kind: "bin", op: "^", left: base, right: this.power() };
    }
    return base;
  }
  private postfix(): Node {
    let node = this.unary();
    while (this.peek()?.text === "%") {
      this.next();
      node = { kind: "pct", expr: node };
    }
    return node;
  }
  private unary(): Node {
    if (this.peek()?.text === "-") { this.next(); return { kind: "neg", expr: this.unary() }; }
    if (this.peek()?.text === "+") { this.next(); return this.unary(); }
    return this.primary();
  }
  private primary(): Node {
    const token = this.next();
    if (!token) throw new ExcelError("#VALUE!");
    if (token.kind === "num") return { kind: "num", value: Number(token.text) };
    if (token.kind === "str") return { kind: "str", value: token.text };
    if (token.kind === "ref") return { kind: "ref", ref: token.text.replace(/\$/g, "") };
    if (token.kind === "range") {
      const [from, to] = token.text.replace(/\$/g, "").split(":");
      return { kind: "range", from: from!, to: to! };
    }
    if (token.kind === "name") {
      if (token.text === "TRUE") return { kind: "num", value: 1 };
      if (token.text === "FALSE") return { kind: "num", value: 0 };
      if (this.peek()?.kind !== "lparen") throw new ExcelError("#NAME?");
      this.next();
      const args: Node[] = [];
      if (this.peek()?.kind !== "rparen") {
        args.push(this.comparison());
        while (this.peek()?.kind === "comma") {
          this.next();
          args.push(this.comparison());
        }
      }
      if (this.next()?.kind !== "rparen") throw new ExcelError("#VALUE!");
      return { kind: "call", name: token.text, args };
    }
    if (token.kind === "lparen") {
      const node = this.comparison();
      if (this.next()?.kind !== "rparen") throw new ExcelError("#VALUE!");
      return node;
    }
    throw new ExcelError("#VALUE!");
  }
}

export class Sheet {
  private cache = new Map<string, CellValue>();
  private visiting = new Set<string>();

  constructor(private data: SheetData) {}

  raw(ref: string): string {
    return this.data[ref] ?? "";
  }

  /** Evaluated value; formulas compute recursively with cycle guard. */
  value(ref: string): CellValue {
    if (this.cache.has(ref)) return this.cache.get(ref)!;
    const raw = this.data[ref];
    if (raw === undefined || raw === "") return null;
    if (this.visiting.has(ref)) return "#CIRC!";
    this.visiting.add(ref);
    let result: CellValue;
    try {
      if (raw.startsWith("=")) {
        result = this.evalNode(new Parser(tokenize(raw.slice(1))).parse());
      } else if (/^-?\d+\.?\d*%$/.test(raw.trim())) {
        result = Number(raw.trim().slice(0, -1)) / 100;
      } else if (/^-?\d+\.?\d*$/.test(raw.trim())) {
        result = Number(raw);
      } else {
        result = raw;
      }
    } catch (error) {
      result = error instanceof ExcelError ? error.code : "#VALUE!";
    }
    this.visiting.delete(ref);
    this.cache.set(ref, result);
    return result;
  }

  private rangeValues(from: string, to: string): CellValue[] {
    const a = parseRef(from);
    const b = parseRef(to);
    const values: CellValue[] = [];
    for (let row = Math.min(a.row, b.row); row <= Math.max(a.row, b.row); row++) {
      for (let col = Math.min(a.col, b.col); col <= Math.max(a.col, b.col); col++) {
        values.push(this.value(refOf(col, row)));
      }
    }
    return values;
  }

  private num(value: CellValue): number {
    if (typeof value === "number") return value;
    if (typeof value === "boolean") return value ? 1 : 0;
    if (value === null) return 0;
    if (typeof value === "string" && value.startsWith("#")) throw new ExcelError(value);
    const parsed = Number(value);
    if (Number.isNaN(parsed)) throw new ExcelError("#VALUE!");
    return parsed;
  }

  private flatten(node: Node): CellValue[] {
    if (node.kind === "range") return this.rangeValues(node.from, node.to);
    return [this.evalNode(node)];
  }

  private evalNode(node: Node): CellValue {
    switch (node.kind) {
      case "num": return node.value;
      case "str": return node.value;
      case "ref": return this.value(node.ref);
      case "range": throw new ExcelError("#VALUE!");
      case "neg": return -this.num(this.evalNode(node.expr));
      case "pct": return this.num(this.evalNode(node.expr)) / 100;
      case "bin": return this.evalBin(node);
      case "call": return this.evalCall(node);
    }
  }

  private evalBin(node: Extract<Node, { kind: "bin" }>): CellValue {
    const left = this.evalNode(node.left);
    const right = this.evalNode(node.right);
    switch (node.op) {
      case "&": return `${left ?? ""}${right ?? ""}`;
      case "+": return this.num(left) + this.num(right);
      case "-": return this.num(left) - this.num(right);
      case "*": return this.num(left) * this.num(right);
      case "/": {
        const divisor = this.num(right);
        if (divisor === 0) throw new ExcelError("#DIV/0!");
        return this.num(left) / divisor;
      }
      case "^": return Math.pow(this.num(left), this.num(right));
      case "=": return left === right || String(left) === String(right);
      case "<>": return !(left === right || String(left) === String(right));
      case "<": return this.num(left) < this.num(right);
      case ">": return this.num(left) > this.num(right);
      case "<=": return this.num(left) <= this.num(right);
      case ">=": return this.num(left) >= this.num(right);
      default: throw new ExcelError("#VALUE!");
    }
  }

  private matches(value: CellValue, criteria: CellValue): boolean {
    if (typeof criteria === "string") {
      const match = criteria.match(/^(>=|<=|<>|>|<|=)(.*)$/);
      if (match) {
        const [, op, operand] = match;
        const target = operand.endsWith("%")
          ? Number(operand.slice(0, -1)) / 100
          : Number(operand);
        const actual = typeof value === "number" ? value : Number(value);
        if (!Number.isNaN(target) && !Number.isNaN(actual)) {
          switch (op) {
            case ">": return actual > target;
            case "<": return actual < target;
            case ">=": return actual >= target;
            case "<=": return actual <= target;
            case "=": return actual === target;
            case "<>": return actual !== target;
          }
        }
        if (op === "=") return String(value) === operand;
        if (op === "<>") return String(value) !== operand;
      }
      return String(value ?? "").toLowerCase() === criteria.toLowerCase();
    }
    return value === criteria;
  }

  private evalCall(node: Extract<Node, { kind: "call" }>): CellValue {
    const { name, args } = node;
    const numbers = (list: Node[]) =>
      list.flatMap((arg) => this.flatten(arg))
        .filter((v): v is number => typeof v === "number");
    switch (name) {
      case "SUM": return numbers(args).reduce((a, b) => a + b, 0);
      case "AVERAGE": {
        const list = numbers(args);
        if (list.length === 0) throw new ExcelError("#DIV/0!");
        return list.reduce((a, b) => a + b, 0) / list.length;
      }
      case "MIN": return Math.min(...numbers(args));
      case "MAX": return Math.max(...numbers(args));
      case "COUNT": return numbers(args).length;
      case "COUNTA":
        return args.flatMap((arg) => this.flatten(arg))
          .filter((v) => v !== null && v !== "").length;
      case "IF": {
        const condition = this.evalNode(args[0]!);
        const truthy = condition === true || (typeof condition === "number" && condition !== 0);
        return truthy
          ? this.evalNode(args[1]!)
          : args[2]
            ? this.evalNode(args[2])
            : false;
      }
      case "IFERROR": {
        try {
          const value = this.evalNode(args[0]!);
          if (typeof value === "string" && value.startsWith("#")) throw new ExcelError(value);
          return value;
        } catch {
          return this.evalNode(args[1]!);
        }
      }
      case "AND": return args.every((a) => { const v = this.evalNode(a); return v === true || (typeof v === "number" && v !== 0); });
      case "OR": return args.some((a) => { const v = this.evalNode(a); return v === true || (typeof v === "number" && v !== 0); });
      case "NOT": { const v = this.evalNode(args[0]!); return !(v === true || (typeof v === "number" && v !== 0)); }
      case "ROUND": {
        const digits = args[1] ? this.num(this.evalNode(args[1])) : 0;
        const factor = 10 ** digits;
        return Math.round(this.num(this.evalNode(args[0]!)) * factor) / factor;
      }
      case "ABS": return Math.abs(this.num(this.evalNode(args[0]!)));
      case "VLOOKUP": {
        const key = this.evalNode(args[0]!);
        const range = args[1]!;
        if (range.kind !== "range") throw new ExcelError("#VALUE!");
        const colIndex = this.num(this.evalNode(args[2]!));
        const a = parseRef(range.from);
        const b = parseRef(range.to);
        for (let row = a.row; row <= b.row; row++) {
          if (String(this.value(refOf(a.col, row))) === String(key)) {
            return this.value(refOf(a.col + colIndex - 1, row));
          }
        }
        throw new ExcelError("#N/A");
      }
      case "INDEX": {
        const range = args[0]!;
        if (range.kind !== "range") throw new ExcelError("#VALUE!");
        const a = parseRef(range.from);
        const rowOffset = this.num(this.evalNode(args[1]!)) - 1;
        const colOffset = args[2] ? this.num(this.evalNode(args[2])) - 1 : 0;
        return this.value(refOf(a.col + colOffset, a.row + rowOffset));
      }
      case "MATCH": {
        const key = this.evalNode(args[0]!);
        const values = this.flatten(args[1]!);
        const index = values.findIndex((v) => String(v) === String(key));
        if (index < 0) throw new ExcelError("#N/A");
        return index + 1;
      }
      case "SUMIF": case "COUNTIF": {
        const criteriaRange = this.flatten(args[0]!);
        const criteria = this.evalNode(args[1]!);
        const sumRange = args[2] ? this.flatten(args[2]) : criteriaRange;
        let total = 0;
        criteriaRange.forEach((value, i) => {
          if (this.matches(value, criteria)) {
            total += name === "COUNTIF" ? 1 : this.num(sumRange[i] ?? null);
          }
        });
        return total;
      }
      case "SUMIFS": case "COUNTIFS": {
        const sumRange = name === "SUMIFS" ? this.flatten(args[0]!) : null;
        const pairs: Array<[CellValue[], CellValue]> = [];
        for (let i = name === "SUMIFS" ? 1 : 0; i < args.length; i += 2) {
          pairs.push([this.flatten(args[i]!), this.evalNode(args[i + 1]!)]);
        }
        const length = pairs[0]?.[0].length ?? 0;
        let total = 0;
        for (let row = 0; row < length; row++) {
          if (pairs.every(([range, criteria]) => this.matches(range[row] ?? null, criteria))) {
            total += name === "COUNTIFS" ? 1 : this.num(sumRange![row] ?? null);
          }
        }
        return total;
      }
      default:
        throw new ExcelError("#NAME?");
    }
  }
}

export function formatValue(value: CellValue, format?: string): string {
  if (value === null) return "";
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
  if (typeof value === "string") return value;
  switch (format) {
    case "currency":
      return value.toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 });
    case "percent":
      return `${(value * 100).toFixed(1)}%`;
    case "number2":
      return value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    case "int":
      return Math.round(value).toLocaleString("en-US");
    default:
      return Number.isInteger(value)
        ? value.toLocaleString("en-US")
        : value.toLocaleString("en-US", { maximumFractionDigits: 4 });
  }
}
