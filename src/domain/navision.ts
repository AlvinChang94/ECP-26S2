// What: the shapes of the records we read from Navision (types only, no file or network access).
// Who calls it: domain rules take these as input; the NavisionGateway adapters produce them.
// To extend: add a field here AND in src/adapters/navision/schemas.ts (the Zod check), then in the sample-data generator.

export type NavItem = {
  itemNo: string;
  description: string;
  vendorId: string;
  /** Sales price per unit (what customers pay). Compared with the unit price on a customer PO. Decimal string. Null = not known. */
  price: string | null;
  /** Last purchase price per unit (what the vendor charges). Pre-fills the SPR. Decimal string. Null = not known. */
  purchasePrice: string | null;
  currency: string;
  /** Units in stock. Null = not known (for example when only documents, not a Navision export, are available). Never guessed. */
  stockQty: number | null;
  /**
   * The vendor's own code for this item, as on the item card's "Vendor Item No." in Navision (a vendor may print
   * "AB1234X(EU" for Spectra's AB1234X). Lets a vendor invoice be matched to the vendor PO line.
   */
  vendorItemNo?: string | null;
};

export type NavCustomer = {
  /** Null for a locally approved card until an ERP reference supplies its number. */
  customerNo: string | null;
  name: string;
  address: string;
  country: string;
  email: string;
  paymentTerms: "advance" | "credit";
  currency: string;
};

export type NavVendor = {
  vendorId: string;
  name: string;
  email: string;
  currency: string;
};

export type NavOrderLine = { itemNo: string; quantity: number; shippedQty: number };

/** An open customer order that already exists in Navision. */
export type NavOpenOrder = {
  orderNo: string;
  customerNo: string;
  customerName: string;
  poNumber: string;
  promisedShipDate: string; // YYYY-MM-DD
  lines: NavOrderLine[];
};

export type NavPurchaseLine = { itemNo: string; quantity: number; unitPrice: string };

/** A vendor PO in Navision. Stories 4 and 5 read payment due dates, document due dates and ordered quantities from it. */
export type NavPurchaseOrder = {
  poNumber: string;
  vendorId: string;
  vendorName: string;
  orderDate: string; // YYYY-MM-DD
  /** The customer PO this purchase was raised for, when there is one. Links an inbound shipment to a customer order. */
  forCustomerPoNumber: string | null;
  /** When the shipping documents for this purchase are due (ISO date-time). */
  documentsDueAt: string | null;
  /** The shipping documents this purchase needs, when not all four (a local delivery by road needs no air waybill or permit). */
  requiredDocuments?: ("invoice" | "packing_list" | "awb_bl" | "import_permit")[];
  paymentDueDate: string | null; // YYYY-MM-DD, when known
  paid: boolean | null; // null when no payment record was provided
  currency: string;
  totalAmount: string;
  lines: NavPurchaseLine[];
};

/** Received quantity per part, as recorded in Navision (assumed to be how warehouse counts reach us). */
export type NavGoodsReceipt = {
  grNo: string;
  poNumber: string;
  receivedAt: string; // ISO date-time
  lines: { itemNo: string; receivedQty: number }[];
};

/** Fixed workflow rules shared by the configurable OrderFlow roles. */
export type StaffRole = "sales" | "product_manager" | "approver" | "finance" | "purchase" | "admin";

export type StaffMember = {
  id: string;
  name: string;
  role: StaffRole;
  roleId?: string;
  roleName?: string;
  email: string;
};

/** Enrolled identities carry a role ID for grants and a separate workflow for business rules. */
export function staffMember(row: { staffId: string; name: string; email: string; role: string; accessRole: { name: string; workflow: string } }): StaffMember {
  return { id: row.staffId, name: row.name, role: row.accessRole.workflow as StaffRole,
    roleId: row.role, roleName: row.accessRole.name, email: row.email };
}

/** Planned leave of a staff member. Dates are YYYY-MM-DD and inclusive. */
export type LeavePeriod = { staffId: string; from: string; to: string };

/** The approvedStaff / hierarchy file: who may use the system, who approves SPRs and who stands in. */
export type StaffDirectory = {
  staff: StaffMember[];
  approverId: string; // Janet
  standInId: string; // Janet's stand-in
  plannedLeave: LeavePeriod[];
  /** Where warehouse notifications are sent. The warehouse is notified; it is not a user of this system. */
  warehouseContact: { name: string; email: string };
};
