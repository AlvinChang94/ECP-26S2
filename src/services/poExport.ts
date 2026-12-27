// What: the export preview and its approval (story 2). Builds the exact files for Navision, and writes them only after a person approves.
// Who calls it: the preview page and its actions; the seed and the KPI replay (as simulated staff).
// To extend: what goes into the file is decided in src/domain/po/exportFile.ts. This file only orchestrates preview, approval and bookkeeping.
import type { OrderRow, PoVersionRow } from "@/adapters/db";
import type { ExportResult, ExportWrite } from "@/adapters/navision/gateway";
import type { Actor } from "@/domain/audit";
import { diffValues, fieldLabel } from "@/domain/fields";
import { flagTitle } from "@/domain/flags";
import { sha256OfText } from "@/domain/hash";
import { buildCancellationExport, diffPoVersions, type PoVersionDiff } from "@/domain/po/amend";
import {
  buildSalesOrderExport,
  type CustomerCardExport,
  customerCardFileName,
  parseSalesOrderExport,
  piNumberFor,
  type SalesOrderExport,
  salesOrderFileName,
  serializeExportFile,
} from "@/domain/po/exportFile";
import { toCustomerPo } from "@/domain/po/types";
import { z } from "zod";
import { recordAudit } from "./audit";
import type { Deps } from "./deps";
import { loadDocument } from "./documents";
import { requireThat, UserError } from "./errors";
import { invoiceGuard, reviewRevisedPayment, sameInvoice } from "./invoiceRevision";
import { getOrder, latestExportedVersion, listPoVersions } from "./orders";
import { loadPoReview, type PoReview, requireSalesRole } from "./poReview";

type ExportDeps = Pick<Deps, "db" | "clock" | "navision" | "config">;

export type PreviewFile = {
  kind: "customer_card" | "sales_order";
  /** Where the file will be written, relative to the Navision folder. */
  path: string;
  /** The exact text that will be written. */
  text: string;
};

export type ExportPreview = {
  mode: "export" | "cancellation";
  paymentReviewRequired?: boolean;
  orderNo: string;
  revision: number;
  /** True when a person may approve right now. */
  ready: boolean;
  /** In plain language, what still stops the approval. */
  problems: string[];
  files: PreviewFile[];
  /** Fingerprint of everything shown. Approval must quote it, so nobody approves something other than what they saw. */
  previewHash: string;
  /** Differences between the PO as it was read and its current values. */
  changes: { field: string; label: string; before: string | null; after: string | null }[];
  acceptedDifferences: SalesOrderExport["acceptedDifferences"];
  /** For an amendment: what changed compared with the version before it. */
  amendment: PoVersionDiff | null;
};

const CustomerCardDraftSchema = z.object({
  name: z.string(),
  address: z.string().nullable(),
  country: z.string().nullable(),
  email: z.string().nullable(),
});

async function hashOfFiles(deps: ExportDeps, mode: string, orderNo: string, files: PreviewFile[]) {
  // Stock can change between two releases without changing the exported JSON.
  // Bind approval to the complete snapshot used by the review, including on rollback.
  const snapshot = await deps.navision.getReferenceSnapshot();
  return sha256OfText([mode, orderNo, snapshot?.id ?? "", ...files.map((file) => `${file.path}\n${file.text}`)].join("\n---\n"));
}

function customerCardFor(review: PoReview, fallbackCurrency: string): CustomerCardExport | null {
  if (!review.version.customerCardJson || review.customer) return null;
  const draft = CustomerCardDraftSchema.parse(JSON.parse(review.version.customerCardJson));
  return {
    schema: "orderflow.customerCard.v1",
    name: draft.name,
    address: draft.address,
    country: draft.country,
    email: draft.email,
    paymentTerms: "advance",
    currency: review.po.currency ?? fallbackCurrency,
    requestedForOrder: review.order.orderNo,
  };
}

async function previousVersionDiff(deps: ExportDeps, review: PoReview): Promise<PoVersionDiff | null> {
  if (!review.version.previousId) return null;
  const previous = await deps.db.poVersion.findUnique({ where: { id: review.version.previousId } });
  if (!previous) return null;
  const previousPo = toCustomerPo((await loadDocument(deps, previous.documentId)).values);
  return diffPoVersions(previousPo, review.po);
}

/** Builds the preview: the exact files, what changed, and whether it can be approved. Changes nothing. */
export async function buildExportPreview(deps: ExportDeps, orderNo: string): Promise<ExportPreview> {
  return previewForReview(deps, await loadPoReview(deps, orderNo));
}

function exportedInvoice(order: OrderRow, file: SalesOrderExport, fallbackCurrency: string) {
  const invoice = {
    customerName: file.customer.name, customerNo: file.customer.customerNo,
    totalAmount: file.totalAmount, currency: file.currency,
    piNumber: order.piNumber ?? piNumberFor(order.orderNo), piDocumentId: order.piDocumentId,
  };
  // A material amendment cannot reuse the ERP document for a different amount.
  if (order.piDocumentId && !sameInvoice(order, invoice, fallbackCurrency)) {
    return { ...invoice, piNumber: piNumberFor(order.orderNo), piDocumentId: null };
  }
  return invoice;
}

async function previewForReview(deps: ExportDeps, review: PoReview): Promise<ExportPreview> {
  const { orderNo } = review.order;
  if (review.version.kind === "cancellation" || review.order.status === "cancelled") return buildCancellationPreview(deps, orderNo);

  const problems: string[] = [];
  if (review.version.status !== "draft") problems.push(`Revision ${review.version.revision} of ${orderNo} was already exported. There is nothing new to approve.`);
  for (const flag of review.blocking) problems.push(`${flagTitle(flag.code)}: ${flag.reason}`);

  const card = customerCardFor(review, deps.config.fallbackCurrency);
  const acceptedDifferences = review.flags
    .filter((flag) => flag.decision?.kind === "override")
    .map((flag) => ({ flag: flag.code, field: flag.field, reason: flag.decision?.reason ?? "", acceptedBy: flag.decision?.byName ?? "" }));
  const built = buildSalesOrderExport({
    fallbackCurrency: deps.config.fallbackCurrency,
    orderNo,
    revision: review.version.revision,
    status: "open",
    po: review.po,
    customer: review.customer,
    newCustomerCard: card,
    itemsByLine: review.itemsByLine,
    acceptedDifferences,
    source: { fileName: review.document.fileName, sha256: review.document.sha256 },
  });

  const files: PreviewFile[] = [];
  if (card) files.push({ kind: "customer_card", path: `export/customerCards/${customerCardFileName(card.name)}`, text: serializeExportFile(card) });
  if (built.ok) {
    if (review.order.fulfilmentRevision || review.version.previousId) {
      const delivered = await deps.db.delivery.groupBy({ by: ["partNo"], where: { orderNo }, _sum: { quantity: true } });
      const ordered = new Map<string, number>();
      for (const line of built.file.lines) ordered.set(line.itemNo, (ordered.get(line.itemNo) ?? 0) + line.quantity);
      for (const { partNo, _sum } of delivered) {
        const quantity = _sum.quantity ?? 0;
        if (quantity > (ordered.get(partNo) ?? 0)) {
          problems.push(`Already delivered ${quantity} of ${partNo}. This revision must retain at least that many units.`);
        }
      }
    }
    files.push({ kind: "sales_order", path: `export/salesOrders/${salesOrderFileName(orderNo, review.version.revision)}`, text: serializeExportFile(built.file) });
  } else if (review.blocking.length === 0) {
    // Normally every builder problem is also a blocking flag; anything left over is shown as it is.
    problems.push(...built.problems);
  }

  const paymentReviewRequired = !!review.order.paymentConfirmedAt && built.ok &&
    !sameInvoice(review.order, exportedInvoice(review.order, built.file, deps.config.fallbackCurrency), deps.config.fallbackCurrency);
  return {
    mode: "export",
    paymentReviewRequired,
    orderNo,
    revision: review.version.revision,
    ready: problems.length === 0 && built.ok,
    problems,
    files,
    previewHash: await hashOfFiles(deps, JSON.stringify(["export", invoiceGuard(review.order), paymentReviewRequired]), orderNo, files),
    changes: diffValues(review.original, review.values).map((change) => ({ ...change, label: fieldLabel(review.spec, change.field) })),
    acceptedDifferences,
    amendment: await previousVersionDiff(deps, review),
  };
}

export type ApprovalResult = { paths: string[]; orderNo: string };

/**
 * A person approves the preview. The files are rebuilt and must be identical to what was shown (same hash);
 * only then are they handed to the Navision gateway, which checks each file's hash once more before writing.
 */
export async function approveAndExport(deps: ExportDeps, actor: Actor, input: { orderNo: string; previewHash: string }): Promise<ApprovalResult> {
  requireSalesRole(actor);
  const review = await loadPoReview(deps, input.orderNo);
  const preview = await previewForReview(deps, review);
  requireThat(preview.mode === "export", "This order is waiting for a cancellation to be confirmed, not for an export.");
  requireThat(preview.ready, `The export cannot be approved yet: ${preview.problems.join(" ")}`);
  requireThat(preview.previewHash === input.previewHash, "The order or Navision data changed after the preview was opened. Review the preview again before approving.");

  const now = deps.clock.now();
  const staged: ExportWrite[] = [];
  const results: ExportResult[] = [];
  let exported: SalesOrderExport | null = null;
  // The customer card comes first, so the order never refers to a customer that was not sent.
  for (const file of preview.files) {
    const approval = { approvedBy: actor.name, approvedAt: now, previewHash: sha256OfText(file.text), stage: (write: ExportWrite) => staged.push(write) };
    if (file.kind === "customer_card") {
      results.push(await deps.navision.createCustomerCard(JSON.parse(file.text) as CustomerCardExport, approval));
    } else {
      exported = parseSalesOrderExport(file.text);
      results.push(await deps.navision.exportSalesOrder(exported, approval));
    }
  }
  if (!exported) throw new UserError("The preview did not contain a sales order file.");
  const orderFile = results[results.length - 1];

  const approved = exported;
  const invoice = exportedInvoice(review.order, approved, deps.config.fallbackCurrency);
  await deps.db.$transaction(async db => {
    // An amendment supersedes the previously approved revision.
    await db.poVersion.updateMany({ where: { orderNo: input.orderNo, status: "exported" }, data: { status: "superseded" } });
    const claimed = await db.poVersion.updateMany({
      where: { id: review.version.id, status: "draft" },
      data: { status: "exported", exportPath: orderFile.path, exportHash: orderFile.sha256, exportJson: serializeExportFile(approved), exportedAt: now, exportedBy: actor.name },
    });
    requireThat(claimed.count === 1, "This version was already processed.");
    const changed = await db.order.updateMany({
      where: { ...invoiceGuard(review.order), currentPoVersionId: review.version.id, fulfilmentRevision: review.order.fulfilmentRevision },
      data: {
        fulfilmentRevision: { increment: 1 },
        exportedAt: review.order.exportedAt ?? now,
        poNumber: approved.customerPoNumber,
        ...invoice,
        promisedShipDate: approved.promisedShipDate,
        paymentTerms: approved.paymentTerms,
        // The proforma invoice exists from the first export on; payment waiting time is counted from here.
        piIssuedAt: review.order.piDocumentId !== invoice.piDocumentId ? now : review.order.piIssuedAt ?? now,
      },
    });
    requireThat(changed.count === 1, "The order changed. Refresh the preview.");
    await reviewRevisedPayment(db, deps, actor, review.order, invoice);
    for (const commit of staged) await commit(db);
    await recordAudit({ db, clock: deps.clock }, {
      actor,
      action: "export_approved",
      entityType: "order",
      entityId: input.orderNo,
      orderNo: input.orderNo,
      newValue: results.map((result) => result.path).join("\n"),
      summary:
        `${actor.name} approved the preview of ${input.orderNo} revision ${preview.revision}. ` +
        `Saved for Navision · ${results.map((result) => result.path).join(", ")}.`,
    });
  });
  return { paths: results.map((result) => result.path), orderNo: input.orderNo };
}

// ------------------------------------------------------------------------------------- cancellation

/** The revision number a cancellation file would get: the cancellation document's own, or the next free one. */
function cancellationRevision(versions: PoVersionRow[]): number {
  const draftCancellation = versions.find((version) => version.kind === "cancellation" && version.status === "draft");
  return draftCancellation ? draftCancellation.revision : Math.max(0, ...versions.map((version) => version.revision)) + 1;
}

/**
 * What cancelling the order would do. If the order was exported, a "cancelled" revision of the same file is shown
 * for approval. If it was never exported, nothing is written and the draft is simply closed.
 */
export async function buildCancellationPreview(deps: ExportDeps, orderNo: string): Promise<ExportPreview> {
  return (await cancellationReview(deps, orderNo)).preview;
}

async function cancellationReview(deps: ExportDeps, orderNo: string) {
  const order = await getOrder(deps, orderNo);
  const versions = await listPoVersions(deps, orderNo);
  const revision = cancellationRevision(versions);
  const lastExported = versions.findLast(version => version.status === "exported");
  const problems: string[] = [];
  if (order.status === "cancelled") problems.push(`${orderNo} is already cancelled.`);

  const files: PreviewFile[] = [];
  if (lastExported?.exportJson) {
    const cancelled = buildCancellationExport(parseSalesOrderExport(lastExported.exportJson), revision);
    files.push({ kind: "sales_order", path: `export/salesOrders/${salesOrderFileName(orderNo, revision)}`, text: serializeExportFile(cancelled) });
  }
  const preview: ExportPreview = {
    mode: "cancellation",
    orderNo,
    revision,
    ready: problems.length === 0,
    problems,
    files,
    previewHash: await hashOfFiles(deps, "cancellation", orderNo, files),
    changes: [],
    acceptedDifferences: [],
    amendment: null,
  };
  return { preview, order, versions };
}

/** A person confirms the cancellation, with a reason. Closes the draft, or writes the cancelled revision for Navision. */
export async function approveCancellation(
  deps: ExportDeps,
  actor: Actor,
  input: { orderNo: string; previewHash: string; reason: string },
): Promise<ApprovalResult> {
  requireSalesRole(actor);
  requireThat(input.reason.trim().length >= 3, "A reason is required to cancel an order.");
  const { preview, order, versions } = await cancellationReview(deps, input.orderNo);
  requireThat(preview.ready, preview.problems.join(" "));
  requireThat(preview.previewHash === input.previewHash, "The order or Navision data changed after the preview was opened. Review it again before confirming.");

  const now = deps.clock.now();
  const paths: string[] = [];
  const staged: ExportWrite[] = [];
  const cancellationVersion = versions.find((version) => version.kind === "cancellation" && version.status === "draft");
  const published: { result: ExportResult; file: PreviewFile }[] = [];
  for (const file of preview.files) {
    const cancelled = parseSalesOrderExport(file.text);
    const result = await deps.navision.exportSalesOrder(cancelled, {
      approvedBy: actor.name, approvedAt: now, previewHash: sha256OfText(file.text), stage: write => staged.push(write),
    });
    paths.push(result.path);
    published.push({ file, result });
  }
  await deps.db.$transaction(async db => {
    for (const { file, result } of published) {
      if (cancellationVersion) {
        await db.poVersion.update({
          where: { id: cancellationVersion.id },
          data: { status: "exported", exportPath: result.path, exportHash: result.sha256, exportJson: file.text, exportedAt: now, exportedBy: actor.name },
        });
      }
    }
    // Whatever was still a draft is closed with the order.
    await db.poVersion.updateMany({ where: { orderNo: input.orderNo, status: "draft" }, data: { status: "cancelled" } });
    const changed = await db.order.updateMany({
      where: { orderNo: input.orderNo, status: "open", fulfilmentRevision: order.fulfilmentRevision, currentPoVersionId: order.currentPoVersionId },
      data: { status: "cancelled", cancelledAt: now, cancelledBy: actor.name, cancelReason: input.reason.trim() },
    });
    requireThat(changed.count === 1, "The order was closed or changed. Refresh the cancellation preview.");
    for (const commit of staged) await commit(db);
    await recordAudit({ db, clock: deps.clock }, {
      actor,
      action: "order_cancelled",
      entityType: "order",
      entityId: input.orderNo,
      orderNo: input.orderNo,
      reason: input.reason.trim(),
      newValue: paths.join("\n") || null,
      summary:
        paths.length > 0
          ? `${actor.name} cancelled ${input.orderNo}. Saved for Navision · ${paths.join(", ")}.`
          : `${actor.name} cancelled ${input.orderNo}. The draft was closed without creating an export.`,
    });
  });
  return { paths, orderNo: input.orderNo };
}

/** The last file that was exported for an order (its lines, total and promised ship date), or null while it is a draft. */
export async function exportedOrderFile(deps: Pick<Deps, "db">, orderNo: string): Promise<SalesOrderExport | null> {
  const version = await latestExportedVersion(deps, orderNo);
  if (!version?.exportJson) return null;
  const file = parseSalesOrderExport(version.exportJson);
  if (file.status !== "cancelled") return file;
  // After a cancellation the previous open revision still describes what the order was.
  const earlier = await deps.db.poVersion.findFirst({
    where: { orderNo, exportJson: { not: null }, kind: { not: "cancellation" } },
    orderBy: { revision: "desc" },
  });
  return earlier?.exportJson ? parseSalesOrderExport(earlier.exportJson) : file;
}
