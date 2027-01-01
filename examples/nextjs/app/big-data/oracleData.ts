import {
  TableBuilder,
  type ColumnarTable,
  type FieldTypeOption,
} from "@cubecat/core";

/**
 * Simulated Oracle DB extract: 100 columns × N rows.
 *
 * Mirrors a real ERP order-line table query result: text dimensions
 * (region, channel, SKU…), integer operational fields (quantities,
 * scores, IDs), and 40 pricing/cost float columns. TXN_MONTH spans
 * 202501…202612 so the pivot can show the classic double header:
 * Price | Cost on the first row, months underneath each.
 *
 * Generation is chunked and yields to the event loop, feeding the
 * columnar TableBuilder directly — row objects never accumulate.
 */

export const TEXT_FIELDS = [
  "REGION", "COUNTRY", "CITY", "CHANNEL", "PRODUCT_LINE", "PRODUCT_FAMILY",
  "SKU", "BRAND", "CUSTOMER_SEGMENT", "CUSTOMER_NAME", "SALES_REP",
  "WAREHOUSE", "SUPPLIER", "CURRENCY", "STATUS", "ORDER_TYPE",
  "PAYMENT_TERM", "INCOTERM", "TAX_CODE", "PROMOTION", "SEASON",
  "STORE_FORMAT", "DEVICE", "SOURCE_SYSTEM",
] as const;

export const INT_FIELDS = [
  "ORDER_ID", "LINE_NO", "CUSTOMER_ID", "PRODUCT_ID", "QTY_ORDERED",
  "QTY_SHIPPED", "QTY_RETURNED", "DAYS_TO_SHIP", "LEAD_TIME_DAYS",
  "STOCK_ON_HAND", "REORDER_POINT", "PACK_SIZE", "PALLET_QTY",
  "WEIGHT_GRAMS", "VOLUME_ML", "SHELF_LIFE_DAYS", "WARRANTY_MONTHS",
  "DISCOUNT_BPS", "TAX_BPS", "COMMISSION_BPS", "STORE_ID", "EMPLOYEE_ID",
  "CAMPAIGN_ID", "BATCH_NO", "LOT_NO", "BIN_NO", "AISLE_NO", "FLOOR_NO",
  "PRIORITY", "RISK_SCORE", "QUALITY_SCORE", "SATISFACTION", "NPS",
  "CLICK_COUNT", "VISIT_COUNT",
] as const;

export const FLOAT_FIELDS = [
  "LIST_PRICE", "UNIT_PRICE", "PRICE", "COST", "UNIT_COST", "LANDED_COST",
  "FREIGHT_COST", "INSURANCE_COST", "DUTY_AMOUNT", "TAX_AMOUNT",
  "DISCOUNT_AMOUNT", "NET_AMOUNT", "GROSS_AMOUNT", "MARGIN_AMOUNT",
  "REBATE_AMOUNT", "COMMISSION_AMOUNT", "FX_RATE", "EXCHANGE_GAIN",
  "STORAGE_COST", "HANDLING_COST", "PACKAGING_COST", "MARKETING_COST",
  "SERVICE_FEE", "INSTALL_FEE", "WARRANTY_COST", "RETURN_COST",
  "SCRAP_COST", "LABOR_COST", "MATERIAL_COST", "OVERHEAD_COST",
  "ENERGY_COST", "TRANSPORT_COST", "WAREHOUSE_FEE", "PLATFORM_FEE",
  "PAYMENT_FEE", "REFUND_AMOUNT", "CREDIT_AMOUNT", "DEBIT_AMOUNT",
  "BALANCE_AMOUNT", "FORECAST_PRICE",
] as const;

export const ORACLE_FIELDS: string[] = [
  ...TEXT_FIELDS,
  "TXN_MONTH",
  ...INT_FIELDS,
  ...FLOAT_FIELDS,
]; // 24 + 1 + 35 + 40 = 100 columns

/** Oracle column types: IDs NUMBER(20), pricing/cost NUMBER(20,6). */
export const ORACLE_FIELD_TYPES: Record<string, FieldTypeOption> = {
  ORDER_ID: { type: "decimal", precision: 20, scale: 0 },
  CUSTOMER_ID: { type: "decimal", precision: 20, scale: 0 },
  ...Object.fromEntries(
    FLOAT_FIELDS.map((f) => [
      f,
      { type: "decimal", precision: 20, scale: 6 } as FieldTypeOption,
    ]),
  ),
};

export const MONTHS = Array.from({ length: 24 }, (_, i) => {
  const year = 2025 + Math.floor(i / 12);
  const month = String((i % 12) + 1).padStart(2, "0");
  return `${year}${month}`;
});

const POOLS: Record<string, string[]> = {
  REGION: ["North", "South", "East", "West", "Central", "APAC", "EMEA", "LATAM"],
  COUNTRY: ["TW", "JP", "KR", "SG", "AU", "DE", "FR", "US", "BR", "IN", "VN", "TH"],
  CITY: ["Taipei", "Taichung", "Kaohsiung", "Tokyo", "Seoul", "Singapore", "Sydney", "Berlin", "Paris", "Austin", "SaoPaulo", "Mumbai"],
  CHANNEL: ["Online", "Retail", "Partner", "Direct", "Wholesale", "Marketplace"],
  PRODUCT_LINE: ["Servers", "Laptops", "Phones", "Tablets", "Monitors", "Printers", "Storage", "Network", "Wearables", "Accessories"],
  PRODUCT_FAMILY: ["Pro", "Air", "Max", "Lite", "Ultra", "Studio", "Edge", "Core"],
  BRAND: ["Acme", "NorthPeak", "BlueWave", "Kite", "Orbit", "Vertex"],
  CUSTOMER_SEGMENT: ["Enterprise", "SMB", "Consumer", "Government", "Education"],
  WAREHOUSE: ["WH-TPE-01", "WH-TXG-02", "WH-KHH-03", "WH-NRT-01", "WH-SIN-01", "WH-FRA-01", "WH-ORD-01", "WH-SYD-01"],
  SUPPLIER: Array.from({ length: 60 }, (_, i) => `SUP-${1000 + i}`),
  CURRENCY: ["TWD", "USD", "JPY", "EUR", "SGD", "AUD"],
  STATUS: ["SHIPPED", "DELIVERED", "PENDING", "RETURNED", "CANCELLED", "INVOICED"],
  ORDER_TYPE: ["STANDARD", "RUSH", "BACKORDER", "PREORDER", "REPLACEMENT"],
  PAYMENT_TERM: ["NET30", "NET60", "NET90", "COD", "PREPAID"],
  INCOTERM: ["FOB", "CIF", "DDP", "EXW", "DAP"],
  TAX_CODE: ["VAT5", "VAT10", "VAT20", "GST", "EXEMPT"],
  PROMOTION: ["NONE", "SPRING10", "SUMMER20", "BFCM", "LOYALTY", "BUNDLE"],
  SEASON: ["Q1", "Q2", "Q3", "Q4"],
  STORE_FORMAT: ["Flagship", "Mall", "Outlet", "Online", "Kiosk"],
  DEVICE: ["Desktop", "Mobile", "Tablet", "POS", "API"],
  SOURCE_SYSTEM: ["ORACLE_ERP", "ORACLE_CRM", "POS_SYNC", "EDI", "MANUAL"],
  SKU: Array.from({ length: 2000 }, (_, i) => `SKU-${100000 + i}`),
  CUSTOMER_NAME: Array.from({ length: 500 }, (_, i) => `Customer ${i + 1} Ltd.`),
  SALES_REP: Array.from({ length: 200 }, (_, i) => `Rep-${i + 1}`),
};

function mulberry32(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface OracleDataResult {
  table: ColumnarTable;
  generateMs: number;
  /** Estimated size if the same data were held as JS row objects. */
  estimatedRowObjectBytes: number;
}

export async function generateOracleTable(
  rows: number,
  onProgress?: (rowsDone: number) => void,
): Promise<OracleDataResult> {
  const started = performance.now();
  const rand = mulberry32(20270101);
  const builder = new TableBuilder(ORACLE_FIELDS, { fieldTypes: ORACLE_FIELD_TYPES });
  const pick = (pool: string[]) => pool[Math.floor(rand() * pool.length)]!;
  const int = (max: number) => Math.floor(rand() * max);
  const money = (base: number) =>
    Math.round((base * (0.5 + rand())) * 100) / 100;

  let sampleJsonBytes = 0;
  const CHUNK = 10_000;
  for (let start = 0; start < rows; start += CHUNK) {
    const end = Math.min(rows, start + CHUNK);
    for (let i = start; i < end; i++) {
      const monthIndex = int(24);
      const productLine = pick(POOLS.PRODUCT_LINE!);
      const basePrice = 100 + POOLS.PRODUCT_LINE!.indexOf(productLine) * 137;
      // Price drifts up over 202501→202612 with seasonality + noise.
      const price = money(basePrice * (1 + monthIndex * 0.008));
      const cost = Math.round(price * (0.55 + rand() * 0.25) * 100) / 100;
      const qty = 1 + int(50);

      const row: unknown[] = new Array(ORACLE_FIELDS.length);
      let c = 0;
      for (const field of TEXT_FIELDS) {
        row[c++] = field === "PRODUCT_LINE" ? productLine : pick(POOLS[field]!);
      }
      row[c++] = MONTHS[monthIndex];
      for (const field of INT_FIELDS) {
        row[c++] =
          field === "ORDER_ID"
            ? // NUMBER(20) beyond 2^53: exact only as decimal text.
              (9007199254740993n + BigInt(i)).toString()
            : field === "CUSTOMER_ID"
              ? (8000000000000000000n + BigInt(int(100000))).toString()
              : field === "QTY_ORDERED" || field === "QTY_SHIPPED"
                ? qty
                : int(1000);
      }
      for (const field of FLOAT_FIELDS) {
        // NUMBER(20,6) values travel as exact decimal text, the way an
        // Oracle driver returns them — never through Float64.
        const value =
          field === "PRICE"
            ? price
            : field === "COST"
              ? cost
              : field === "NET_AMOUNT"
                ? price * qty
                : field === "MARGIN_AMOUNT"
                  ? (price - cost) * qty
                  : money(price * 0.1);
        row[c++] = value.toFixed(6);
      }
      if (i === 0) {
        const obj: Record<string, unknown> = {};
        ORACLE_FIELDS.forEach((f, idx) => (obj[f] = row[idx]));
        sampleJsonBytes = JSON.stringify(obj).length;
      }
      builder.appendRow(row);
    }
    onProgress?.(end);
    // Yield so the progress UI paints; generation never janks the page.
    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  return {
    table: builder.build(),
    generateMs: performance.now() - started,
    estimatedRowObjectBytes: sampleJsonBytes * rows,
  };
}
