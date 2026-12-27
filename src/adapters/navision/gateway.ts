// What: the NavisionGateway interface, the only door between OrderFlow and Navision.
// Who calls it: services. Cognito deployments use StoredGateway. Offline tools read local files via FileNavisionGateway.
// To extend: write ApiNavisionGateway with the same methods (see docs/NAVISION_ADAPTER.md) and return it from getDeps().
import type { ReceiptSummary } from "@/domain/shipment/receipts";
import type { Db } from "@/adapters/db";
import type { CustomerCardExport, SalesOrderExport } from "@/domain/po/exportFile";
import type {
  NavCustomer,
  NavItem,
  NavOpenOrder,
  NavPurchaseOrder,
  NavVendor,
  StaffDirectory,
} from "@/domain/navision";

/**
 * Proof that a person approved a preview. `previewHash` is the SHA-256 of the exact text they saw.
 * The gateway recomputes the hash of what it is about to write and refuses when they differ.
 */
export type ExportApproval = {
  approvedBy: string;
  approvedAt: Date;
  previewHash: string;
  /** Staged S3 bytes become visible in the ledger only with the order and audit commit. */
  stage?: (write: ExportWrite) => void;
};

export type ExportWrite = (db: Pick<Db, "approvedExport">) => Promise<void>;

export type ExportResult = {
  /** Path of the written file, relative to the Navision folder, with forward slashes. */
  path: string;
  sha256: string;
  /** True when the identical file was already there (the call changed nothing). */
  alreadyExisted: boolean;
};

/** Thrown when a write is attempted without an approval that matches the content. */
export class ExportNotApprovedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ExportNotApprovedError";
  }
}

/** Thrown when a different file already exists at the target path. Exports never overwrite. */
export class ExportConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ExportConflictError";
  }
}

export interface NavisionGateway {
  // ---- reads (safe to call any time) ----
  /** The immutable version actually used for lookups. Offline files have no pinned version. */
  getReferenceSnapshot(): Promise<{ id: string; importedAt: Date } | null>;
  getItem(itemNo: string): Promise<NavItem | null>;
  /** Only a unique "Vendor Item No." for the PO's vendor may resolve a printed part number. */
  getItemByVendorItemNo(vendorItemNo: string, vendorId?: string): Promise<NavItem | null>;
  /** Up to `limit` items whose number looks like `query`, best match first. Used only to suggest part numbers. */
  searchItems(query: string, limit?: number): Promise<NavItem[]>;
  getCustomerByName(name: string): Promise<NavCustomer | null>;
  getCustomersByName(names: string[]): Promise<Map<string, NavCustomer>>;
  getStock(itemNo: string): Promise<number | null>;
  getVendor(vendorId: string): Promise<NavVendor | null>;
  getGoodsReceipt(poNumber: string): Promise<ReceiptSummary | null>;
  getGoodsReceipts(poNumbers: string[]): Promise<Map<string, ReceiptSummary>>;
  listOpenOrders(): Promise<NavOpenOrder[]>;
  // Three reads beyond the brief's list, needed by stories 3 to 5 (recorded in docs/DECISIONS.md):
  listPurchaseOrders(): Promise<NavPurchaseOrder[]>;
  getPurchaseOrder(poNumber: string): Promise<NavPurchaseOrder | null>;
  getStaffDirectory(): Promise<StaffDirectory>;

  // ---- writes (only after a person approved a preview) ----
  createCustomerCard(card: CustomerCardExport, approval: ExportApproval): Promise<ExportResult>;
  /** Idempotent: exporting the same order revision with the same content twice writes one file. */
  exportSalesOrder(order: SalesOrderExport, approval: ExportApproval): Promise<ExportResult>;
}
