// What: least privilege for the personas: which parts of the app ("areas") each role uses. Everything else is hidden and refused.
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
  navision: "Mock Navision",
  settings: "Email settings",
} as const;

export type Area = keyof typeof AREAS;

/**
 * Who uses what, from the stories:
 *  - sales: captures and reviews POs (1, 2), follows outgoing shipments (5) and the dashboard (6);
 *  - product manager: raises SPRs (3) and checks stock and orders;
 *  - Janet (approver): decides SPRs (3), normally from the emailed link;
 *  - Finance: imports proofs of payment and confirms payments (4);
 *  - purchase: imports vendor documents, follows receipts (5) and approved SPRs (3);
 *  - IT administrator: system settings, all messages and the full audit log, but no orders.
 * Everyone has an Outbox, but it shows only the messages addressed to them (see seesAllMessages).
 */
const ACCESS: Record<StaffRole, readonly Area[]> = {
  sales: ["orders", "poReview", "inbox", "aliases", "shipments", "outbox", "navision"],
  product_manager: ["orders", "spr", "outbox", "navision"],
  approver: ["spr", "outbox"],
  finance: ["orders", "inbox", "payments", "outbox", "navision"],
  purchase: ["orders", "inbox", "spr", "shipments", "outbox", "navision"],
  admin: ["outbox", "audit", "navision", "settings"],
};

export function canOpen(role: StaffRole, area: Area): boolean {
  return ACCESS[role].includes(area);
}

export function areasFor(role: StaffRole): readonly Area[] {
  return ACCESS[role];
}

/** Only the IT administrator sees every Outbox message; everyone else sees the messages addressed to them. */
export function seesAllMessages(role: StaffRole): boolean {
  return role === "admin";
}

/** The page each role starts on after picking a persona (always one of its own areas; a unit test checks that). */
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
    ["/navision", "navision"],
    ["/settings", "settings"],
  ];
  return prefixes.find(([prefix]) => pathname === prefix || pathname.startsWith(`${prefix}/`))?.[1] ?? null;
}

/** True when the role may open the page at this path (paths outside the areas, such as /sign-in, are open to everyone). */
export function canOpenPath(role: StaffRole, path: string): boolean {
  const area = areaForPath(path);
  return area === null || canOpen(role, area);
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
