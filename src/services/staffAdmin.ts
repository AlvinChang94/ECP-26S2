import { randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import type { Cognito, StaffIdentity } from "@/adapters/cognito";
import { emailRouteKey } from "@/adapters/emailPolicy";
import { StoredGateway } from "@/adapters/navision/storedGateway";
import { canActOnShipment, defaultAccess, staffRoles, type Area } from "@/domain/access";
import type { Actor } from "@/domain/audit";
import type { StaffRole } from "@/domain/navision";
import { recordAudit } from "./audit";
import type { Deps } from "./deps";
import { requireThat, UserError } from "./errors";
import { APPROVER_AWAY_SETTING, APPROVER_LEAVE_SETTING } from "@/domain/spr/leave";
import { checkedAreas } from "./roleAccess";
import { workflowTransaction } from "./transaction";

const stale = "This record changed. Reload the page and try again.";
const label = z.string().trim().min(2).max(64).regex(/^[^\p{Cc}\p{Cf}]+$/u).transform(v => v.replace(/\s+/g, " "));
const profile = z.object({ name: label, email: z.email().max(150).toLowerCase(), role: z.string().min(1) });
type Profile = z.infer<typeof profile>;
type Target = { id: string; revision: number };
type Permission = { workflow: string; areas: string };

async function adminTransaction<T>(deps: Deps, actor: Actor, work: (tx: Deps) => Promise<T>) {
  requireThat(actor.role === "admin", "Only an IT administrator can manage users and roles.");
  return workflowTransaction(deps, async tx => {
    // Serialize directory edits, then recheck authority after waiting for other administrators.
    await tx.db.accessRole.updateMany({ where: { workflow: "admin" }, data: { workflow: "admin" } });
    if (deps.auth || deps.config.identity) {
      const current = actor.id && await tx.db.staffBinding.findUnique({ where: { staffId: actor.id }, include: { accessRole: true } });
      requireThat(current && current.active && current.issuer === deps.auth?.config.issuer &&
        current.accessRole.workflow === "admin" && current.role === (actor.roleId ?? actor.role),
      "Your administrator access has changed. Sign in again.");
    }
    return work(tx);
  });
}

function audit(tx: Deps, actor: Actor, id: string, summary: string, oldValue?: string, newValue?: string) {
  return recordAudit(tx, { actor, action: "application_settings_changed", entityType: "system",
    entityId: id, summary: actor.name + " " + summary, oldValue, newValue });
}

async function roleName(tx: Deps, input: string, id?: string) {
  const value = label.safeParse(input);
  requireThat(value.success, "Enter a role name between 2 and 64 characters.");
  const nameKey = value.data.normalize("NFKC").toLowerCase();
  const match = await tx.db.accessRole.findUnique({ where: { nameKey } });
  requireThat(!match || match.id === id, "That role name is already in use.");
  return { name: value.data, nameKey };
}

export function createRole(deps: Deps, actor: Actor, input: { name: string; workflow: string; areas?: unknown }) {
  return adminTransaction(deps, actor, async tx => {
    const role = z.enum(staffRoles).safeParse(input.workflow);
    requireThat(role.success, "Choose a workflow template.");
    const workflow = role.data;
    const names = await roleName(tx, input.name);
    const areas = checkedAreas(workflow, input.areas ?? defaultAccess[workflow]);
    const row = await tx.db.accessRole.create({ data: { id: "role_" + randomUUID(), ...names, workflow, areas: JSON.stringify(areas) } });
    await audit(tx, actor, row.id, "created the role " + row.name + " using " + workflow + ".", undefined, areas.join(", "));
    return row;
  });
}

export function changeRole(deps: Deps, actor: Actor, target: Target, change: { name: string } | "delete") {
  return adminTransaction(deps, actor, async tx => {
    const row = await tx.db.accessRole.findUnique({ where: { id: target.id }, include: { _count: { select: { members: true } } } });
    requireThat(row && row.id === target.id && row.revision === target.revision, stale);
    if (change === "delete") {
      requireThat(!row._count.members, "Reassign all users, including disabled users, before deleting this role.");
      requireThat(row.workflow !== "admin" || await tx.db.accessRole.count({ where: { workflow: "admin" } }) > 1,
        "Keep at least one administrator role.");
      await tx.db.accessRole.delete({ where: target });
      await audit(tx, actor, row.id, "deleted the unused role " + row.name + ".");
      return;
    }
    const names = await roleName(tx, change.name, row.id);
    await tx.db.accessRole.update({ where: target, data: { ...names, revision: { increment: 1 } } });
    await audit(tx, actor, row.id, "renamed " + row.name + " to " + names.name + ".", row.name, names.name);
  });
}

async function protectAssignments(tx: Deps, user: { staffId: string; name: string }, next: { workflow: string; areas: Area[] } | null) {
  const { staffId, name } = user;
  if (next?.workflow !== "approver" || !next.areas.includes("spr")) {
    const directory = await tx.navision.getStaffDirectory();
    requireThat(![directory.approverId, directory.standInId].includes(staffId),
      "Select a replacement for this person in SPR routing first.");
    requireThat(!await tx.db.spr.findFirst({ where: { assigneeId: staffId, status: "Submitted" } }),
      "This user has pending SPR decisions. Resolve those assignments first.");
  }
  if (next?.workflow !== "product_manager" || !next.areas.includes("spr")) {
    requireThat(!await tx.db.spr.findFirst({ where: { requesterId: staffId, status: { in: ["Draft", "Submitted"] } } }),
      "This user has open SPRs. Resolve them first.");
  }
  const shipments = await tx.db.shipment.findMany({ where: { assigneeName: name }, select: { direction: true, orderNo: true } });
  requireThat(shipments.every(s => next?.areas.includes("shipments") && canActOnShipment(next.workflow as StaffRole, s)),
    "Reassign this user's shipments before removing their access.");
}

export function savePermissions(deps: Deps, actor: Actor, input: unknown, revisions?: Record<string, number>) {
  return adminTransaction(deps, actor, async tx => {
    const roles = await tx.db.accessRole.findMany();
    const items = z.record(z.string(), z.unknown()).safeParse(input);
    requireThat(items.success && Object.keys(items.data).length === roles.length && roles.every(r => Object.hasOwn(items.data, r.id)),
      "Reload the roles and choose a starting page for each role.");
    for (const role of roles) {
      requireThat(!revisions || revisions[role.id] === role.revision, stale);
      const areas = checkedAreas(role.workflow, items.data[role.id]);
      const before: Area[] = JSON.parse(role.areas);
      if (before.length === areas.length && before.every(a => areas.includes(a))) continue;
      if (before.some(a => (a === "spr" || a === "shipments") && !areas.includes(a))) {
        const members = await tx.db.staffBinding.findMany({ where: { role: role.id, active: true } });
        for (const user of members) await protectAssignments(tx, user, { workflow: role.workflow, areas });
      }
      await tx.db.accessRole.update({ where: { id: role.id }, data: { areas: JSON.stringify(areas), revision: { increment: 1 } } });
      await audit(tx, actor, role.id, "changed permissions for " + role.name + ".", before.join(", "), areas.join(", "));
    }
  });
}

async function checkedProfile(tx: Deps, input: Profile, id?: string) {
  const parsed = profile.safeParse(input);
  requireThat(parsed.success, "Enter a name, valid contact email and role.");
  const data = parsed.data;
  const role = await tx.db.accessRole.findUnique({ where: { id: data.role } });
  requireThat(role && role.id === data.role, "Choose an existing role.");
  const directory = await tx.navision.getStaffDirectory();
  const bindings = await tx.db.staffBinding.findMany({ select: { staffId: true, name: true, email: true } });
  const same = (person: { name: string; email: string }) =>
    person.name.toLowerCase() === data.name.toLowerCase() || person.email.toLowerCase() === data.email;
  requireThat(!same(directory.warehouseContact) && !directory.staff.some(m => m.id !== id && same(m)) &&
    !bindings.some(m => m.staffId !== id && same(m)), "That staff name or email is already in use.");
  return { data, role };
}

// A token issued in the same second as an access change must not inherit new privileges.
const validFrom = () => new Date((Math.floor(Date.now() / 1000) + 1) * 1000);

export async function addStaff(deps: Deps, actor: Actor, input: Profile & {
  username: string; mode: string; temporaryPassword?: string;
}) {
  const username = input.username.trim();
  const { role } = await adminTransaction(deps, actor, async tx => {
    requireThat(/^[a-z\d][a-z\d._@+-]{1,127}$/i.test(username), "Enter a valid Cognito username.");
    requireThat(input.mode === "link" || input.mode === "create", "Choose a sign-in option.");
    if (input.mode === "create") {
      const pw = input.temporaryPassword ?? "";
      requireThat(pw.length >= 14 && pw.length <= 256 && /[A-Z]/.test(pw) && /[a-z]/.test(pw) &&
        /\d/.test(pw) && /[^a-z\d]/i.test(pw) && !/\s/.test(pw),
        "Use 14–256 characters with upper and lower case, a number, a symbol and no spaces.");
    }
    return checkedProfile(tx, input);
  });
  requireThat(deps.auth?.enroll, "Connect the staff Cognito pool before adding users.");
  const identity = await deps.auth.enroll(username, role.workflow, input.mode === "create" ? input.temporaryPassword : undefined)
    .catch(() => { throw new UserError(input.mode === "create"
      ? "Cognito could not complete enrollment. If the username exists, check its enrollment group and use Link existing."
      : "Check that the Cognito account is enabled and has one group matching the selected workflow."); });
  return adminTransaction(deps, actor, async tx => {
    const { data, role: current } = await checkedProfile(tx, input);
    requireThat(current.revision === role.revision, stale);
    requireThat(!await tx.db.staffBinding.findUnique({ where: { issuer_subject: { issuer: identity.issuer, subject: identity.subject } } }),
      "This Cognito account is already linked.");
    const staffId = "staff_" + randomUUID();
    await tx.db.staffBinding.create({ data: { ...identity, ...data, staffId, cognitoGroup: role.workflow, validFrom: validFrom() } });
    await audit(tx, actor, staffId, "added " + data.name + " as " + role.name + ".", undefined, role.id);
    return staffId;
  });
}

async function recoverStaff<T>(deps: Deps, actor: Actor, target: Target,
  recover: (auth: Cognito, identity: StaffIdentity) => Promise<{ result: T; summary: string }>) {
  return adminTransaction(deps, actor, async tx => {
    const staffId = target.id;
    const user = await tx.db.staffBinding.findUnique({ where: { staffId } });
    requireThat(user && user.staffId === staffId && user.revision === target.revision, stale);
    requireThat(actor.id !== staffId, "Ask another administrator to recover your account.");
    requireThat(user.active, "Enable this user before recovering their account.");
    requireThat(tx.auth && user.issuer === tx.auth.config.issuer, "Check the linked Cognito pool.");

    // Serialize password and MFA recovery with each other and with directory edits.
    await tx.db.staffSession.deleteMany({ where: { staffId } });
    const { result, summary } = await recover(tx.auth, {
      issuer: user.issuer, subject: user.subject, username: user.username, role: user.cognitoGroup ?? user.role,
    });
    await tx.db.staffBinding.update({ where: { staffId, revision: target.revision },
      data: { revision: { increment: 1 }, validFrom: validFrom() } });
    await audit(tx, actor, staffId, summary + user.name + ".");
    return result;
  });
}

const checkAccount = "Check that the linked Cognito account is enabled and still has its original sign-in group.";

export function resetStaffPassword(deps: Deps, actor: Actor, target: Target) {
  return recoverStaff(deps, actor, target, async (auth, identity) => {
    requireThat(auth.resetPassword, "Check the linked Cognito pool.");
    const password = randomBytes(24).toString("base64url") + "5@aZ";
    const outcome = await auth.resetPassword(identity, password).catch(() => {
      throw new UserError("Cognito could not confirm the change. Reload and issue a fresh password before sharing it.");
    });
    requireThat(outcome, checkAccount);
    const summary = outcome === "reissued" ? "reissued a temporary password for " : "reset the Cognito password for ";
    return { result: { outcome, password }, summary };
  });
}

export function resetStaffMfa(deps: Deps, actor: Actor, target: Target) {
  return recoverStaff(deps, actor, target, async (auth, identity) => {
    requireThat(auth.resetMfa, "Check the linked Cognito pool.");
    const outcome = await auth.resetMfa(identity).catch(() => {
      throw new UserError("Cognito could not verify the account or end its sessions. The authenticator was not removed.");
    });
    requireThat(outcome, checkAccount);
    const summaries = {
      removed: "reset authenticator MFA for ",
      absent: "requested an MFA reset but no authenticator was registered for ",
      unconfirmed: "ended OrderFlow sessions but could not confirm the MFA reset for ",
    };
    return { result: outcome, summary: summaries[outcome] };
  });
}

function grants(role: Permission) {
  return { workflow: role.workflow, areas: checkedAreas(role.workflow, JSON.parse(role.areas)) };
}

export function changeStaff(deps: Deps, actor: Actor, target: Target, change: Profile | "enable" | "disable" | "remove") {
  return adminTransaction(deps, actor, async tx => {
    const staffId = target.id;
    const user = await tx.db.staffBinding.findUnique({ where: { staffId }, include: { accessRole: true } });
    requireThat(user && user.staffId === staffId && user.revision === target.revision, stale);
    const editing = typeof change === "object";
    const { data, role } = editing ? await checkedProfile(tx, change, staffId) : {
      data: { role: user.role, name: user.name, email: user.email }, role: user.accessRole,
    };
    const active = editing ? user.active : change === "enable";
    requireThat(actor.id !== staffId || (active && role.workflow === "admin"), "You cannot remove your own administrator access.");
    requireThat(editing || (change === "disable" ? user.active : !user.active), "Disable the user before removing them.");
    const revoke = active !== user.active || data.role !== user.role;
    if (user.active && revoke) await protectAssignments(tx, user, active ? grants(role) : null);
    if (user.email !== data.email || change === "remove") {
      await tx.db.appSetting.deleteMany({ where: { key: emailRouteKey(user.email) } });
    }
    if (change === "remove") {
      if (tx.navision instanceof StoredGateway && (await tx.navision.roster()).staff.some(m => m.id === staffId)) {
        const key = "directory.removed." + staffId;
        await tx.db.appSetting.upsert({ where: { key }, create: { key, value: "true" }, update: { value: "true" } });
      }
      await tx.db.staffBinding.delete({ where: { staffId } });
      await audit(tx, actor, staffId, "removed " + user.name + " from OrderFlow.", user.role);
      return;
    }
    if (data.name !== user.name) {
      await tx.db.shipment.updateMany({ where: { assigneeName: user.name }, data: { assigneeName: data.name } });
      await tx.db.spr.updateMany({ where: { assigneeId: staffId, status: "Submitted" }, data: { assignedTo: data.name } });
      await tx.db.spr.updateMany({ where: { requesterId: staffId, status: { in: ["Draft", "Submitted"] } }, data: { requestedBy: data.name } });
    }
    await tx.db.staffBinding.update({ where: { staffId, revision: target.revision }, data: {
      ...data, active, cognitoGroup: user.cognitoGroup ?? user.role, revision: { increment: 1 }, ...(revoke ? { validFrom: validFrom() } : {}),
    } });
    if (revoke) await tx.db.staffSession.deleteMany({ where: { staffId } });
    else await tx.db.staffSession.updateMany({ where: { staffId, revision: user.revision }, data: { revision: { increment: 1 } } });
    const verb = editing ? "updated" : active ? "enabled" : "disabled";
    await audit(tx, actor, staffId, verb + " " + data.name + " (" + role.name + ").", user.role, role.id);
  });
}

export function setApprovers(deps: Deps, actor: Actor, approverId: string, standInId: string) {
  return adminTransaction(deps, actor, async tx => {
    const users = await tx.db.staffBinding.findMany({ where: { staffId: { in: [approverId, standInId] }, active: true }, include: { accessRole: true } });
    requireThat(users.length === 2 && [approverId, standInId].every(id => users.some(u => u.staffId === id)) && users.every(u => u.accessRole.workflow === "approver" && grants(u.accessRole).areas.includes("spr")),
      "Choose two different active approvers with SPR access.");
    const previous = await tx.navision.getStaffDirectory();
    if (approverId !== previous.approverId) {
      // Preserve each primary approver's own availability across handovers.
      for (const key of [APPROVER_AWAY_SETTING, APPROVER_LEAVE_SETTING]) {
        await tx.db.appSetting.updateMany({ where: { key }, data: { key: key + "." + previous.approverId } });
        await tx.db.appSetting.updateMany({ where: { key: key + "." + approverId }, data: { key } });
      }
    }
    for (const [field, value] of Object.entries({ approverId, standInId })) {
      const key = "directory." + field;
      await tx.db.appSetting.upsert({ where: { key }, create: { key, value }, update: { value } });
    }
    await audit(tx, actor, "directory.approvers", "updated SPR routing.", [previous.approverId, previous.standInId].join(", "), [approverId, standInId].join(", "));
  });
}
