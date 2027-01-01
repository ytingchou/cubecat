import { compareScalars, memberAt, type ColumnarTable } from "./table.js";
import type { FilterSpec, Scalar } from "./types.js";

export interface Groups {
  keys: Scalar[][];
  ids: Int32Array;
}

export function buildGroups(
  table: ColumnarTable,
  fields: string[],
  mask: Uint8Array | null,
): Groups {
  const ids = new Int32Array(table.rowCount).fill(-1);
  if (fields.length === 0) {
    for (let i = 0; i < table.rowCount; i++)
      if (!mask || mask[i] === 1) ids[i] = 0;
    return { keys: [[]], ids };
  }
  if (fields.length === 1) {
    // Single dimension: code -> group id via a lookup table, no Map,
    // no per-row key packing. The common case (Region, Month, ...).
    const col = table.column(fields[0]!);
    const dictSize = col.dictionary.length;
    const present = new Uint8Array(dictSize + 1);
    for (let i = 0; i < table.rowCount; i++) {
      if (mask && mask[i] === 0) continue;
      const code = col.codes[i]!;
      present[code === col.nullCode ? dictSize : code] = 1;
    }
    const members: Array<{ slot: number; value: Scalar }> = [];
    for (let slot = 0; slot <= dictSize; slot++) {
      if (present[slot])
        members.push({ slot, value: slot === dictSize ? null : col.dictionary[slot]! });
    }
    members.sort((a, b) => compareScalars(a.value, b.value));
    const idOfSlot = new Int32Array(dictSize + 1).fill(-1);
    members.forEach((member, id) => (idOfSlot[member.slot] = id));
    for (let i = 0; i < table.rowCount; i++) {
      if (mask && mask[i] === 0) continue;
      const code = col.codes[i]!;
      ids[i] = idOfSlot[code === col.nullCode ? dictSize : code]!;
    }
    return { keys: members.map((m) => [m.value]), ids };
  }
  const cols = fields.map((f) => table.column(f));
  const keys: Scalar[][] = [];

  // Composite integer key: pack codes radix-style when the cardinality
  // product fits in a safe integer — no string allocation per row.
  // Null occupies the extra slot at index = dictionary.length.
  const radixes = cols.map((col) => col.dictionary.length + 1);
  const product = radixes.reduce((a, b) => a * b, 1);
  if (product <= Number.MAX_SAFE_INTEGER) {
    const idOf = new Map<number, number>();
    for (let i = 0; i < table.rowCount; i++) {
      if (mask && mask[i] === 0) continue;
      let key = 0;
      for (let f = 0; f < cols.length; f++) {
        const col = cols[f]!;
        const code = col.codes[i]!;
        key =
          key * radixes[f]! +
          (code === col.nullCode ? col.dictionary.length : code);
      }
      let id = idOf.get(key);
      if (id === undefined) {
        id = keys.length;
        idOf.set(key, id);
        keys.push(cols.map((col) => memberAt(col, i)));
      }
      ids[i] = id;
    }
  } else {
    const idOf = new Map<string, number>();
    for (let i = 0; i < table.rowCount; i++) {
      if (mask && mask[i] === 0) continue;
      let key = "";
      for (const col of cols) key += `${col.codes[i]!},`;
      let id = idOf.get(key);
      if (id === undefined) {
        id = keys.length;
        idOf.set(key, id);
        keys.push(cols.map((col) => memberAt(col, i)));
      }
      ids[i] = id;
    }
  }

  // Sort groups by member values, then remap ids.
  const order = keys
    .map((_, i) => i)
    .sort((a, b) => compareTuples(keys[a]!, keys[b]!));
  const remap = new Int32Array(keys.length);
  order.forEach((oldId, newId) => {
    remap[oldId] = newId;
  });
  for (let i = 0; i < ids.length; i++) {
    if (ids[i]! >= 0) ids[i] = remap[ids[i]!]!;
  }
  return { keys: order.map((i) => keys[i]!), ids };
}

function compareTuples(a: Scalar[], b: Scalar[]): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const cmp = compareScalars(a[i]!, b[i]!);
    if (cmp !== 0) return cmp;
  }
  return a.length - b.length;
}

export function buildFilterMask(
  table: ColumnarTable,
  filters: FilterSpec[],
): Uint8Array | null {
  if (filters.length === 0) return null; // no scan, no allocation
  const mask = new Uint8Array(table.rowCount).fill(1);
  for (const filter of filters) {
    const col = table.column(filter.field);
    for (let i = 0; i < table.rowCount; i++) {
      if (mask && mask[i] === 0) continue;
      const member: Scalar = memberAt(col, i);
      if (!matches(member, filter)) mask[i] = 0;
    }
  }
  return mask;
}

function matches(member: Scalar, filter: FilterSpec): boolean {
  const v = filter.value;
  switch (filter.op) {
    case "isNull":
      return member === null;
    case "isNotNull":
      return member !== null;
    case "eq":
      return member === (v as Scalar);
    case "neq":
      return member !== (v as Scalar);
    case "in":
      return Array.isArray(v) && v.includes(member);
    case "notIn":
      return Array.isArray(v) && !v.includes(member);
    case "gt":
      return member !== null && compareScalars(member, v as Scalar) > 0;
    case "gte":
      return member !== null && compareScalars(member, v as Scalar) >= 0;
    case "lt":
      return member !== null && compareScalars(member, v as Scalar) < 0;
    case "lte":
      return member !== null && compareScalars(member, v as Scalar) <= 0;
    case "between":
      return (
        member !== null &&
        Array.isArray(v) &&
        compareScalars(member, v[0]!) >= 0 &&
        compareScalars(member, v[1]!) <= 0
      );
    case "contains":
      return typeof member === "string" && member.includes(String(v));
    case "startsWith":
      return typeof member === "string" && member.startsWith(String(v));
  }
}

