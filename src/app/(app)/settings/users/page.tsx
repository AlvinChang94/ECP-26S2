import Link from "next/link";
import { readMessages } from "@/app/_lib/forms";
import { areaPage } from "@/app/_lib/session";
import { ConfirmButton } from "@/components/ConfirmButton";
import { Notices } from "@/components/Notices";
import { PageHeader } from "@/components/PageHeader";
import { ROLE_LABELS } from "@/domain/audit";
import type { StaffRole } from "@/domain/navision";
import { addUser, routeApprovals, updateUser } from "./actions";
import { MfaReset } from "./MfaReset";
import { PasswordReset } from "./PasswordReset";
import styles from "../policy.module.css";

export default async function UsersPage({ searchParams }: PageProps<"/settings/users">) {
  const { member: current, deps } = await areaPage("settings");
  const { auth, db, config, navision } = deps;
  const [roles, users, directory] = await Promise.all([
    db.accessRole.findMany({ orderBy: { name: "asc" } }),
    db.staffBinding.findMany({ orderBy: { name: "asc" }, select: { staffId: true, username: true, name: true,
      email: true, role: true, active: true, revision: true, accessRole: { select: { name: true, workflow: true } } } }),
    navision.getStaffDirectory(),
  ]);
  const approvers = users.filter(u => u.active && u.accessRole.workflow === "approver" && config.roleAccess[u.role]?.includes("spr"));
  function profile(user?: typeof users[number]) {
    const prefix = user?.staffId ?? "new";
    return <div className={styles.fields}>
      <div><label htmlFor={prefix + "-name"}>Display name</label>
        <input id={prefix + "-name"} type="text" name="name" required minLength={2} maxLength={64} defaultValue={user?.name} /></div>
      <div><label htmlFor={prefix + "-email"}>Contact email</label>
        <input id={prefix + "-email"} type="email" name="email" required maxLength={150} defaultValue={user?.email} /></div>
      <div><label htmlFor={prefix + "-role"}>OrderFlow role</label>
        <select name="role" id={prefix + "-role"} defaultValue={user?.role ?? ""} required>
          <option value="" disabled>Choose a role</option>
          {roles.map(r => <option key={r.id} value={r.id} disabled={user?.staffId === current.id && r.workflow !== "admin"}>
            {r.name}{r.name !== ROLE_LABELS[r.workflow as StaffRole] ? " · " + ROLE_LABELS[r.workflow as StaffRole] : ""}
          </option>)}
        </select></div>
    </div>;
  }

  return <div className={styles.page}>
    <PageHeader title="Users" subtitle="Manage who can sign in to OrderFlow and what they can do.">
      <Link href="/settings/permissions" className="btn btn-secondary">Manage roles</Link>
    </PageHeader>
    <Notices messages={readMessages(await searchParams)} />
    <details className={"card " + styles.panel}>
      <summary>Add user</summary>
      {auth?.enroll ? <form action={addUser} autoComplete="off">
        {profile()}
        <div className={styles.fields}>
          <div><label htmlFor="mode">Cognito account</label><select id="mode" name="mode">
            <option value="create">Create new</option><option value="link">Link existing</option>
          </select></div>
          <div><label htmlFor="username">Sign-in username</label>
            <input name="username" id="username" type="text" autoComplete="off" minLength={2} maxLength={128} required /></div>
          <div><label htmlFor="temporaryPassword">Temporary password (new only)</label>
            <input id="temporaryPassword" type="password" name="temporaryPassword" autoComplete="new-password" minLength={14} maxLength={256} /></div>
        </div>
        <p>For a new account, use at least 14 characters with uppercase, lowercase, a number and a symbol. Share the password privately. It expires in two days. The user changes it and sets up MFA on first sign-in.</p>
        <p>For an existing account, leave the password blank. Its one Cognito group must match the role’s workflow. No invitation email is sent.</p>
        <div className={styles.controls}><button className="btn">Add user</button></div>
      </form> : <p>Connect the staff Cognito pool to enroll users.</p>}
    </details>
    <section className="card">
      <div className={styles.heading}><h2>Staff directory</h2>
        <p>Expand a user to edit their details, reset a password, reissue a temporary password or replace a lost authenticator. Changing roles or disabling a user ends their OrderFlow sessions. Disable a user before removing them.</p>
      </div>
      {!users.length && <p>No linked users yet.</p>}
      {users.map(user => {
        const self = current.id === user.staffId;
        const target = <><input type="hidden" name="id" value={user.staffId} /><input type="hidden" name="revision" value={user.revision} /></>;
        return <details key={user.staffId + user.revision} className={styles.entry}>
          <summary><span>{user.name}{self && " (you)"}<small>{user.username}</small></span>
            <span className="muted">{user.accessRole.name}</span>
            <span className={"badge " + (user.active ? "badge-ok" : "badge-neutral")}>{user.active ? "Active" : "Disabled"}</span></summary>
          <form action={updateUser}>
            {target}{profile(user)}
            <p>Changing the contact email clears its personal forwarding rule. Sign-in usernames stay the same.</p>
            <div className={styles.controls}><button className="btn">Save user</button></div>
          </form>
          {!self && <div className={styles.inline}>
            {user.active && auth?.resetPassword && <PasswordReset id={user.staffId} revision={user.revision} username={user.username} />}
            {user.active && auth?.resetMfa && <MfaReset id={user.staffId} revision={user.revision} username={user.username} />}
            <form action={updateUser}>{target}<input type="hidden" name="action" value={user.active ? "disable" : "enable"} />
              {user.active ? <ConfirmButton className="btn btn-danger" question={"Disable OrderFlow access for " + user.name + "?"}>Disable access</ConfirmButton>
                : <button className="btn btn-secondary">Enable access</button>}
            </form>
            {!user.active && <form action={updateUser}>{target}<input type="hidden" name="action" value="remove" />
              <ConfirmButton className="btn btn-danger" question={"Remove " + user.name + " from OrderFlow? Their Cognito account will remain."}>Remove user</ConfirmButton>
            </form>}
          </div>}
        </details>;
      })}
    </section>
    <section className="card">
      <div className={styles.heading}><h2>SPR routing</h2><p>Choose the primary and stand-in approvers for new requests. Pending decisions stay with their assigned approvers.</p></div>
      {approvers.length < 2 ? <p>Two active approvers with SPR access are required.</p> : <form action={routeApprovals} className={styles.fields}>
        {(["approverId", "standInId"] as const).map(field => <div key={field}>
          <label htmlFor={field}>{field === "approverId" ? "Primary approver" : "Stand-in approver"}</label>
          <select id={field} name={field} required defaultValue={directory[field]}>
            <option value="" disabled>Choose an approver</option>
            {approvers.map(u => <option key={u.staffId} value={u.staffId}>{u.name}</option>)}
          </select>
        </div>)}
        <button className="btn" style={{ alignSelf: "end" }}>Save routing</button>
      </form>}
    </section>
  </div>;
}
