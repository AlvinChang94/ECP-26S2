import type { PoVersionDiff } from "@/domain/po/amend";

export function RevisionChanges({ diff }: { diff: PoVersionDiff }) {
  return (
    <table className="table">
      <thead>
        <tr>
          <th>What</th>
          <th>Before</th>
          <th>Now</th>
        </tr>
      </thead>
      <tbody>
        {diff.header.map((change) => (
          <tr key={change.label}>
            <td>{change.label}</td>
            <td>{change.before ?? "(empty)"}</td>
            <td>{change.after ?? "(empty)"}</td>
          </tr>
        ))}
        {diff.lines.map((change, index) => (
          <tr key={`${change.partNo}-${index}`}>
            <td>
              <span className="mono">{change.partNo}</span> <span className="badge badge-neutral">{change.change}</span>
            </td>
            <td>{change.before ? `${change.before.quantity ?? "?"} at ${change.before.unitPrice ?? "?"}` : "(not on the order)"}</td>
            <td>{change.after ? `${change.after.quantity ?? "?"} at ${change.after.unitPrice ?? "?"}` : "(removed)"}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
