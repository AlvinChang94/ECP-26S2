import { z } from "zod";
import type { Db } from "../db";
import type { FileStore } from "../fileStore";
import { staffMember, type NavItem } from "@/domain/navision";
import { sha256OfText } from "@/domain/hash";
import { ReferenceGateway } from "./fileGateway";
import { type ExportApproval, type ExportWrite, ExportConflictError, ExportNotApprovedError } from "./gateway";
import { CustomerCardFileSchema, CustomerOrdersFileSchema, CustomersFileSchema, GoodsReceiptsFileSchema,
  ItemsFileSchema, PurchaseOrderSchema, PurchaseOrdersFileSchema, StaffFileSchema, VendorsFileSchema } from "./schemas";

export const snapshotSchema = z.strictObject({
  "items.json": ItemsFileSchema, "vendors.json": VendorsFileSchema, "customers.json": CustomersFileSchema,
  "customerOrders.json": CustomerOrdersFileSchema, "goodsReceipts.json": GoodsReceiptsFileSchema,
  "purchaseOrders.json": PurchaseOrdersFileSchema, "staff.json": StaffFileSchema,
});
export const ACTIVE_SNAPSHOT = "erp.snapshot";

export async function importSnapshot(db: Db, input: unknown, { activate = true } = {}) {
  const data = snapshotSchema.parse(input);
  const payload = JSON.stringify(data);
  const id = sha256OfText(payload);
  const store = db.referenceSnapshot.upsert({ where: { id }, update: {}, create: { id, importedAt: new Date(), payload } });
  // Deployments pin their snapshot in the protected runtime environment. Staging a
  // candidate must never change the reference data seen by a previous release.
  if (activate) {
    await db.$transaction([store,
      db.appSetting.upsert({ where: { key: ACTIVE_SNAPSHOT }, create: { key: ACTIVE_SNAPSHOT, value: id }, update: { value: id } }),
    ]);
  } else {
    await store;
  }
  return id;
}

export class StoredGateway extends ReferenceGateway {
  constructor(private readonly db: Db, private readonly files: FileStore, private readonly pinnedId?: string) { super(); }

  // Immutable across one release. A failed startup read must not poison later attempts.
  private cached?: ReturnType<StoredGateway["load"]>;
  private snapshot() {
    if (!this.cached) this.cached = this.load().catch(error => { this.cached = undefined; throw error; });
    return this.cached;
  }

  /** Bind live overlay reads to the caller's transaction without reloading an immutable release snapshot. */
  forTransaction(db: Db) {
    const scoped = new StoredGateway(db, this.files, this.pinnedId);
    scoped.cached = this.cached;
    return scoped;
  }

  private async load() {
    const id = this.pinnedId ?? (await this.db.appSetting.findUniqueOrThrow({ where: { key: ACTIVE_SNAPSHOT } })).value;
    const { payload, importedAt } = await this.db.referenceSnapshot.findUniqueOrThrow({ where: { id } });
    if (sha256OfText(payload) !== id) throw new Error("Invalid ERP snapshot digest");
    const data = snapshotSchema.parse(JSON.parse(payload));
    // A snapshot is immutable. Reuse the same item indexes for PO lines, SPRs,
    // stock checks and vendor documents, including inside transactions.
    const byNumber = new Map<string, NavItem>();
    const byVendorCode = new Map<string, NavItem[]>();
    for (const item of data["items.json"].items) {
      byNumber.set(item.itemNo, item);
      if (!item.vendorItemNo) continue;
      const matches = byVendorCode.get(item.vendorItemNo);
      if (matches) matches.push(item);
      else byVendorCode.set(item.vendorItemNo, [item]);
    }
    return { id, importedAt, data, byNumber, byVendorCode };
  }

  // Never cache the live directory with the immutable ERP snapshot. Keep unbound
  // roster entries for initial enrollment and hide disabled or removed members.
  roster() { return super.getStaffDirectory(); }

  override async getStaffDirectory() {
    const [base, members, settings] = await Promise.all([
      this.roster(),
      this.db.staffBinding.findMany({ select: { staffId: true, name: true, email: true, role: true, active: true,
        accessRole: { select: { name: true, workflow: true } } }, orderBy: { staffId: "asc" } }),
      this.db.appSetting.findMany({ where: { key: { startsWith: "directory." } } }),
    ]);
    const values = new Map(settings.map(row => [row.key, row.value]));
    const byId = new Map(base.staff.filter(m => !values.has("directory.removed." + m.id)).map(m => [m.id, m]));
    for (const row of members) {
      if (row.active) byId.set(row.staffId, staffMember(row));
      else byId.delete(row.staffId);
    }
    return { ...base, staff: [...byId.values()], approverId: values.get("directory.approverId") ?? base.approverId,
      standInId: values.get("directory.standInId") ?? base.standInId };
  }

  override async getItem(itemNo: string) {
    return (await this.snapshot()).byNumber.get(itemNo.trim()) ?? null;
  }

  protected override async itemsWithCode(code: string) {
    return (await this.snapshot()).byVendorCode.get(code) ?? [];
  }

  override async getReferenceSnapshot() {
    const { id, importedAt } = await this.snapshot();
    return { id, importedAt: new Date(importedAt) };
  }

  protected async read<T>(key: string, schema: z.ZodType<T>) {
    const { data } = await this.snapshot();
    // The snapshot was validated as a whole. A mismatched schema is a programming error.
    const name = key as keyof typeof data;
    if (!Object.hasOwn(data, name) || !Object.is(snapshotSchema.shape[name], schema)) throw new Error("Unknown ERP reference");
    return data[name] as T;
  }

  protected async readExportedCustomerCards() {
    const exports = await this.db.approvedExport.findMany({ where: { customerCard: { not: null } }, select: { customerCard: true } });
    return exports.map(entry => CustomerCardFileSchema.parse(JSON.parse(entry.customerCard!)));
  }

  protected async writeApproved(path: string, text: string, approval: ExportApproval) {
    const digest = sha256OfText(text);
    if (!approval?.approvedBy || approval.previewHash !== digest) throw new ExportNotApprovedError("The approved preview changed.");
    const existing = await this.db.approvedExport.findUnique({ where: { path } });
    if (existing && existing.digest !== digest) throw new ExportConflictError("An export with different values already exists.");
    if (existing) return { path, sha256: digest, alreadyExisted: true };
    const { id: snapshotId } = await this.snapshot();
    const fileKey = "exports/" + digest + ".json";
    const sourceVersion = await this.files.put(fileKey, Buffer.from(text));
    const commit: ExportWrite = async db => {
      const result = await db.approvedExport.upsert({
        where: { path }, update: {}, create: { path, digest, fileKey, sourceVersion: sourceVersion || null, snapshotId,
          approvedBy: approval.approvedBy, approvedAt: approval.approvedAt, customerCard: path.includes("/customerCards/") ? text : null },
        select: { digest: true },
      });
      if (result.digest !== digest) throw new ExportConflictError("The export changed during approval.");
    };
    if (approval.stage) approval.stage(commit);
    else await commit(this.db);
    return { path, sha256: digest, alreadyExisted: false };
  }

  override async listPurchaseOrders() {
    const [base, issued] = await Promise.all([super.listPurchaseOrders(),
      this.db.vendorOrder.findMany({ where: { status: "released" }, select: { purchaseJson: true } })]);
    return base.concat(issued.map(row => PurchaseOrderSchema.parse(JSON.parse(row.purchaseJson!))));
  }

  override async getPurchaseOrder(poNumber: string) {
    if (poNumber.startsWith("VPO-SPR-")) {
      const released = await this.db.vendorOrder.findUnique({ where: { poNumber }, select: { status: true, purchaseJson: true } });
      return released?.status === "released" ? PurchaseOrderSchema.parse(JSON.parse(released.purchaseJson!)) : null;
    }
    return (await super.listPurchaseOrders()).find(order => order.poNumber === poNumber) ?? null;
  }

  protected override async recordedArrivals(poNumbers: string[]) {
    const arrivals = await this.db.goodsArrival.groupBy({
      by: ["poNumber", "itemNo"], where: { poNumber: { in: poNumbers } },
      _sum: { quantity: true }, _max: { receivedAt: true }, orderBy: [{ poNumber: "asc" }, { itemNo: "asc" }],
    });
    return arrivals.map(({ poNumber, itemNo, _sum, _max }) =>
      ({ poNumber, itemNo, quantity: _sum.quantity!, latest: _max.receivedAt! }));
  }
}
