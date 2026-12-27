import Link from "next/link";
import { readMessages } from "@/app/_lib/forms";
import { requireArea } from "@/app/_lib/session";
import { ConfirmButton } from "@/components/ConfirmButton";
import { Notices } from "@/components/Notices";
import { PageHeader } from "@/components/PageHeader";
import { AREAS, areaNames, staffRoles, supportedArea } from "@/domain/access";
import { ROLE_LABELS } from "@/domain/audit";
import type { StaffRole } from "@/domain/navision";
import { getDeps } from "@/services/deps";
import { addRole, editRole, updatePermissions } from "./actions";
import styles from "../policy.module.css";

export default async function PermissionsPage({ searchParams }: PageProps<"/settings/permissions">) {
  await requireArea("settings");
  const { db } = await getDeps();
  const rows = await db.accessRole.findMany({ orderBy: { name: "asc" }, include: { _count: { select: { members: true } } } });
  const roles = rows.map(row => ({ ...row, areas: JSON.parse(row.areas) as string[] }));
  return (
    <div className={styles.page}>
      <PageHeader title="Role permissions" subtitle="Choose which areas staff can open on the web and through the mobile API.">
        <Link href="/settings/users" className="btn btn-secondary">Manage users</Link>
      </PageHeader>
      <Notices messages={readMessages(await searchParams)} />
      <details className={"card " + styles.panel}>
        <summary>Add role</summary>
        <form action={addRole}>
          <div className={styles.fields}>
            <div><label htmlFor="name">Role name</label><input type="text" id="name" name="name" placeholder="e.g. Regional sales" required minLength={2} maxLength={64} /></div>
            <div><label htmlFor="workflow">Workflow template</label><select id="workflow" name="workflow" required defaultValue="">
              <option value="" disabled>Choose a template</option>
              {staffRoles.map(role => <option key={role} value={role}>{ROLE_LABELS[role]}</option>)}
            </select></div>
            <div><label htmlFor="initial">Starting access</label><select id="initial" name="initial">
              <option value="restricted">Outbox only (settings for IT)</option>
              <option value="template">Template defaults</option>
            </select></div>
          </div>
          <p>The template fixes the actions a user can take. Only the IT administrator template grants full control of settings and users.</p>
          <div className={styles.controls}><button className="btn">Create role</button></div>
        </form>
      </details>
      <form action={updatePermissions} key={roles.map(r => r.id + r.revision).join(".")}>
        <section className="card">
          <div className={styles.heading}><h2>Access by role</h2>
            <p>Keep a starting page for each role. A dash marks an area unavailable to that workflow.</p></div>
          <small className={styles.scrollHint}>Scroll sideways to see more roles.</small>
          <div className={styles.scroll} tabIndex={0} role="region" aria-label="Role access table">
            <table className={styles.matrix}>
              <thead><tr><th scope="col">Area</th>{roles.map(role =>
                <th scope="col" key={role.id}>{role.name}
                  <input type="hidden" name="roleId" value={role.id} />
                  <input type="hidden" name={"revision." + role.id} value={role.revision} />
                </th>)}</tr></thead>
              <tbody>{areaNames.map(area =>
                <tr key={area}>
                  <th scope="row">{AREAS[area]}</th>
                  {roles.map(role => <td key={role.id}>
                    {!supportedArea(role.workflow as StaffRole, area) ? <span aria-label="Unavailable">—</span> :
                      area === "settings" ? <><input type="hidden" name={role.id} value={area} /><strong>Always</strong></> :
                      <input type="checkbox" name={role.id} value={area} aria-label={role.name + " · " + AREAS[area]}
                        defaultChecked={role.areas.includes(area)} />}
                  </td>)}
                </tr>)}</tbody>
            </table>
          </div>
          <p>Opening an area preserves its record and action rules. Only Finance can confirm payment and only the assigned approver can decide an SPR.</p>
          <div className={styles.controls}><button className="btn" type="submit">Save permissions</button></div>
        </section>
      </form>
      <section className="card">
        <div className={styles.heading}><h2>Manage roles</h2><p>Rename a role or delete it once all users have been reassigned.</p></div>
        {roles.map(role => <details key={role.id + role.revision} className={styles.entry}>
          <summary><span>{role.name}<small>{ROLE_LABELS[role.workflow as StaffRole]} workflow</small></span>
            <span className="muted">{role._count.members} {role._count.members === 1 ? "user" : "users"}</span></summary>
          <div className={styles.inline}>
            <form action={editRole} className={styles.inline}>
              <input type="hidden" name="id" value={role.id} /><input type="hidden" name="revision" value={role.revision} />
              <input type="text" aria-label={"Rename " + role.name} name="name" defaultValue={role.name} required minLength={2} maxLength={64} />
              <button className="btn btn-secondary">Rename</button>
            </form>
            {!role._count.members && <form action={editRole}>
              <input type="hidden" name="id" value={role.id} /><input type="hidden" name="revision" value={role.revision} />
              <input type="hidden" name="action" value="delete" />
              <ConfirmButton className="btn btn-danger" question={"Delete " + role.name + "?"}>Delete role</ConfirmButton>
            </form>}
          </div>
        </details>)}
      </section>
    </div>
  );
}
