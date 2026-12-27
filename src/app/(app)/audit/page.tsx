// What: the audit log page: activity metadata for administrators, newest first, filtered by entity type.
// Who calls it: the "Audit log" link in the sidebar.
// To extend: events are written by recordAudit() in src/services/audit.ts; this page only lists them.
import { requireArea } from "@/app/_lib/session";
import { readMessages } from "@/app/_lib/forms";
import { Notices } from "@/components/Notices";
import { PageHeader } from "@/components/PageHeader";
import { ROLE_LABELS, type ActorRole } from "@/domain/audit";
import { formatDateTime } from "@/domain/time";
import { listAuditLog } from "@/services/audit";
import { getDeps } from "@/services/deps";

const ENTITY_TYPES = ["document", "order", "spr", "payment", "shipment", "alias", "outbox", "system"];

export default async function AuditPage(props: PageProps<"/audit">) {
  await requireArea("audit");
  const searchParams = await props.searchParams;
  const entityType = typeof searchParams.entityType === "string" ? searchParams.entityType : "";
  const deps = await getDeps();
  const events = await listAuditLog(deps, { entityType: entityType || undefined });

  return (
    <>
      <PageHeader title="Audit log" />
      <Notices messages={readMessages(searchParams)} />
      <form method="get" className="card row">
        <select name="entityType" defaultValue={entityType} aria-label="Kind of record">
          <option value="">All records</option>
          {ENTITY_TYPES.map((type) => (
            <option key={type} value={type}>
              {type}
            </option>
          ))}
        </select>
        <button className="btn btn-secondary" type="submit">
          Filter
        </button>
        <span className="muted">Showing {events.length} event{events.length === 1 ? "" : "s"} (newest 200 at most)</span>
      </form>
      <div className="card card-tight">
        <table className="table">
          <thead>
            <tr>
              <th>When</th>
              <th>Who</th>
              <th>Action</th>
              <th>Record</th>
            </tr>
          </thead>
          <tbody>
            {events.length === 0 ? (
              <tr>
                <td colSpan={4} className="muted">
                  No events match.
                </td>
              </tr>
            ) : null}
            {events.map((event) => (
              <tr key={event.id}>
                <td className="nowrap">{formatDateTime(event.at, deps.config.timeZone)}</td>
                <td>
                  {event.actorName}
                  <div className="muted small">{ROLE_LABELS[event.actorRole as ActorRole] ?? event.actorRole}</div>
                </td>
                <td className="mono">{event.action}</td>
                <td className="mono">
                  {event.entityType} {event.orderNo ?? event.entityId}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}
