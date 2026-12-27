// What: "our form of Navision": a NavisionGateway that reads plain JSON files in data/navision on every call.
// Who calls it: getDeps() builds one; tests build one over a temporary copy of the folder.
// To extend: this is the POC stand-in. The real one is an ApiNavisionGateway with the same methods (docs/NAVISION_ADAPTER.md).
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { receiptSummaries, type RecordedArrival, type ReceiptSummary } from "@/domain/shipment/receipts";
import { sha256OfText } from "@/domain/hash";
import type {
  NavCustomer,
  NavItem,
  NavOpenOrder,
  NavPurchaseOrder,
  NavVendor,
  StaffDirectory,
} from "@/domain/navision";
import {
  type CustomerCardExport,
  customerCardFileName,
  type SalesOrderExport,
  salesOrderFileName,
  serializeExportFile,
} from "@/domain/po/exportFile";
import { rankSimilarItems, normalizeCompanyName } from "@/domain/po/partMatch";
import {
  type ExportApproval,
  ExportConflictError,
  ExportNotApprovedError,
  type ExportResult,
  type NavisionGateway,
} from "./gateway";
import {
  CustomerCardFileSchema,
  CustomerOrdersFileSchema,
  CustomersFileSchema,
  GoodsReceiptsFileSchema,
  ItemsFileSchema,
  PurchaseOrdersFileSchema,
  StaffFileSchema,
  VendorsFileSchema,
} from "./schemas";

/** Shared reference matching and export formatting, independent of storage. */
export abstract class ReferenceGateway implements NavisionGateway {
  protected abstract read<T>(fileName: string, schema: z.ZodType<T>): Promise<T>;
  protected abstract readExportedCustomerCards(): Promise<CustomerCardExport[]>;
  protected abstract writeApproved(relativePath: string, text: string, approval: ExportApproval): Promise<ExportResult>;

  // ---------------------------------------------------------------- reads

  async getReferenceSnapshot(): Promise<{ id: string; importedAt: Date } | null> {
    return null;
  }

  async getItem(itemNo: string): Promise<NavItem | null> {
    const { items } = await this.read("items.json", ItemsFileSchema);
    // Exact match only. "AB-1234X" is not "AB1234X": a person decides whether they are the same part.
    return items.find((item) => item.itemNo === itemNo.trim()) ?? null;
  }

  protected async itemsWithCode(code: string): Promise<NavItem[]> {
    const { items } = await this.read("items.json", ItemsFileSchema);
    return items.filter(item => item.vendorItemNo === code);
  }

  async getItemByVendorItemNo(vendorItemNo: string, vendorId?: string): Promise<NavItem | null> {
    const candidates = await this.itemsWithCode(vendorItemNo.trim());
    const matches = vendorId === undefined ? candidates : candidates.filter(item => item.vendorId === vendorId);
    return matches.length === 1 ? matches[0] : null;
  }

  async searchItems(query: string, limit = 3): Promise<NavItem[]> {
    const { items } = await this.read("items.json", ItemsFileSchema);
    return rankSimilarItems(query, items, limit);
  }

  async getCustomerByName(name: string): Promise<NavCustomer | null> {
    return (await this.getCustomersByName([name])).get(name) ?? null;
  }

  async getCustomersByName(names: string[]): Promise<Map<string, NavCustomer>> {
    const result = new Map<string, NavCustomer>();
    if (!names.length) return result;
    const { customers } = await this.read("customers.json", CustomersFileSchema);
    const matches = new Map<string, NavCustomer>();
    const register = (customer: NavCustomer) => {
      const key = normalizeCompanyName(customer.name);
      if (key && !matches.has(key)) matches.set(key, customer);
    };
    customers.forEach(register);
    // Pending customer cards can change independently of the reference snapshot.
    // Read them at most once per batch and always prefer the ERP customer number.
    const keys = new Map(names.map(name => [name, normalizeCompanyName(name)]));
    if ([...keys.values()].some(key => key && !matches.has(key))) {
      for (const card of await this.readExportedCustomerCards()) {
        register({ customerNo: null, name: card.name, address: card.address ?? "", country: card.country ?? "",
          email: card.email ?? "", paymentTerms: card.paymentTerms, currency: card.currency });
      }
    }
    for (const [name, key] of keys) {
      const match = matches.get(key);
      if (match) result.set(name, match);
    }
    return result;
  }

  async getStock(itemNo: string): Promise<number | null> {
    const item = await this.getItem(itemNo);
    return item ? item.stockQty : null;
  }

  async getVendor(vendorId: string): Promise<NavVendor | null> {
    const { vendors } = await this.read("vendors.json", VendorsFileSchema);
    return vendors.find((vendor) => vendor.vendorId === vendorId) ?? null;
  }

  protected abstract recordedArrivals(poNumbers: string[]): Promise<RecordedArrival[]>;

  async getGoodsReceipt(poNumber: string): Promise<ReceiptSummary | null> {
    return (await this.getGoodsReceipts([poNumber])).get(poNumber) ?? null;
  }

  async getGoodsReceipts(poNumbers: string[]): Promise<Map<string, ReceiptSummary>> {
    if (!poNumbers.length) return new Map();
    const wanted = new Set(poNumbers);
    const [{ goodsReceipts }, arrivals] = await Promise.all([
      this.read("goodsReceipts.json", GoodsReceiptsFileSchema), this.recordedArrivals([...wanted]),
    ]);
    return receiptSummaries(goodsReceipts.filter(row => wanted.has(row.poNumber)), arrivals);
  }

  async listOpenOrders(): Promise<NavOpenOrder[]> {
    const { customerOrders } = await this.read("customerOrders.json", CustomerOrdersFileSchema);
    return customerOrders;
  }

  async listPurchaseOrders(): Promise<NavPurchaseOrder[]> {
    const { purchaseOrders } = await this.read("purchaseOrders.json", PurchaseOrdersFileSchema);
    return purchaseOrders;
  }

  async getPurchaseOrder(poNumber: string): Promise<NavPurchaseOrder | null> {
    const purchaseOrders = await this.listPurchaseOrders();
    return purchaseOrders.find((order) => order.poNumber === poNumber) ?? null;
  }

  async getStaffDirectory(): Promise<StaffDirectory> {
    const file = await this.read("staff.json", StaffFileSchema);
    return {
      staff: file.staff,
      approverId: file.approverId,
      standInId: file.standInId,
      plannedLeave: file.plannedLeave,
      warehouseContact: file.warehouseContact,
    };
  }

  // ---------------------------------------------------------------- writes

  async createCustomerCard(card: CustomerCardExport, approval: ExportApproval): Promise<ExportResult> {
    return this.writeApproved(`export/customerCards/${customerCardFileName(card.name)}`, serializeExportFile(card), approval);
  }

  async exportSalesOrder(order: SalesOrderExport, approval: ExportApproval): Promise<ExportResult> {
    const fileName = salesOrderFileName(order.orderNo, order.revision);
    return this.writeApproved(`export/salesOrders/${fileName}`, serializeExportFile(order), approval);
  }

}

export class FileNavisionGateway extends ReferenceGateway {
  constructor(private readonly dir: string) { super(); }

  protected async recordedArrivals(): Promise<RecordedArrival[]> {
    return [];
  }

  /**
   * The single place that writes into data/navision/export. It refuses to write unless the approval's hash
   * matches the text, so no code path can post something a person did not see in a preview.
   */
  protected async writeApproved(relativePath: string, text: string, approval: ExportApproval): Promise<ExportResult> {
    const hash = sha256OfText(text);
    if (!approval || !approval.approvedBy || approval.previewHash !== hash) {
      throw new ExportNotApprovedError(
        `Refusing to write ${relativePath}: the content does not match the preview that was approved.`,
      );
    }
    const target = path.join(this.dir, ...relativePath.split("/"));
    const existing = await readTextIfExists(target);
    if (existing !== null) {
      if (existing === text) return { path: relativePath, sha256: hash, alreadyExisted: true };
      throw new ExportConflictError(`${relativePath} already exists with different content. Exports never overwrite a file.`);
    }
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, text, "utf8");
    return { path: relativePath, sha256: hash, alreadyExisted: false };
  }

  // ---------------------------------------------------------------- helpers

  /** Reads and checks one JSON file. Read on every call, so editing a file changes the app's answers at once. */
  protected async read<T>(fileName: string, schema: z.ZodType<T>): Promise<T> {
    const filePath = path.join(this.dir, fileName);
    const text = await readTextIfExists(filePath);
    if (text === null) {
      throw new Error(`Navision file not found: ${filePath}. Run "npm run seed" to create the sample data.`);
    }
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch (error) {
      throw new Error(`${fileName} is not valid JSON: ${(error as Error).message}`);
    }
    const result = schema.safeParse(json);
    if (!result.success) {
      throw new Error(`${fileName} does not have the expected shape:\n${z.prettifyError(result.error)}`);
    }
    return result.data;
  }

  protected async readExportedCustomerCards(): Promise<CustomerCardExport[]> {
    const folder = path.join(this.dir, "export", "customerCards");
    let names: string[];
    try {
      names = (await readdir(folder)).filter((name) => name.endsWith(".json")).sort();
    } catch {
      return []; // folder does not exist yet: nothing has been exported
    }
    const cards: CustomerCardExport[] = [];
    for (const name of names) {
      const text = await readTextIfExists(path.join(folder, name));
      if (text === null) continue;
      const parsed = CustomerCardFileSchema.safeParse(JSON.parse(text));
      if (parsed.success) cards.push(parsed.data);
    }
    return cards;
  }
}

async function readTextIfExists(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}
