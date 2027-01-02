import { AdminAddUserToGroupCommand, AdminCreateUserCommand, AdminDeleteSoftwareTokenCommand, AdminGetUserCommand, AdminListGroupsForUserCommand,
  AdminSetUserPasswordCommand, AdminUserGlobalSignOutCommand, CognitoIdentityProviderClient, ResourceNotFoundException } from "@aws-sdk/client-cognito-identity-provider";
import { CognitoJwtVerifier } from "aws-jwt-verify";

export type IdentityConfig = {
  poolId: string;
  issuer: string;
  domain: string;
  clientId: string;
  mobileClientId?: string;
  origin: string;
  region: string;
};

export function identityConfig(env: Record<string, string | undefined>, origin: string): IdentityConfig | null {
  const { COGNITO_POOL_ID: poolId, COGNITO_CLIENT_ID: clientId, COGNITO_DOMAIN: domain, COGNITO_MOBILE_CLIENT_ID: mobileClientId } = env;
  if (!poolId && !clientId && !domain && !mobileClientId && !env.AUTH_MODE) return null;
  const region = env.AWS_REGION || "ap-southeast-1";
  if (env.AUTH_MODE !== "cognito" || !poolId?.startsWith(region + "_") || !clientId || !domain ||
      !/^https:\/\/[a-z0-9-]+\.auth\.[a-z0-9-]+\.amazoncognito\.com$/.test(domain) ||
      !domain.endsWith(".auth." + region + ".amazoncognito.com") ||
      !/^(https:\/\/[a-z0-9.-]+|http:\/\/localhost:\d{4,5})$/.test(origin)) {
    throw new Error("Cognito needs AUTH_MODE=cognito, a regional pool, client, managed login domain and trusted APP_BASE_URL.");
  }
  return { poolId, region, issuer: "https://cognito-idp." + region + ".amazonaws.com/" + poolId, clientId, mobileClientId, domain, origin };
}

export type VerifiedIdentity = {
  issuer: string;
  subject: string;
  groups: string[];
  issued: number;
  expires: number;
};

export type StaffIdentity = { issuer: string; username: string; subject: string; role: string };

export function createCognito(config: IdentityConfig) {
  const { poolId: userPoolId, clientId, mobileClientId, region } = config;
  const idVerifier = CognitoJwtVerifier.create({ userPoolId, clientId, tokenUse: "id" });
  const accessVerifier = CognitoJwtVerifier.create({
    userPoolId, clientId: mobileClientId ? [clientId, mobileClientId] : clientId, tokenUse: "access", scope: "openid",
  });
  const client = new CognitoIdentityProviderClient({ region, maxAttempts: 2 });

  async function verifyAccess(token: string, webOnly = false): Promise<VerifiedIdentity> {
    const claims = await accessVerifier.verify(token);
    if (webOnly && claims.client_id !== clientId) throw new Error("Unexpected app client");
    // A refreshed token can have a new iat but still belong to a pre-reset login.
    return { issuer: claims.iss, subject: claims.sub, groups: claims["cognito:groups"] ?? [], issued: claims.auth_time, expires: claims.exp };
  }

  async function exchange(code: string, nonce: string, verifier: string): Promise<VerifiedIdentity> {
    const response = await fetch(config.domain + "/oauth2/token", {
      method: "POST", cache: "no-store", redirect: "error", signal: AbortSignal.timeout(10000),
      body: new URLSearchParams({ grant_type: "authorization_code", client_id: clientId,
        redirect_uri: config.origin + "/auth/callback", code, code_verifier: verifier }),
    });
    if (!response.ok) throw new Error("Code exchange failed");
    const tokens = await response.json();
    const [id, access] = await Promise.all([idVerifier.verify(tokens.id_token), verifyAccess(tokens.access_token, true)]);
    if (id.nonce !== nonce || id.sub !== access.subject || id.iss !== access.issuer) throw new Error("Identity mismatch");
    return access;
  }

  // New identities still have exactly one pool group. A change of OrderFlow role
  // never rewrites that enrollment or grants a Cognito administrative privilege.
  async function enroll(username: string, group: string, temporaryPassword?: string) {
    const input = { UserPoolId: userPoolId, Username: username };
    let createdSubject: string | undefined;
    if (temporaryPassword !== undefined) {
      const result = await client.send(new AdminCreateUserCommand({
        ...input, TemporaryPassword: temporaryPassword, MessageAction: "SUPPRESS",
      }));
      createdSubject = result.User?.Attributes?.find(a => a.Name === "sub")?.Value;
      if (!createdSubject) throw new Error("Missing identity");
      await client.send(new AdminAddUserToGroupCommand({ ...input, GroupName: group }));
    }
    const { user, groups, subject } = await lookup(username);
    if (!user.Enabled || !subject || !user.Username || (createdSubject && subject !== createdSubject) ||
        !["CONFIRMED", "FORCE_CHANGE_PASSWORD"].includes(user.UserStatus ?? "") ||
        groups.NextToken || groups.Groups?.length !== 1 || groups.Groups[0].GroupName !== group) {
      throw new Error("Check the identity and group");
    }
    return { issuer: config.issuer, subject, username: user.Username };
  }

  async function lookup(username: string, abortSignal?: AbortSignal) {
    const input = { UserPoolId: userPoolId, Username: username };
    const [user, groups] = await Promise.all([
      client.send(new AdminGetUserCommand(input), { abortSignal }),
      client.send(new AdminListGroupsForUserCommand(input), { abortSignal }),
    ]);
    return { user, groups, subject: user.UserAttributes?.find(a => a.Name === "sub")?.Value };
  }

  async function assignedStatus(staff: StaffIdentity, signal?: AbortSignal) {
    if (staff.issuer !== config.issuer) return;
    const { user, groups, subject } = await lookup(staff.username, signal);
    if (user.Enabled && user.Username === staff.username && subject === staff.subject &&
        !groups.NextToken && groups.Groups?.length === 1 && groups.Groups[0].GroupName === staff.role) {
      return user.UserStatus;
    }
  }

  // Cognito tokens alone can be valid for a while after revocation or a group change.
  async function stillAssigned(staff: StaffIdentity): Promise<boolean> {
    return await assignedStatus(staff) === "CONFIRMED";
  }

  async function beginRecovery(staff: StaffIdentity) {
    // Bound the calls made while the directory is locked. Only use the linked username.
    const abortSignal = AbortSignal.timeout(3500);
    const status = await assignedStatus(staff, abortSignal);
    if (status !== "CONFIRMED" && status !== "FORCE_CHANGE_PASSWORD" && status !== "RESET_REQUIRED") return null;
    const input = { UserPoolId: userPoolId, Username: staff.username };
    if (status !== "FORCE_CHANGE_PASSWORD") {
      await client.send(new AdminUserGlobalSignOutCommand(input), { abortSignal });
    }
    return { input, status, abortSignal };
  }

  async function resetPassword(staff: StaffIdentity, password: string): Promise<"reissued" | "reset" | null> {
    const recovery = await beginRecovery(staff);
    if (!recovery) return null;
    const { input, status, abortSignal } = recovery;
    await client.send(new AdminSetUserPasswordCommand({ ...input, Password: password, Permanent: false }), { abortSignal });
    return status === "FORCE_CHANGE_PASSWORD" ? "reissued" : "reset";
  }

  async function resetMfa(staff: StaffIdentity): Promise<"removed" | "absent" | "unconfirmed" | null> {
    const recovery = await beginRecovery(staff);
    if (!recovery) return null;
    // A required TOTP can be registered without a UserMFASettingList preference.
    // Let Cognito report whether a token exists. Keep the pool policy untouched.
    try {
      await client.send(new AdminDeleteSoftwareTokenCommand(recovery.input), { abortSignal: recovery.abortSignal });
      return "removed";
    } catch (error) {
      if (error instanceof ResourceNotFoundException) return "absent";
      // Sign-out has already succeeded. Commit local revocation even if the deletion timed out.
      return "unconfirmed";
    }
  }

  return { config, verifyAccess, exchange, stillAssigned, enroll, resetPassword, resetMfa };
}

type Provider = ReturnType<typeof createCognito>;
type Administration = "enroll" | "resetPassword" | "resetMfa";
export type Cognito = Omit<Provider, Administration> & Partial<Pick<Provider, Administration>>;
