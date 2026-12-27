// What: everything the PO review screen needs: the PO's current values, Navision lookups, flags and the decisions made on them.
// Who calls it: the order review, preview and detail pages; the export service; the seed and the replay.
// To extend: a new PO rule goes in src/domain/po/checks.ts. If it needs new Navision data, fetch it in checkPoBatch below.
import type { DocumentRow, OrderRow, PoVersionRow } from "@/adapters/db";
import type { Actor } from "@/domain/audit";
import { DOCUMENT_SPECS, type DocumentTypeSpec, type ExtractedField } from "@/domain/documents";
import { extractedValues, type FieldEdit, type FieldValues } from "@/domain/fields";
import { attachDecisions, type FlagDecisionRecord, type FlagWithDecision, unresolvedBlocking } from "@/domain/flags";
import type { NavCustomer, NavItem } from "@/domain/navision";
import { checkCustomerPo, checkExportReadiness, type PoCheckContext, type PoLineLookup } from "@/domain/po/checks";
import { aliasKey } from "@/domain/po/partMatch";
import { activeLines, type CustomerPo, toCustomerPo } from "@/domain/po/types";
import { shiftDate, businessDate } from "@/domain/time";
import type { Deps } from "./deps";
import { loadDocumentRow, loadDocuments } from "./documents";
import { UserError } from "./errors";
import { customerMayMatch, getOrder, listPoVersions } from "./orders";

export type PoReview = {
  order: OrderRow;
  /** The PO version being looked at (by default the order's current one). */
  version: PoVersionRow;
  versions: PoVersionRow[];
  document: DocumentRow;
  spec: DocumentTypeSpec;
  /** As read from the PDF, with page and bounding box. */
  fields: ExtractedField[];
  /** What was read from the PDF, by key. */
  original: FieldValues;
  /** Current values: the original plus every edit a person made. */
  values: FieldValues;
  edits: FieldEdit[];
  po: CustomerPo;
  flags: FlagWithDecision[];
  blocking: FlagWithDecision[];
  customer: NavCustomer | null;
  /** The Navision item behind each line, where the part number is one. */
  itemsByLine: Record<number, NavItem | null>;
  /** True while the version is a draft of an open order: only then may values be changed. */
  canEdit: boolean;
  /** A date the page offers for the promised ship date. It is only used if a person clicks it. */
  suggestedShipDate: string;
};

/**
 * For each PO line: the Navision item with that exact number, or else the remembered alias and similar items.
 * `rememberedAlias` answers "which item number was this part number fixed to before?" (the golden test passes its own).
 */
export async function lookupPoLines(
  navision: Deps["navision"],
  po: CustomerPo,
  rememberedAlias: (partNo: string) => Promise<string | null>,
): Promise<{ lines: Record<number, PoLineLookup>; itemsByLine: Record<number, NavItem | null> }> {
  const lines: Record<number, PoLineLookup> = {};
  const itemsByLine: Record<number, NavItem | null> = {};
  for (const line of activeLines(po)) {
    if (!line.partNo) {
      itemsByLine[line.index] = null;
      continue;
    }
    const item = await navision.getItem(line.partNo);
    itemsByLine[line.index] = item;
    if (item) {
      lines[line.index] = { item, aliasItem: null, similar: [] };
      continue;
    }
    const aliasTarget = await rememberedAlias(line.partNo);
    lines[line.index] = {
      item: null,
      aliasItem: aliasTarget ? await navision.getItem(aliasTarget) : null,
      similar: await navision.searchItems(line.partNo, 3),
    };
  }
  return { lines, itemsByLine };
}

type ReviewVersion = Pick<PoVersionRow, "orderNo" | "documentId" | "previousId" | "customerCardJson">;
type CheckDeps = Pick<Deps, "db" | "navision" | "config">;

// Shared by the interactive review and the dashboard. The duplicate search
// deliberately includes orders outside the current dashboard search results.
async function checkPoBatch(deps: CheckDeps, entries: { version: ReviewVersion; po: CustomerPo }[]) {
  const numbers = new Set<string>();
  const parts = new Set<string>();
  const previousIds: string[] = [];
  const names: string[] = [];
  for (const { po, version } of entries) {
    if (po.poKind === "new" && po.poNumber) numbers.add(po.poNumber);
    if (po.customerName) names.push(po.customerName);
    if (version.previousId) previousIds.push(version.previousId);
    for (const line of activeLines(po)) if (line.partNo) parts.add(aliasKey(line.partNo));
  }
  const [customers, aliases, previous, candidates, decisions] = await Promise.all([
    deps.navision.getCustomersByName(names),
    parts.size ? deps.db.partAlias.findMany({ where: { fromPartNo: { in: [...parts] } }, select: { fromPartNo: true, toItemNo: true } }) : [],
    previousIds.length ? deps.db.poVersion.findMany({ where: { id: { in: previousIds } }, select: { id: true, orderNo: true, revision: true } }) : [],
    numbers.size ? deps.db.order.findMany({ where: { status: "open", poNumber: { in: [...numbers] } },
      select: { orderNo: true, poNumber: true, customerName: true }, orderBy: { receivedAt: "asc" } }) : [],
    decisionsFor(deps, "document", entries.map(({ version }) => version.documentId)),
  ]);
  const aliasMap = new Map(aliases.map(row => [row.fromPartNo, row.toItemNo]));
  const previousMap = new Map(previous.map(row => [row.id, row]));
  const open = new Map<string, typeof candidates>();
  // RDS uses case-insensitive identifiers, the offline SQLite fixture uses binary comparisons.
  const mysql = deps.config.databaseUrl.startsWith("mysql:");
  const key = (no: string) => mysql ? no.trimEnd().normalize("NFD").replace(/\p{M}/gu, "").toUpperCase() : no;
  for (const row of candidates) {
    if (!row.poNumber) continue;
    const number = numbers.size === 1 ? key([...numbers][0]) : key(row.poNumber);
    const rows = open.get(number) ?? [];
    rows.push(row);
    open.set(number, rows);
  }
  const results = new Map<string, Pick<PoReview, "customer" | "itemsByLine" | "flags">>();
  for (const { version, po } of entries) {
    const customer = po.customerName ? customers.get(po.customerName) ?? null : null;
    const { lines, itemsByLine } = await lookupPoLines(deps.navision, po, async part => aliasMap.get(aliasKey(part)) ?? null);
    const matching = po.poKind === "new" && po.poNumber ? open.get(key(po.poNumber)) ?? [] : [];
    const context: PoCheckContext = {
      customer, lines, customerCardProposed: version.customerCardJson !== null,
      sameNumberOrders: matching.filter(order => order.orderNo !== version.orderNo &&
        customerMayMatch(order.customerName, po.customerName)),
      previousVersion: version.previousId ? previousMap.get(version.previousId) ?? null : null,
    };
    const flags = attachDecisions([...checkCustomerPo(po, context), ...checkExportReadiness(po)], decisions.get(version.documentId) ?? []);
    results.set(version.documentId, { customer, itemsByLine, flags });
  }
  return results;
}

export async function draftFindings(deps: CheckDeps, versions: ReviewVersion[]) {
  if (!versions.length) return new Map<string, FlagWithDecision[]>();
  const documents = await loadDocuments(deps, versions.map(v => v.documentId));
  const checks = await checkPoBatch(deps, versions.map(version => {
    const document = documents.get(version.documentId);
    if (!document) throw new UserError('The PO document of ' + version.orderNo + ' is missing.');
    return { version, po: toCustomerPo(document.values) };
  }));
  return new Map([...checks].map(([id, review]) => [id, review.flags]));
}

export async function listFlagDecisions(deps: Pick<Deps, "db">, entityType: string, entityId: string): Promise<FlagDecisionRecord[]> {
  return (await decisionsFor(deps, entityType, [entityId])).get(entityId) ?? [];
}

export async function decisionsFor(deps: Pick<Deps, "db">, entityType: string, ids: string[]) {
  const rows = await deps.db.flagDecision.findMany({ where: { entityType, entityId: { in: ids } }, orderBy: { at: "asc" } });
  const grouped = new Map<string, FlagDecisionRecord[]>();
  for (const row of rows) {
    const decisions = grouped.get(row.entityId) ?? [];
    decisions.push({ fingerprint: row.fingerprint, kind: row.kind as FlagDecisionRecord["kind"], reason: row.reason, byName: row.byName, at: row.at });
    grouped.set(row.entityId, decisions);
  }
  return grouped;
}

/** Loads one PO version of an order with its flags. `versionId` defaults to the order's current version. */
export async function loadPoReview(deps: Pick<Deps, "db" | "navision" | "config">, orderNo: string, versionId?: string): Promise<PoReview> {
  const order = await getOrder(deps, orderNo);
  const versions = await listPoVersions(deps, orderNo);
  const version = versions.find((candidate) => candidate.id === (versionId ?? order.currentPoVersionId));
  if (!version) throw new UserError(`${orderNo} has no PO version to show.`);
  const document = await deps.db.document.findUnique({ where: { id: version.documentId } });
  if (!document) throw new UserError(`The PO document of ${orderNo} is missing.`);

  const loaded = await loadDocumentRow(deps, document);
  const po = toCustomerPo(loaded.values);
  const { customer, itemsByLine, flags } = (await checkPoBatch(deps, [{ version, po }])).get(document.id)!;

  return {
    order,
    version,
    versions,
    document,
    spec: DOCUMENT_SPECS.customer_po,
    fields: loaded.fields,
    original: extractedValues(loaded.fields),
    values: loaded.values,
    edits: loaded.edits,
    po,
    flags,
    blocking: unresolvedBlocking(flags),
    customer,
    itemsByLine,
    canEdit: version.status === "draft" && order.status === "open",
    suggestedShipDate: shiftDate(businessDate(order.receivedAt, deps.config.timeZone), deps.config.suggestedShipLeadDays),
  };
}

/** Only these roles work on customer POs. Finance and the approver may look but not change. */
export function requireSalesRole(actor: Actor): void {
  if (actor.role !== "sales" && actor.role !== "system") {
    throw new UserError("Only a sales team member can change or approve a customer PO.");
  }
}
