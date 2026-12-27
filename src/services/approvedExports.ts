import { canOpen } from "@/domain/access";
import { type Actor } from "@/domain/audit";
import { sha256OfBytes } from "@/domain/hash";
import { recordAudit } from "./audit";
import type { Deps } from "./deps";

export function mayReadExports(deps: Pick<Deps, "config">, actor: Actor) {
  return actor.role === "sales" && canOpen(actor, "orders", deps.config.roleAccess)
    && canOpen(actor, "poReview", deps.config.roleAccess);
}

// Only approvals link files to an order. They include customer cards and manual
// cancellations, which don't necessarily have their own PO version. A staged
// object without both the approval and the committed ledger row stays private.
async function approvedFiles(deps: Pick<Deps, "db" | "config">, actor: Actor, orderNo: string) {
  if (!mayReadExports(deps, actor)) return [];
  const approvals = await deps.db.auditEvent.findMany({
    where: { entityType: "order", entityId: orderNo, orderNo, action: { in: ["export_approved", "order_cancelled"] } },
    select: { newValue: true, action: true }, orderBy: { id: "desc" },
  });
  const paths = new Map<string, "sales_order" | "customer_card" | "cancellation">();
  for (const entry of approvals) {
    for (const path of entry.newValue?.split("\n") ?? []) {
      if (/^export\/customerCards\/[a-z0-9-]+\.json$/.test(path) && entry.action === "export_approved") {
        paths.set(path, "customer_card");
      } else if (path.startsWith("export/salesOrders/" + orderNo + "-r") && /^export\/salesOrders\/ORD-\d+-r\d+\.json$/.test(path)) {
        paths.set(path, entry.action === "order_cancelled" ? "cancellation" : "sales_order");
      }
    }
  }
  if (!paths.size) return [];
  const rows = await deps.db.approvedExport.findMany({
    where: { path: { in: [...paths.keys()] } }, select: { path: true, digest: true, snapshotId: true, approvedAt: true, approvedBy: true, fileKey: true, sourceVersion: true },
  });
  const byPath = new Map(rows.map(row => [row.path, row]));
  return [...paths].flatMap(([path, kind]) => {
    const row = byPath.get(path);
    return row ? [{ row, item: { kind, file: path.split("/").pop()!, sha256: row.digest, referenceVersion: row.snapshotId.slice(0, 12),
      approvedAt: row.approvedAt, approvedBy: row.approvedBy } }] : [];
  });
}

export async function listApprovedExports(deps: Pick<Deps, "db" | "config">, actor: Actor, orderNo: string) {
  return (await approvedFiles(deps, actor, orderNo)).map(({ item }) => item);
}

export async function readApprovedExport(deps: Deps, actor: Actor, orderNo: string, file: string) {
  const match = (await approvedFiles(deps, actor, orderNo)).find(({ item }) => item.file === file);
  if (!match) return null;
  const { row, item } = match;
  if (row.fileKey !== "exports/" + item.sha256 + ".json" || (deps.config.storage.backend === "s3" && (!row.sourceVersion || row.sourceVersion === "null"))) {
    throw new Error("Invalid export reference");
  }
  const bytes = await deps.files.get(row.fileKey, row.sourceVersion);
  if (sha256OfBytes(bytes) !== item.sha256) throw new Error("Export failed verification");
  await recordAudit(deps, { actor, action: "export_downloaded", entityType: "order", entityId: orderNo, orderNo,
    summary: actor.name + " downloaded " + item.file + " for Navision." });
  return { file: item.file, bytes };
}
