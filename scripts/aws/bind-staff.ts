// Operator-only sync of an existing, explicitly assigned Cognito account to an approved roster entry.
import { AdminGetUserCommand, AdminListGroupsForUserCommand, CognitoIdentityProviderClient } from "@aws-sdk/client-cognito-identity-provider";
import { StoredGateway } from "../../src/adapters/navision/storedGateway";
import { getDeps } from "../../src/services/deps";

export async function bindStaff(staffId: string, username: string, disable = false) {
  const { auth, db, navision } = await getDeps();
  if (!auth) throw new Error("Cognito is required.");
  const { issuer, poolId, region } = auth.config;
  const existing = await db.staffBinding.findUnique({ where: { staffId } });
  if (disable) {
    if (existing?.active) await db.$transaction([
      db.staffBinding.update({ where: { staffId }, data: { active: false, revision: { increment: 1 } } }),
      db.staffSession.deleteMany({ where: { staffId } }),
    ]);
    return;
  }
  const roster = await (navision instanceof StoredGateway ? navision.roster() : navision.getStaffDirectory());
  const staff = roster.staff.find(row => row.id === staffId);
  if (!staff) throw new Error("Unknown staff ID.");
  const client = new CognitoIdentityProviderClient({ region });
  const input = { Username: username, UserPoolId: poolId };
  const user = await client.send(new AdminGetUserCommand(input));
  const subject = user.UserAttributes?.find((attr) => attr.Name === "sub")?.Value;
  if (!user.Enabled || !subject || !user.Username) throw new Error("Missing or disabled Cognito identity.");
  const groups = await client.send(new AdminListGroupsForUserCommand(input));
  if (groups.NextToken || groups.Groups?.length !== 1 || groups.Groups[0].GroupName !== (existing?.cognitoGroup ?? staff.role)) throw new Error("The single assigned group must match the approved role.");
  if (existing && (existing.issuer !== issuer || existing.subject !== subject)) throw new Error("Refusing to replace a staff identity.");
  const data = { issuer, subject, username: user.Username, active: true, role: staff.role, email: staff.email, name: staff.name };
  if (existing?.active) return;
  await db.$transaction([
    db.staffBinding.upsert({ where: { staffId }, create: { staffId, ...data, validFrom: new Date() },
      update: { active: true, validFrom: new Date(), revision: { increment: 1 } } }),
    db.staffSession.deleteMany({ where: { staffId } }),
    db.appSetting.deleteMany({ where: { key: "directory.removed." + staffId } }),
  ]);
}

if (process.argv[1]?.endsWith("bind-staff.ts")) {
  const [, , staffId, username] = process.argv;
  if (!staffId || !username) throw new Error("Usage: bind-staff.ts STAFF_ID COGNITO_USERNAME|--disable");
  bindStaff(staffId, username, username === "--disable").then(() => console.log("Staff access synchronized."))
    .catch(() => { console.error("Staff sync refused. Check the pool, group, roster and existing binding."); process.exitCode = 1; })
    .finally(async () => (await getDeps()).db.$disconnect());
}
