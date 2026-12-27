import { AdminAddUserToGroupCommand, AdminCreateUserCommand, AdminGetUserCommand, AdminListGroupsForUserCommand, CognitoIdentityProviderClient } from "@aws-sdk/client-cognito-identity-provider";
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
    return { issuer: claims.iss, subject: claims.sub, groups: claims["cognito:groups"] ?? [], issued: claims.iat, expires: claims.exp };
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

  async function lookup(username: string) {
    const input = { UserPoolId: userPoolId, Username: username };
    const [user, groups] = await Promise.all([
      client.send(new AdminGetUserCommand(input)),
      client.send(new AdminListGroupsForUserCommand(input)),
    ]);
    return { user, groups, subject: user.UserAttributes?.find(a => a.Name === "sub")?.Value };
  }

  // Cognito tokens alone can be valid for a while after revocation or a group change.
  async function stillAssigned(staff: { issuer: string; username: string; subject: string; role: string }): Promise<boolean> {
    if (staff.issuer !== config.issuer) return false;
    const { user, groups, subject } = await lookup(staff.username);
    return user.Enabled === true && user.UserStatus === "CONFIRMED" && subject === staff.subject &&
      !groups.NextToken && groups.Groups?.length === 1 && groups.Groups[0].GroupName === staff.role;
  }
  return { config, verifyAccess, exchange, stillAssigned, enroll };
}

type Provider = ReturnType<typeof createCognito>;
export type Cognito = Omit<Provider, "enroll"> & Partial<Pick<Provider, "enroll">>;
