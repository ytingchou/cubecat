import type { SheetData } from "./sheet";

/** Complex Excel workbook: sales table + lookups + SUMIFS summary. */
export function excelDemoData(): { data: SheetData; rows: number } {
  const data: SheetData = {};
  const headers = [
    "Product", "Region", "Channel", "Qty", "Unit Price", "Revenue",
    "Unit Cost", "Profit", "Margin %", "Rating", "Manager (VLOOKUP)",
  ];
  headers.forEach((h, i) => (data[`${"ABCDEFGHIJK"[i]}1`] = h));

  const products = [
    ["Laptop Pro 14", 1299, 820], ["Laptop Air 13", 999, 640],
    ["Phone X2", 899, 510], ["Tablet S", 649, 380],
    ["Monitor 27 4K", 549, 310], ["Server R750", 4200, 2900],
    ["Storage Array", 2800, 1750], ["Network Switch", 1150, 690],
    ["Wearable Watch", 399, 210], ["Printer MFP", 729, 455],
  ] as const;
  const regions = ["North", "South", "East", "West"];
  const channels = ["Online", "Retail", "Partner"];
  let row = 2;
  for (const [product, price, cost] of products) {
    for (const region of regions) {
      const qty = 20 + ((row * 37) % 180);
      data[`A${row}`] = product;
      data[`B${row}`] = region;
      data[`C${row}`] = channels[row % 3]!;
      data[`D${row}`] = String(qty);
      data[`E${row}`] = String(price);
      data[`F${row}`] = `=D${row}*E${row}`;
      data[`G${row}`] = String(cost);
      data[`H${row}`] = `=D${row}*(E${row}-G${row})`;
      data[`I${row}`] = `=IF(F${row}=0,0,H${row}/F${row})`;
      data[`J${row}`] = `=IF(I${row}>=40%,"★ Excellent",IF(I${row}>=30%,"Good","Review"))`;
      data[`K${row}`] = `=VLOOKUP(B${row},$M$2:$N$5,2,FALSE)`;
      row++;
    }
  }
  const last = row - 1;
  data[`A${row}`] = "TOTAL";
  data[`D${row}`] = `=SUM(D2:D${last})`;
  data[`F${row}`] = `=SUM(F2:F${last})`;
  data[`H${row}`] = `=SUM(H2:H${last})`;
  data[`I${row}`] = `=H${row}/F${row}`;
  const totalRow = row;

  // Lookup table M:N
  data["M1"] = "Region";
  data["N1"] = "Manager";
  [["North", "Alice Chen"], ["South", "Bob Lin"], ["East", "Carol Wu"], ["West", "David Ho"]]
    .forEach(([region, manager], i) => {
      data[`M${i + 2}`] = region!;
      data[`N${i + 2}`] = manager!;
    });

  // Summary block M8: SUMIFS / COUNTIFS / INDEX+MATCH
  data["M8"] = "Summary (SUMIFS)";
  data["M9"] = "North revenue";
  data["N9"] = `=SUMIFS(F2:F${last},B2:B${last},"North")`;
  data["M10"] = "Online profit";
  data["N10"] = `=SUMIFS(H2:H${last},C2:C${last},"Online")`;
  data["M11"] = "Rows margin ≥40%";
  data["N11"] = `=COUNTIFS(I2:I${last},">=40%")`;
  data["M12"] = "Best product";
  data["N12"] = `=INDEX(A2:A${last},MATCH(MAX(F2:F${last}),F2:F${last},0))`;
  data["M13"] = "Avg margin";
  data["N13"] = `=AVERAGE(I2:I${last})`;
  data["M14"] = "Revenue check";
  data["N14"] = `=IF(ROUND(SUM(F2:F${last})-F${totalRow},2)=0,"✓ reconciles","✗ mismatch")`;

  return { data, rows: totalRow };
}

/** DCF financial model with live assumptions. */
export function financialDemoData(): { data: SheetData; rows: number } {
  const data: SheetData = {
    A1: "DCF Valuation Model", B1: "Assumption", C1: "Value",
    B2: "Revenue (Year 0, $M)", C2: "1200",
    B3: "Revenue growth", C3: "12%",
    B4: "EBIT margin", C4: "22%",
    B5: "Tax rate", C5: "20%",
    B6: "Capex % revenue", C6: "6%",
    B7: "D&A % revenue", C7: "4%",
    B8: "Working capital % rev", C8: "8%",
    B9: "WACC", C9: "9%",
    B10: "Terminal growth", C10: "3%",
    B11: "Shares outstanding (M)", C11: "250",
    B12: "Net debt ($M)", C12: "800",
    A14: "Projection ($M)", B14: "Year 1", C14: "Year 2", D14: "Year 3",
    E14: "Year 4", F14: "Year 5",
    A15: "Revenue", A16: "EBIT", A17: "NOPAT", A18: "Add: D&A",
    A19: "Less: Capex", A20: "Less: ΔWC", A21: "Free cash flow",
    A22: "Discount factor", A23: "PV of FCF",
    A25: "Enterprise value", A26: "Equity value", A27: "Implied share price",
    A28: "Terminal value (PV)",
  };
  const cols = ["B", "C", "D", "E", "F"];
  cols.forEach((col, i) => {
    const prev = i === 0 ? "$C$2" : `${cols[i - 1]}15`;
    data[`${col}15`] = `=${prev}*(1+$C$3)`;
    data[`${col}16`] = `=${col}15*$C$4`;
    data[`${col}17`] = `=${col}16*(1-$C$5)`;
    data[`${col}18`] = `=${col}15*$C$7`;
    data[`${col}19`] = `=${col}15*$C$6`;
    data[`${col}20`] = i === 0
      ? `=(${col}15-$C$2)*$C$8`
      : `=(${col}15-${cols[i - 1]}15)*$C$8`;
    data[`${col}21`] = `=${col}17+${col}18-${col}19-${col}20`;
    data[`${col}22`] = `=1/(1+$C$9)^${i + 1}`;
    data[`${col}23`] = `=${col}21*${col}22`;
  });
  data["B28"] = `=F21*(1+$C$10)/($C$9-$C$10)*F22`;
  data["B25"] = `=SUM(B23:F23)+B28`;
  data["B26"] = `=B25-$C$12`;
  data["B27"] = `=B26/$C$11`;
  return { data, rows: 28 };
}

/** Inventory sheet: stock levels, reorder logic, status formulas. */
export function inventoryDemoData(): { data: SheetData; rows: number } {
  const data: SheetData = {};
  ["SKU", "Item", "Category", "Warehouse", "On Hand", "Reorder Point",
   "Unit Cost", "Stock Value", "Days Cover", "Status"]
    .forEach((h, i) => (data[`${"ABCDEFGHIJ"[i]}1`] = h));
  const categories = ["Electronics", "Furniture", "Apparel", "Food", "Tools"];
  const warehouses = ["WH-TPE", "WH-TXG", "WH-KHH"];
  let seed = 42;
  const rand = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const ROWS = 60;
  for (let row = 2; row <= ROWS + 1; row++) {
    const onHand = Math.floor(rand() * 500);
    const reorder = 40 + Math.floor(rand() * 80);
    data[`A${row}`] = `SKU-${10000 + row}`;
    data[`B${row}`] = `Item ${row - 1}`;
    data[`C${row}`] = categories[row % categories.length]!;
    data[`D${row}`] = warehouses[row % warehouses.length]!;
    data[`E${row}`] = String(onHand);
    data[`F${row}`] = String(reorder);
    data[`G${row}`] = (5 + rand() * 200).toFixed(2);
    data[`H${row}`] = `=E${row}*G${row}`;
    data[`I${row}`] = `=ROUND(E${row}/MAX(1,F${row}/7),0)`;
    data[`J${row}`] = `=IF(E${row}=0,"⛔ Out of stock",IF(E${row}<F${row},"⚠ Reorder","✓ OK"))`;
  }
  const last = ROWS + 1;
  data[`A${last + 1}`] = "TOTAL";
  data[`H${last + 1}`] = `=SUM(H2:H${last})`;
  data[`A${last + 2}`] = "Reorder count";
  data[`H${last + 2}`] = `=COUNTIF(J2:J${last},"⚠ Reorder")+COUNTIF(J2:J${last},"⛔ Out of stock")`;
  return { data, rows: last + 2 };
}
