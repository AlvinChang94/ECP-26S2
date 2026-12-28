// What: least privilege for staff: which parts of the app ("areas") each role uses. Everything else is hidden and refused.
// Who calls it: requireArea() in src/app/_lib/session.ts (pages, server actions, downloads) and the sidebar in the app layout.
// To extend: add an area here and to the roles that use it, then call requireArea("<area>") at the top of its pages, actions and route handlers.
import type { StaffRole } from "./navision";

export const AREAS = {
  orders: "Order dashboard and order pages",
  poReview: "PO review and export preview",
  inbox: "Inbox, upload and documents",
  aliases: "Alias memory",
  spr: "SPRs",
  shipments: "Receipts and shipments",
  payments: "Payments",
  outbox: "Outbox",
  audit: "Audit log",
  settings: "Administration",
} as const;

export type Area = keyof typeof AREAS;

/**
 * Who uses what, from the stories:
 *  - sales: captures and reviews POs (1, 2), follows outgoing shipments (5) and the dashboard (6);
 *  - product manager: raises SPRs (3) and checks stock and orders;
 *  - Janet (approver): decides SPRs (3), normally from the emailed link;
 *  - Finance: imports proofs of payment and confirms payments (4);
 *  - purchase: imports vendor documents, follows receipts (5) and approved SPRs (3);
 *  - IT administrator: system settings and audit metadata, but no orders.
 * Everyone has an Outbox, but it shows only the messages addressed to them.
 */
export type RoleAccess = Record<string, readonly Area[]>;
export const defaultAccess: RoleAccess = {
  sales: ["orders", "poReview", "inbox", "aliases", "shipments", "outbox"],
  product_manager: ["orders", "spr", "outbox"],
  approver: ["spr", "outbox"],
  finance: ["orders", "inbox", "payments", "outbox"],
  purchase: ["orders", "inbox", "spr", "shipments", "outbox"],
  admin: ["outbox", "audit", "settings"],
};

export const staffRoles = Object.keys(defaultAccess) as StaffRole[];
export const areaNames = Object.keys(AREAS) as Area[];

// These workflows require record ownership or a specialized staff assignment.
export function supportedArea(role: StaffRole, area: Area) {
  if (area === "settings") return role === "admin";
  if (["spr", "inbox", "poReview", "aliases"].includes(area)) return defaultAccess[role].includes(area);
  return true;
}

// Workflow governs individual actions. Only the assigned role ID grants page access.
type Principal = StaffRole | { role: StaffRole | "system"; roleId?: string };
function workflowOf(person: Principal) {
  return typeof person === "string" ? person : person.role;
}

export function areasFor(person: Principal, access = defaultAccess): readonly Area[] {
  const workflow = workflowOf(person);
  const id = typeof person === "string" ? person : person.roleId ?? workflow;
  if (workflow === "system" || !Object.hasOwn(access, id)) return [];
  return access[id].filter(area => supportedArea(workflow, area));
}

export function canOpen(person: Principal, area: Area, access = defaultAccess): boolean {
  return areasFor(person, access).includes(area);
}

/** The page each role starts on after signing in (always one of its own areas; a unit test checks that). */
export const HOME_PATHS: Record<StaffRole, string> = {
  sales: "/inbox",
  product_manager: "/spr",
  approver: "/spr",
  finance: "/payments",
  purchase: "/shipments",
  admin: "/settings",
};

/** The area a page path belongs to, so a link can be shown only to the roles that may open it. Null for paths outside the areas. */
export function areaForPath(path: string): Area | null {
  const pathname = path.split("?")[0];
  if (/^\/orders\/[^/]+\/(review|preview)$/.test(pathname)) return "poReview";
  const prefixes: [string, Area][] = [
    ["/dashboard", "orders"],
    ["/orders", "orders"],
    ["/api/orders", "orders"],
    ["/inbox", "inbox"],
    ["/documents", "inbox"],
    ["/api/documents", "inbox"],
    ["/aliases", "aliases"],
    ["/spr", "spr"],
    ["/shipments", "shipments"],
    ["/payments", "payments"],
    ["/outbox", "outbox"],
    ["/audit", "audit"],
    ["/settings", "settings"],
  ];
  return prefixes.find(([prefix]) => pathname === prefix || pathname.startsWith(`${prefix}/`))?.[1] ?? null;
}

/** True when the role may open the page at this path (paths outside the areas, such as /sign-in, are open to everyone). */
export function landingPath(role: StaffRole | { role: StaffRole; roleId?: string }, access: RoleAccess) {
  const home = HOME_PATHS[typeof role === "string" ? role : role.role];
  if (canOpenPath(role, home, access)) return home;
  const paths: Record<Area, string> = {
    orders: "/dashboard", inbox: "/inbox", aliases: "/aliases", spr: "/spr", shipments: "/shipments",
    payments: "/payments", outbox: "/outbox", audit: "/audit", settings: "/settings", poReview: "/dashboard",
  };
  const first = areasFor(role, access).find(area => area !== "poReview");
  return first ? paths[first] : "/sign-in";
}

export function canOpenPath(role: Principal, path: string, access = defaultAccess): boolean {
  const area = areaForPath(path);
  return area === null || canOpen(role, area, access);
}

/**
 * Who may act on one shipment (request a document, assign, resolve, correct a document). The purchase team always.
 * A sales team member on outgoing shipments (their customers' goods), and on incoming ones only when the goods are for a
 * customer order; an incoming shipment for Spectra's own stock is purchase work. Anyone with the area may still look.
 */
export function canActOnShipment(role: StaffRole, shipment: { direction: string; orderNo: string | null }): boolean {
  if (role === "purchase") return true;
  if (role !== "sales") return false;
  return shipment.direction === "outbound" || shipment.orderNo !== null;
}

// Unknown uploads stay in the submitting team's queue. Legacy unconfirmed documents
// have no trustworthy ownership and must be reviewed before an operator can assign them.
type IntakeRole = StaffRole | "system";
const TYPES: Partial<Record<IntakeRole, string[]>> = {
  sales: ["customer_po", "proforma_invoice"],
  finance: ["proof_of_payment"],
  purchase: ["vendor_po", "vendor_invoice", "goods_receipt", "packing_list", "awb_bl", "import_permit"],
};

export function mayUpload(role: IntakeRole, type: string | null): boolean {
  const allowed = TYPES[role];
  return !!allowed && (type === null || allowed.includes(type));
}

/** A suggestion can preselect an allowed type, never confirm or route it. */
export function suggestedDocumentType(role: IntakeRole, doc: { detectedType: string; detectedConfidence: number; wholePdf?: boolean }, threshold: number) {
  return !doc.wholePdf && mayUpload(role, doc.detectedType) && doc.detectedConfidence >= threshold ? doc.detectedType : null;
}

export function mayDownloadPi(person: Principal, sourceDocumentId: string | null = null, access = defaultAccess) {
  const role = workflowOf(person);
  return (role === "finance" || role === "sales") && (!sourceDocumentId || canOpen(person, "inbox", access));
}

export function documentScope(role: IntakeRole) {
  const types = role === "finance" ? ["proof_of_payment", "proforma_invoice"] : TYPES[role] ?? [];
  return { OR: [
    { confirmedType: { in: types } },
    ...(types.length ? [{ confirmedType: null, intakeRole: role }] : []),
  ] };
}

export function mayReadDocument(role: IntakeRole, document: { confirmedType: string | null; intakeRole: string | null }) {
  if (role === "finance" && document.confirmedType === "proforma_invoice") return true;
  return mayUpload(role, document.confirmedType) && (document.confirmedType !== null || document.intakeRole === role);
}

export function canReadSpr(staff: { id: string; role: StaffRole }, spr: { requesterId: string | null; assigneeId: string | null; status: string }) {
  if (staff.role === "product_manager") return staff.id === spr.requesterId;
  if (staff.role === "approver") return staff.id === spr.assigneeId;
  return staff.role === "purchase" && spr.status === "Approved";
}
