// What: the SPR list (story 3): suggested SPRs from stock shortages, and every SPR with its status.
// Who calls it: the "SPRs" link in the sidebar.
// To extend: the suggestion rule is suggestSprs() in src/domain/spr/suggestions.ts.
import Link from "next/link";
import { readMessages } from "@/app/_lib/forms";
import { canReadSpr } from "@/domain/access";
import { requireArea } from "@/app/_lib/session";
import { Notices } from "@/components/Notices";
import { PageHeader } from "@/components/PageHeader";
import { SprStatusBadge } from "@/components/spr/SprFacts";
import { displayMoney, formatMoney, toMoney } from "@/domain/money";
import { leaveCovering } from "@/domain/spr/stateMachine";
import { businessDate, formatDate, formatDateTime, hoursBetween } from "@/domain/time";
import { getDeps } from "@/services/deps";
import { isApproverAway, listApproverLeave, listSprs, listSuggestedSprs, staffDirectory } from "@/services/spr";
import { addLeaveAction, removeLeaveAction, setAwayAction } from "./actions";

export default async function SprListPage(props: PageProps<"/spr">) {
  const searchParams = await props.searchParams;
  const member = await requireArea("spr");
  const deps = await getDeps();
  const suggestions = member.role !== "product_manager" ? [] : await listSuggestedSprs(deps);
  const sprs = (await listSprs(deps)).filter((spr) => canReadSpr(member, spr));
  const now = deps.clock.now();
  const canRaise = member.role === "product_manager";
  // Navision's staff file plus the leave days the approver entered in the app.
  const directory = await staffDirectory(deps);
  const approver = directory.staff.find((member) => member.id === directory.approverId);
  const standIn = directory.staff.find((member) => member.id === directory.standInId);
  const away = await isApproverAway(deps);
  const isTheApprover = approver !== undefined && member.id === approver.id;
  const today = businessDate(now, deps.config.timeZone);
  const appLeave = await listApproverLeave(deps);
  const leaveNow = approver ? leaveCovering(approver.id, directory.plannedLeave, now, deps.config.timeZone) : null;
  // Every leave period that has not ended yet; "app" marks the ones the approver entered here (only those can be removed here).
  const upcomingLeave = approver
    ? directory.plannedLeave
        .filter((leave) => leave.staffId === approver.id && leave.to >= today)
        .map((leave) => ({ ...leave, app: appLeave.some((own) => own.from === leave.from && own.to === leave.to) }))
        .sort((a, b) => a.from.localeCompare(b.from))
    : [];

  return (
    <>
      <PageHeader title="SPRs">
        {canRaise ? (
          <Link className="btn" href="/spr/new">
            New SPR
          </Link>
        ) : null}
      </PageHeader>
      <Notices messages={readMessages(searchParams)} />

      <div className="card card-tight">
        <div className="card-title">Suggested SPRs: open orders need more than the stock on hand ({suggestions.length})</div>
        <table className="table">
          <thead>
            <tr>
              <th>Part</th>
              <th>Open orders</th>
              <th className="right">Needed</th>
              <th className="right">In stock</th>
              <th className="right">Short by</th>
              <th>Already requested</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {suggestions.length === 0 ? (
              <tr>
                <td colSpan={7} className="muted">
                  No shortages.
                </td>
              </tr>
            ) : null}
            {suggestions.map((suggestion) => {
              // Link the SPR to an OrderFlow order when one is among those that need the part.
              const sourceOrder = suggestion.orders.find((order) => order.orderRef.startsWith("ORD-"))?.orderRef;
              const quantity = suggestion.toRequest > 0 ? suggestion.toRequest : suggestion.shortBy;
              return (
                <tr key={suggestion.partNo} data-testid={`suggestion-${suggestion.partNo}`}>
                  <td className="mono">{suggestion.partNo}</td>
                  <td>
                    {suggestion.orders.map((order) => (
                      <div key={order.orderRef} className="small">
                        <span className="mono">{order.orderRef}</span> {order.customerName}: {order.quantity}
                      </div>
                    ))}
                  </td>
                  <td className="right">{suggestion.demandQty}</td>
                  <td className="right">{suggestion.stockQty}</td>
                  <td className="right">
                    <strong>{suggestion.shortBy}</strong>
                  </td>
                  <td>
                    {suggestion.sprs.length === 0 ? <span className="muted">nothing yet</span> : null}
                    {suggestion.sprs.map((spr) => (
                      <div key={spr.sprNo} className="small">
                        <Link href={`/spr/${spr.sprNo}`}>{spr.sprNo}</Link>: {spr.quantity} ({spr.status})
                      </div>
                    ))}
                  </td>
                  <td>
                    {suggestion.toRequest === 0 ? (
                      <span className="badge badge-ok">Covered by SPRs</span>
                    ) : canRaise ? (
                      <Link
                        className="btn btn-secondary btn-small"
                        href={`/spr/new?partNo=${encodeURIComponent(suggestion.partNo)}&quantity=${quantity}${sourceOrder ? `&orderNo=${sourceOrder}` : ""}`}
                      >
                        Open pre-filled SPR for {quantity}
                      </Link>
                    ) : (
                      <span className="muted small">A product manager can raise it</span>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <div className="card card-tight">
        <div className="card-title">All SPRs ({sprs.length})</div>
        <table className="table">
          <thead>
            <tr>
              <th>SPR</th>
              <th>Part</th>
              <th className="right">Qty</th>
              <th>Vendor</th>
              <th className="right">Total</th>
              <th>Status</th>
              <th>With</th>
              <th>Timing</th>
            </tr>
          </thead>
          <tbody>
            {sprs.length === 0 ? (
              <tr>
                <td colSpan={8} className="muted">
                  No SPRs yet.
                </td>
              </tr>
            ) : null}
            {sprs.map((spr) => (
              <tr key={spr.sprNo}>
                <td>
                  <Link href={`/spr/${spr.sprNo}`}>{spr.sprNo}</Link>
                </td>
                <td className="mono">{spr.partNo}</td>
                <td className="right">{spr.quantity}</td>
                <td>{spr.vendorName}</td>
                <td className="right">
                  {spr.currency} {displayMoney(formatMoney(toMoney(spr.unitPrice).times(spr.quantity)))}
                </td>
                <td>
                  <SprStatusBadge status={spr.status} />
                </td>
                <td>{spr.status === "Submitted" ? spr.assignedTo : spr.decidedBy ?? ""}</td>
                <td className="small">
                  {spr.status === "Submitted" && spr.submittedAt ? `waiting ${Math.floor(hoursBetween(spr.submittedAt, now))} hours` : null}
                  {spr.decidedAt && spr.submittedAt ? `decided after ${Math.round(hoursBetween(spr.submittedAt, spr.decidedAt))} hours, ${formatDateTime(spr.decidedAt, deps.config.timeZone)}` : null}
                  {spr.status === "Draft" ? "not submitted" : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* Below the SPRs on purpose: deciding and raising SPRs comes first; availability is occasional. */}
      {/* The approver's own availability: while she is away, new SPRs go straight to the stand-in (src/services/spr.ts). */}
      {isTheApprover ? (
        <div className="card row" data-testid="approver-availability">
          <span>
            {away
              ? `You are away: new SPRs go to ${standIn?.name ?? "the stand-in"}.`
              : "You receive new SPRs."}
          </span>
          <form action={setAwayAction}>
            <input type="hidden" name="away" value={away ? "false" : "true"} />
            <button className="btn btn-secondary btn-small" type="submit">
              {away ? "I am back" : "I am away"}
            </button>
          </form>
        </div>
      ) : away ? (
        <div className="notice notice-info" data-testid="approver-away">
          {approver?.name} is marked as away: new SPRs go to {standIn?.name ?? "the stand-in"}.
        </div>
      ) : null}

      {/* Planned leave: dated, so the stand-in takes over on those days without anyone pressing a switch. */}
      {isTheApprover || upcomingLeave.length > 0 ? (
        <div className="card card-tight" data-testid="approver-leave">
          <div className="card-title">{isTheApprover ? "My leave days" : `${approver?.name ?? "The approver"}'s leave days`}</div>
          {leaveNow && !isTheApprover ? (
            <div className="notice notice-info" style={{ margin: 12 }}>
              {approver?.name} is on leave until {formatDate(leaveNow.to)}: new SPRs go to {standIn?.name ?? "the stand-in"}.
            </div>
          ) : null}
          <table className="table">
            <thead>
              <tr>
                <th>First day</th>
                <th>Last day</th>
                <th>Recorded in</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {upcomingLeave.length === 0 ? (
                <tr>
                  <td colSpan={4} className="muted">
                    No leave planned.
                  </td>
                </tr>
              ) : null}
              {upcomingLeave.map((leave) => (
                <tr key={`${leave.from}-${leave.to}-${leave.app ? "app" : "navision"}`}>
                  <td>{formatDate(leave.from)}</td>
                  <td>{formatDate(leave.to)}</td>
                  <td>
                    {leave.app ? "OrderFlow" : "Navision"}
                    {leaveNow && leaveNow.from === leave.from && leaveNow.to === leave.to ? <span className="badge badge-info" style={{ marginLeft: 8 }}>now</span> : null}
                  </td>
                  <td className="right">
                    {isTheApprover && leave.app ? (
                      <form action={removeLeaveAction} className="inline-form">
                        <input type="hidden" name="from" value={leave.from} />
                        <input type="hidden" name="to" value={leave.to} />
                        <button className="btn btn-secondary btn-small" type="submit">
                          Remove
                        </button>
                      </form>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {isTheApprover ? (
            <form action={addLeaveAction} className="inline-form" style={{ padding: 12 }}>
              <label htmlFor="leave-from">First day</label>
              <input id="leave-from" name="from" type="date" min={today} required />
              <label htmlFor="leave-to">Last day</label>
              <input id="leave-to" name="to" type="date" min={today} required />
              <button className="btn btn-small" type="submit">
                Add leave
              </button>
              <span className="muted small">On these days new SPRs go to {standIn?.name ?? "your stand-in"}</span>
            </form>
          ) : null}
        </div>
      ) : null}
    </>
  );
}
