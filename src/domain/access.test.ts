// What: unit tests for least privilege: which role uses which area, the start pages, and which area a path belongs to.
// Who calls it: `npm test` (Vitest).
// To extend: when a role gains or loses an area, change the expectation here in the same commit, so the change is deliberate.
import { describe, expect, it } from "vitest";
import { AREAS, type Area, areaForPath, areasFor, canActOnShipment, canOpen, canOpenPath, HOME_PATHS, seesAllMessages } from "./access";
import type { StaffRole } from "./navision";

const ROLES: StaffRole[] = ["sales", "product_manager", "approver", "finance", "purchase", "admin"];

describe("least privilege: areas per role", () => {
  it.each<[StaffRole, Area[]]>([
    ["sales", ["orders", "poReview", "inbox", "aliases", "shipments", "outbox", "navision"]],
    ["product_manager", ["orders", "spr", "outbox", "navision"]],
    ["approver", ["spr", "outbox"]],
    ["finance", ["orders", "inbox", "payments", "outbox", "navision"]],
    ["purchase", ["orders", "inbox", "spr", "shipments", "outbox", "navision"]],
    ["admin", ["outbox", "audit", "navision", "settings"]],
  ])("%s uses exactly %j", (role, areas) => {
    expect([...areasFor(role)].sort()).toEqual([...areas].sort());
    for (const area of Object.keys(AREAS) as Area[]) expect(canOpen(role, area)).toBe(areas.includes(area));
  });

  it("only the IT administrator changes settings, reads the full audit log and sees every message", () => {
    for (const role of ROLES) {
      expect(canOpen(role, "settings")).toBe(role === "admin");
      expect(canOpen(role, "audit")).toBe(role === "admin");
      expect(seesAllMessages(role)).toBe(role === "admin");
    }
  });

  it("the IT administrator cannot open orders, payments, SPRs or shipments", () => {
    for (const area of ["orders", "poReview", "inbox", "payments", "spr", "shipments"] as Area[]) expect(canOpen("admin", area)).toBe(false);
  });

  it("everyone has an Outbox, and every start page is one of the role's own areas", () => {
    for (const role of ROLES) {
      expect(canOpen(role, "outbox")).toBe(true);
      expect(canOpenPath(role, HOME_PATHS[role])).toBe(true);
    }
  });
});

describe("areaForPath", () => {
  it.each<[string, Area | null]>([
    ["/dashboard", "orders"],
    ["/orders/ORD-1042", "orders"],
    ["/orders/ORD-1042/review", "poReview"],
    ["/orders/ORD-1042/review?version=abc", "poReview"],
    ["/orders/ORD-1042/preview", "poReview"],
    ["/api/orders/ORD-1042/pi", "orders"],
    ["/documents/abc", "inbox"],
    ["/payments/ORD-1042", "payments"],
    ["/spr/SPR-0001", "spr"],
    ["/shipments/SHP-0001", "shipments"],
    ["/settings", "settings"],
    ["/sprouts", null],
    ["/sign-in", null],
    ["/approve/token", null],
  ])("%s belongs to %s", (path, area) => {
    expect(areaForPath(path)).toBe(area);
  });

  it("a page outside the areas (sign-in, Janet's approval link) is open to every role", () => {
    for (const role of ROLES) expect(canOpenPath(role, "/approve/some-token")).toBe(true);
  });
});

describe("canActOnShipment", () => {
  it.each<[StaffRole, string, string | null, boolean]>([
    ["purchase", "inbound", null, true],
    ["purchase", "outbound", "ORD-1", true],
    ["sales", "outbound", "ORD-1", true],
    ["sales", "inbound", "ORD-1", true],
    ["sales", "inbound", null, false],
    ["finance", "outbound", "ORD-1", false],
    ["admin", "inbound", null, false],
  ])("%s on a %s shipment for order %s: %s", (role, direction, orderNo, expected) => {
    expect(canActOnShipment(role, { direction, orderNo })).toBe(expected);
  });
});
