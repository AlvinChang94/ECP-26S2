import type { NavGoodsReceipt } from "../navision";

export type RecordedArrival = { poNumber: string; itemNo: string; quantity: number; latest: Date };
type PartTotals = { itemNo: string; importedQty: number; recordedQty: number; receivedQty: number };
export type ReceiptSummary = {
  poNumber: string;
  receiptNumbers: string[];
  receivedAt: string;
  lines: PartTotals[];
};

/** A PO can have several Navision GRs and additional deliveries recorded in OrderFlow.
 * Never mutate cached reference rows or invent a GR number for a local arrival. */
export function receiptSummaries(receipts: NavGoodsReceipt[], arrivals: RecordedArrival[]) {
  const orders = new Map<string, { numbers: string[]; latest: number; parts: Map<string, PartTotals> }>();
  function order(poNumber: string, receivedAt: number) {
    let row = orders.get(poNumber);
    if (!row) {
      row = { numbers: [], latest: receivedAt, parts: new Map() };
      orders.set(poNumber, row);
    }
    row.latest = Math.max(row.latest, receivedAt);
    return row;
  }
  function add(parts: Map<string, PartTotals>, itemNo: string, source: "importedQty" | "recordedQty", quantity: number) {
    const part = parts.get(itemNo) ?? { itemNo, importedQty: 0, recordedQty: 0, receivedQty: 0 };
    part[source] += quantity;
    part.receivedQty += quantity;
    if (!Number.isSafeInteger(part.receivedQty)) throw new Error("Receipt quantity exceeds the supported range.");
    parts.set(itemNo, part);
  }
  for (const { grNo, poNumber, receivedAt, lines } of receipts) {
    const row = order(poNumber, Date.parse(receivedAt));
    row.numbers.push(grNo);
    for (const line of lines) add(row.parts, line.itemNo, "importedQty", line.receivedQty);
  }
  for (const { poNumber, itemNo, quantity, latest } of arrivals) {
    add(order(poNumber, latest.getTime()).parts, itemNo, "recordedQty", quantity);
  }
  const result = new Map<string, ReceiptSummary>();
  for (const [poNumber, { numbers, parts, latest }] of orders) {
    result.set(poNumber, { poNumber, receiptNumbers: numbers.sort(), receivedAt: new Date(latest).toISOString(),
      lines: [...parts.values()] });
  }
  return result;
}
