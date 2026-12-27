import { createHash, randomBytes } from "node:crypto";
import type { Cognito, VerifiedIdentity } from "@/adapters/cognito";
import type { Db } from "@/adapters/db";
import { operationDefaults } from "@/domain/operations";
import { HOME_PATHS, defaultAccess, landingPath } from "@/domain/access";
import { staffMember, type StaffMember } from "@/domain/navision";

export const SESSION_COOKIE = "orderflow_session";
export const LOGIN_COOKIE = "orderflow_login";
const random = () => randomBytes(32).toString("base64url");
const sha = (value: string) => createHash("sha256").update(value).digest("base64url");

export async function startLogin(db: Db, auth: Cognito, next: string | null) {
  const { clientId, domain, origin } = auth.config;
  const state = random(), cookie = random(), nonce = random(), verifier = random();
  const expiresAt = new Date(Date.now() + 10 * 60_000);
  // Never forward a signed approval URL to the IdP or accept an arbitrary redirect.
  const returnPath = next && /^\/approve\/[a-zA-Z0-9_.-]{1,1024}$/.test(next) ? next : null;
  await db.$transaction([
    db.signInAttempt.deleteMany({ where: { expiresAt: { lte: new Date() } } }),
    db.staffSession.deleteMany({ where: { expiresAt: { lte: new Date() } } }),
    db.signInAttempt.create({ data: { digest: sha(cookie + "." + state), expiresAt, nonce, verifier, returnPath } }),
  ]);
  const params = new URLSearchParams({ client_id: clientId, response_type: "code", scope: "openid",
    redirect_uri: origin + "/auth/callback", state, nonce, code_challenge: sha(verifier), code_challenge_method: "S256" });
  return { location: domain + "/oauth2/authorize?" + params, cookie, expiresAt };
}

async function boundStaff(db: Db, auth: Cognito, identity: VerifiedIdentity) {
  const { issuer, subject, groups, issued, expires } = identity;
  if (issuer !== auth.config.issuer || groups.length !== 1 || !Object.hasOwn(HOME_PATHS, groups[0]) ||
      !Number.isFinite(issued) || !Number.isFinite(expires) || expires * 1000 <= Date.now()) return null;
  const staff = await db.staffBinding.findUnique({ where: { issuer_subject: { issuer, subject } }, include: { accessRole: true } });
  if (!staff?.active || staff.subject !== subject || (staff.cognitoGroup ?? staff.role) !== groups[0] ||
      !Object.hasOwn(HOME_PATHS, staff.accessRole.workflow) ||
      issued < Math.floor(staff.validFrom.getTime() / 1000) || !await auth.stillAssigned({ ...staff, role: staff.cognitoGroup ?? staff.role })) return null;
  return staff;
}

export async function finishLogin(db: Db, auth: Cognito, cookie: string, state: string, code: string, access = defaultAccess) {
  if (!cookie || !state || !code) return null;
  const digest = sha(cookie + "." + state);
  const attempt = await db.signInAttempt.findUnique({ where: { digest } });
  if (!attempt || !(await db.signInAttempt.deleteMany({ where: { digest, expiresAt: { gt: new Date() } } })).count) return null;
  const identity = await auth.exchange(code, attempt.nonce, attempt.verifier);
  const staff = await boundStaff(db, auth, identity);
  if (!staff) return null;
  const session = random(), expiresAt = new Date(identity.expires * 1000);
  await db.staffSession.create({ data: { digest: sha(session), staffId: staff.staffId, revision: staff.revision, expiresAt, lastSeen: new Date() } });
  return { session, expiresAt, path: attempt.returnPath ?? landingPath(staffMember(staff), access) };
}

export async function signOut(db: Db, session: string) {
  await db.staffSession.deleteMany({ where: { digest: sha(session) } });
}

export async function webStaff(db: Db, auth: Pick<Cognito, "stillAssigned">, session: string, idleMinutes = operationDefaults.idleTimeoutMinutes): Promise<StaffMember | null> {
  const idleMs = idleMinutes * 60_000;
  const digest = sha(session);
  const row = await db.staffSession.findUnique({ where: { digest }, include: { staff: { include: { accessRole: true } } } });
  if (!row) return null;
  const { staff } = row;
  const now = Date.now();
  if (!staff.active || staff.revision !== row.revision || row.expiresAt.getTime() <= now || row.lastSeen.getTime() <= now - idleMs ||
      !Object.hasOwn(HOME_PATHS, staff.accessRole.workflow) || !Object.hasOwn(HOME_PATHS, staff.cognitoGroup ?? staff.role) || !await auth.stillAssigned({ ...staff, role: staff.cognitoGroup ?? staff.role })) {
    await signOut(db, session);
    return null;
  }
  if (row.lastSeen.getTime() < now - Math.min(30_000, idleMs / 10)) {
    const updated = await db.staffSession.updateMany({ where: { digest, lastSeen: { gt: new Date(now - idleMs) } }, data: { lastSeen: new Date(now) } });
    if (!updated.count) return null;
  }
  return staffMember(staff);
}

export async function bearerStaff(db: Db, auth: Cognito, authorization: string | null): Promise<StaffMember | null> {
  const match = /^Bearer ([\w.-]{1,8192})$/i.exec(authorization ?? "");
  if (!match) return null;
  const identity = await auth.verifyAccess(match[1]).catch(() => null);
  if (!identity) return null;
  const staff = await boundStaff(db, auth, identity);
  return staff && staffMember(staff);
}
