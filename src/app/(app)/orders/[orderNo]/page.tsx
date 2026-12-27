// What: the page of one order: where it stands (status, owner, next action, tasks), what was exported, deliveries, PO versions, and the timeline.
// Who calls it: the order dashboard, the Inbox and the review and preview pages link here.
// To extend: status, owner and next action (story 6) are derived in src/domain/order and shown at the top of this page.
import { randomUUID } from "node:crypto";
import Link from "next/link";
import { notFound } from "next/navigation";
import { readMessages } from "@/app/_lib/forms";
import { requireArea } from "@/app/_lib/session";
import { type Area, canOpen, canOpenPath, mayDownloadPi } from "@/domain/access";
import { Notices } from "@/components/Notices";
import { OrderStatusBadge, ShipRiskBadge } from "@/components/OrderBadges";
import { PageHeader } from "@/components/PageHeader";
import { Timeline } from "@/components/Timeline";
import { displayMoney } from "@/domain/money";
import { formatDate, formatDateTime } from "@/domain/time";
import { listApprovedExports, mayReadExports } from "@/services/approvedExports";
import { listOrderTimeline } from "@/services/audit";
import { getDeps } from "@/services/deps";
import { UserError } from "@/services/errors";
import { getFulfilment } from "@/services/fulfilment";
import { getOrderOverview } from "@/services/orderDashboard";
import { getOrder, listPoVersions } from "@/services/orders";
import { exportedOrderFile } from "@/services/poExport";
import { recordDeliveryAction } from "./actions";

const KIND_LABELS: Record<string, string> = { new: "PO", amendment: "Amendment", cancellation: "Cancellation" };
const STATUS_LABELS: Record<string, string> = {
  draft: "Draft",
  exported: "Exported",
  superseded: "Replaced",
  cancelled: "Cancelled",
  void: "Withdrawn",
};

export default async function OrderPage(props: PageProps<"/orders/[orderNo]">) {
  const { orderNo } = await props.params;
  const searchParams = await props.searchParams;
  const member = await requireArea("orders");
  const deps = await getDeps();

  let order;
  try {
    order = await getOrder(deps, orderNo);
  } catch (error) {
    if (error instanceof UserError) notFound();
    throw error;
  }
  const versions = await listPoVersions(deps, orderNo);
  const documents = await deps.db.document.findMany({ where: { id: { in: versions.map((version) => version.documentId) } }, select: { id: true, fileName: true } });
  const exported = await exportedOrderFile(deps, orderNo);
  const fulfilment = await getFulfilment(deps, orderNo);
  const timeline = (await listOrderTimeline(deps, orderNo)).filter((event) =>
    member.role === "finance" || (!event.action.startsWith("proof_") && !event.action.startsWith("payment_") && !event.action.startsWith("vendor_payment_")));
  const overview = await getOrderOverview(deps, order);
  const status = overview.result;
  const current = versions.find((version) => version.id === order.currentPoVersionId);
  const exportsForOrder = exported && mayReadExports(deps, member) ? await listApprovedExports(deps, member, orderNo) : [];
  // A PI-only order has no customer PO versions or OrderFlow sales export.
  const proforma = versions.length === 0
    ? order.piDocumentId ? { id: order.piDocumentId } : await deps.db.document.findFirst({
        where: { routedKind: "proforma", routedId: orderNo }, orderBy: [{ confirmedAt: "desc" }, { id: "desc" }], select: { id: true },
      })
    : null;
  const open = order.status === "open";
  // Least privilege: links and buttons appear only for the areas this member's role uses (src/domain/access.ts).
  const can = (area: Area): boolean => canOpen(member, area, deps.config.roleAccess);
  const canRecordDelivery = open && (member.role === "sales" || member.role === "purchase");

  return (
    <>
      <PageHeader
        title={`${orderNo}: ${order.customerName ?? "customer not read"}`}
        subtitle={
          proforma
            ? `Ordered without a PO document · started from Spectra's proforma invoice, received ${formatDateTime(order.receivedAt, deps.config.timeZone)}`
            : `Customer PO ${order.poNumber ?? "(number not read)"} · received ${formatDateTime(order.receivedAt, deps.config.timeZone)}`
        }
      >
        {proforma && can("inbox") ? (
          <Link className="btn btn-secondary" href={`/documents/${proforma.id}`}>
            Open the proforma invoice
          </Link>
        ) : null}
        {!proforma && can("poReview") ? (
          <Link className="btn btn-secondary" href={`/orders/${orderNo}/review`}>
            Review the PO
          </Link>
        ) : null}
        {open && can("poReview") && current?.status === "draft" ? (
          <Link className="btn" href={`/orders/${orderNo}/preview`}>
            {current.kind === "cancellation" ? "Review the cancellation" : "Preview the export"}
          </Link>
        ) : null}
        {(exported || order.piDocumentId) && mayDownloadPi(member, order.piDocumentId, deps.config.roleAccess) ? (
          <a className="btn btn-secondary" href={`/api/orders/${orderNo}/pi`} data-testid="download-pi">
            {order.piDocumentId ? "Download original PI (PDF)" : "Download PI (PDF)"}
          </a>
        ) : null}
        {open && can("poReview") ? (
          <Link className="btn btn-danger" href={`/orders/${orderNo}/preview?mode=cancel`}>
            Cancel order
          </Link>
        ) : null}
      </PageHeader>
      <Notices messages={readMessages(searchParams)} />

      {order.status === "cancelled" ? (
        <div className="notice notice-warning" data-testid="order-cancelled">
          Cancelled by {order.cancelledBy} on {formatDateTime(order.cancelledAt, deps.config.timeZone)}. Reason: {order.cancelReason}
        </div>
      ) : null}

      {/* Story 6: status, owner, delay reason and next action are derived, never typed in. */}
      <div className="card" data-testid="order-status">
        <div className="row" style={{ justifyContent: "space-between" }}>
          <h2 style={{ margin: 0 }}>Where this order stands</h2>
          <span className="row">
            <OrderStatusBadge status={status.status} />
            <ShipRiskBadge risk={status.shipRisk} />
          </span>
        </div>
        <table className="table" style={{ marginTop: 8 }}>
          <tbody>
            <tr>
              <td className="muted" style={{ width: "22%" }}>
                Owner
              </td>
              <td data-testid="owner">{status.owner ?? "nobody: nothing is left to do"}</td>
            </tr>
            <tr>
              <td className="muted">Next action</td>
              <td data-testid="next-action">{status.nextAction}</td>
            </tr>
            {status.blockerReason ? (
              <tr>
                <td className="muted">What holds it up</td>
                <td data-testid="delay-reason">{status.blockerReason}</td>
              </tr>
            ) : null}
            <tr>
              <td className="muted">Promised ship date</td>
              <td>
                {order.promisedShipDate ? formatDate(order.promisedShipDate) : proforma ? "missing from the reference data" : "not set yet"}
                {!order.promisedShipDate && proforma ? (
                  <span className="muted"> · This date comes from the Navision reference snapshot.</span>
                ) : status.shipRiskNote ? (
                  <span className="muted"> · {status.shipRiskNote}</span>
                ) : null}
              </td>
            </tr>
            <tr>
              <td className="muted">Update for the customer</td>
              <td>
                <span className="readonly-value" data-testid="customer-update">
                  {overview.customerUpdate}
                </span>
              </td>
            </tr>
          </tbody>
        </table>
        {status.tasks.length > 0 ? (
          <table className="table" data-testid="order-tasks">
            <thead>
              <tr>
                <th>Open task</th>
                <th>Assigned to</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {status.tasks.map((task) => (
                <tr key={`${task.href}-${task.title}`}>
                  <td>{task.title}</td>
                  <td>{task.assignee}</td>
                  <td className="right">
                    {canOpenPath(member, task.href, deps.config.roleAccess) ? <Link href={task.href}>Open</Link> : <span className="muted">their page</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : null}
        {overview.shipments.length > 0 ? (
          <p className="muted small" style={{ marginTop: 8 }}>
            Shipments for this order:{" "}
            {overview.shipments.map((view, index) => (
              <span key={view.shipment.shipmentNo}>
                {index > 0 ? ", " : ""}
                {can("shipments") ? (
                  <Link href={`/shipments/${view.shipment.shipmentNo}`}>
                    {view.shipment.shipmentNo} ({view.direction === "inbound" ? "incoming" : "outgoing"}, {view.reference})
                  </Link>
                ) : (
                  `${view.shipment.shipmentNo} (${view.direction === "inbound" ? "incoming" : "outgoing"}, ${view.reference})`
                )}
              </span>
            ))}
          </p>
        ) : null}
      </div>

      <div className="grid-2">
        <div>
          <div className="card card-tight">
            <div className="card-title">{exported ? open ? "Last approved sales order" : "Sales order before cancellation" : proforma ? "From the uploaded proforma invoice" : "Not exported yet"}</div>
            {exported ? (
              <table className="table">
                <tbody>
                  <tr>
                    <td className="muted">Customer</td>
                    <td>
                      {exported.customer.name} <span className="muted">({exported.customer.customerNo ?? "awaiting Navision customer number"})</span>
                    </td>
                  </tr>
                  <tr>
                    <td className="muted">Promised ship date</td>
                    <td>{formatDate(exported.promisedShipDate)}</td>
                  </tr>
                  <tr>
                    <td className="muted">Total</td>
                    <td>
                      {exported.currency} {displayMoney(exported.totalAmount)}
                    </td>
                  </tr>
                  <tr>
                    <td className="muted">Payment terms</td>
                    <td>{exported.paymentTerms === "advance" ? "Advance payment" : "Credit"}</td>
                  </tr>
                  <tr>
                    <td className="muted">Proforma invoice</td>
                    <td>
                      {order.piDocumentId && can("inbox") ? <Link href={`/documents/${order.piDocumentId}`}>{order.piNumber}</Link> : order.piNumber}
                      {order.piDocumentId && <> · {order.currency ?? deps.config.fallbackCurrency} {displayMoney(order.totalAmount)}</>} <span className="muted">issued {formatDateTime(order.piIssuedAt, deps.config.timeZone)}</span>
                    </td>
                  </tr>
                </tbody>
              </table>
            ) : proforma ? (
              <table className="table">
                <tbody>
                  <tr>
                    <td className="muted">Customer</td>
                    <td>
                      {order.customerName} <span className="muted">({order.customerNo ?? "no customer card found"})</span>
                    </td>
                  </tr>
                  <tr>
                    <td className="muted">Total (from the proforma invoice)</td>
                    <td>
                      {order.currency} {displayMoney(order.totalAmount)}
                    </td>
                  </tr>
                  <tr>
                    <td className="muted">Payment terms</td>
                    <td>{order.paymentTerms === "advance" ? "Advance payment" : "Credit"}</td>
                  </tr>
                  <tr>
                    <td className="muted">Proforma invoice</td>
                    <td>
                      {can("inbox") ? <Link href={`/documents/${proforma.id}`}>{order.piNumber}</Link> : order.piNumber} <span className="muted">issued {formatDateTime(order.piIssuedAt, deps.config.timeZone)}</span>
                    </td>
                  </tr>
                </tbody>
              </table>
            ) : null}
          </div>

          {exported ? (
            <div className="card stack" data-testid="navision-exports">
              <h2>Navision exports</h2>
              <p className="muted">OrderFlow saves approved files for manual handoff. Live posting to Navision is off.</p>
              {exportsForOrder.map(({ file, kind, approvedAt, approvedBy, referenceVersion }) => (
                <div key={file} style={{ overflowWrap: "anywhere" }}>
                  <a href={`/api/orders/${encodeURIComponent(orderNo)}/exports?file=${encodeURIComponent(file)}`} download>
                    {kind === "cancellation" ? "Cancellation" : kind === "customer_card" ? "Customer card" : "Sales order"} · {file}
                  </a>
                  <div className="muted small">{formatDateTime(approvedAt, deps.config.timeZone)} · {approvedBy} · Snapshot <code>{referenceVersion}</code></div>
                </div>
              ))}
            </div>
          ) : null}

          {fulfilment ? (
            <div className="card card-tight" data-testid="fulfilment">
              <div className="card-title row" style={{ justifyContent: "space-between" }}>
                <span>Delivered and remaining</span>
                <span className={fulfilment.state === "complete" ? "badge badge-ok" : fulfilment.state === "partial" ? "badge badge-warning" : "badge badge-neutral"}>
                  {fulfilment.state === "complete" ? "Fully delivered" : fulfilment.state === "partial" ? "Partly delivered" : "Nothing delivered yet"}
                </span>
              </div>
              <table className="table">
                <thead>
                  <tr>
                    <th>Part</th>
                    <th className="right">Ordered</th>
                    <th className="right">Delivered</th>
                    <th className="right">Remaining</th>
                    {canRecordDelivery ? <th>Record a delivery</th> : null}
                  </tr>
                </thead>
                <tbody>
                  {fulfilment.lines.map((line) => (
                    <tr key={line.itemNo}>
                      <td>
                        <span className="mono">{line.itemNo}</span>
                        <div className="muted small">{line.description}</div>
                      </td>
                      <td className="right">{line.ordered}</td>
                      <td className="right">{line.delivered}</td>
                      <td className="right">
                        <strong>{line.remaining}</strong>
                      </td>
                      {canRecordDelivery ? (
                        <td>
                          {line.remaining > 0 ? (
                            <form action={recordDeliveryAction} className="inline-form">
                              <input type="hidden" name="requestId" value={randomUUID()} />
                              <input type="hidden" name="orderNo" value={orderNo} />
                              <input type="hidden" name="partNo" value={line.itemNo} />
                              <input type="number" name="quantity" min={1} max={line.remaining} placeholder="Qty" aria-label={`Delivered quantity of ${line.itemNo}`} style={{ width: 80 }} required />
                              <button className="btn btn-secondary btn-small" type="submit">
                                Record
                              </button>
                            </form>
                          ) : (
                            <span className="muted">Complete</span>
                          )}
                        </td>
                      ) : null}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}

          <div className="card card-tight">
            <div className="card-title">PO versions ({versions.length})</div>
            <table className="table">
              <thead>
                <tr>
                  <th>Revision</th>
                  <th>Kind</th>
                  <th>Status</th>
                  <th>Document</th>
                  <th>Exported</th>
                </tr>
              </thead>
              <tbody>
                {versions.map((version) => {
                  const document = documents.find((candidate) => candidate.id === version.documentId);
                  return (
                    <tr key={version.id}>
                      <td>
                        {can("poReview") ? <Link href={`/orders/${orderNo}/review?version=${version.id}`}>Revision {version.revision}</Link> : `Revision ${version.revision}`}
                      </td>
                      <td>{KIND_LABELS[version.kind] ?? version.kind}</td>
                      <td>{STATUS_LABELS[version.status] ?? version.status}</td>
                      <td className="mono">{document ? can("inbox") ? <Link href={`/documents/${document.id}`}>{document.fileName}</Link> : document.fileName : "(missing)"}</td>
                      <td>{version.exportedAt ? `${formatDateTime(version.exportedAt, deps.config.timeZone)} by ${version.exportedBy}` : ""}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>

        <div className="card">
          <h2>Timeline</h2>
          <Timeline timeZone={deps.config.timeZone} entries={timeline} />
        </div>
      </div>
    </>
  );
}
