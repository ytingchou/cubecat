/**
 * Oracle NUMBER(p, s) exact decimal support.
 *
 * NUMBER(20) exceeds JS safe integers (2^53 ≈ 16 digits) and
 * NUMBER(20,6) exceeds Float64's ~15-16 significant digits, so neither
 * can ride in a JS number without silent corruption. CubeCat stores
 * decimals as scaled decimal128 hi/lo Int64 pairs (value × 10^scale; NUMBER(20,6) scaled exceeds one Int64) and sums them with
 * BigInt arithmetic; Float64 is only a display approximation.
 */
export interface DecimalType {
  type: "decimal";
  /** Total significant digits, Oracle NUMBER(p, s) precision. */
  precision: number;
  /** Digits after the decimal point. */
  scale: number;
}

export type FieldTypeOption = DecimalType | { type: "string" | "number" | "boolean" };

const DECIMAL_RE = /^-?(?:\d+\.?\d*|\.\d+)$/;

/** Parse a decimal string/number/bigint into scaled BigInt, exactly. */
export function parseDecimal(
  raw: string | number | bigint,
  spec: DecimalType,
): bigint {
  const text =
    typeof raw === "bigint"
      ? raw.toString()
      : typeof raw === "number"
        ? // Numbers already lost precision beyond 2^53; accept but the
          // string path is the exact one (CSV / Oracle drivers).
          raw.toFixed(spec.scale)
        : raw.trim();
  if (!DECIMAL_RE.test(text)) {
    throw new Error(`Invalid decimal value "${text}" for NUMBER(${spec.precision},${spec.scale}).`);
  }
  const negative = text.startsWith("-");
  const unsigned = negative ? text.slice(1) : text;
  const [intPart = "0", fracPart = ""] = unsigned.split(".");
  const intDigits = intPart.replace(/^0+(?=\d)/, "");
  if (intDigits.length + Math.min(fracPart.length, spec.scale) > spec.precision && intDigits !== "0") {
    throw new Error(
      `Value "${text}" exceeds NUMBER(${spec.precision},${spec.scale}) precision.`,
    );
  }
  if (fracPart.length > spec.scale) {
    // Oracle rounds on insert; mirror that instead of truncating.
    const kept = fracPart.slice(0, spec.scale);
    const roundUp = fracPart.charCodeAt(spec.scale) >= 53; // '5'
    let scaled = BigInt(intDigits + kept.padEnd(spec.scale, "0"));
    if (roundUp) scaled += 1n;
    return negative ? -scaled : scaled;
  }
  const scaled = BigInt(intDigits + fracPart.padEnd(spec.scale, "0"));
  return negative ? -scaled : scaled;
}

/** Format scaled BigInt back to an exact decimal string. */
export function formatDecimal(scaled: bigint, scale: number): string {
  const negative = scaled < 0n;
  const digits = (negative ? -scaled : scaled).toString().padStart(scale + 1, "0");
  const intPart = scale === 0 ? digits : digits.slice(0, -scale);
  const fracPart = scale === 0 ? "" : digits.slice(-scale).replace(/0+$/, "");
  const grouped = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${negative ? "-" : ""}${grouped}${fracPart ? `.${fracPart}` : ""}`;
}

export function decimalToNumber(scaled: bigint, scale: number): number {
  return Number(scaled) / 10 ** scale;
}
