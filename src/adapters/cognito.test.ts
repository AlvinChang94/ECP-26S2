import { CognitoIdentityProviderClient } from "@aws-sdk/client-cognito-identity-provider";
import { CognitoJwtVerifier } from "aws-jwt-verify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCognito, identityConfig } from "./cognito";

const config = identityConfig({ AUTH_MODE: "cognito", COGNITO_CLIENT_ID: "web", COGNITO_POOL_ID: "ap-southeast-1_abc",
  COGNITO_DOMAIN: "https://test.auth.ap-southeast-1.amazoncognito.com" }, "http://localhost:3230")!;
const staff = { issuer: config.issuer, username: "buyer", subject: "original", role: "purchase" };

function provider(status: string) {
  const user = { Enabled: true, Username: "buyer", UserStatus: status, UserAttributes: [{ Name: "sub", Value: "original" }] };
  const groups = { Groups: [{ GroupName: "purchase" }] };
  const send = vi.fn().mockResolvedValueOnce(user).mockResolvedValueOnce(groups).mockResolvedValue({});
  vi.spyOn(CognitoIdentityProviderClient.prototype, "send").mockImplementation(send);
  return { auth: createCognito(config), user, groups, send };
}

afterEach(() => { vi.restoreAllMocks(); });

describe("Cognito password recovery", () => {
  it("retains the original authentication time as the cutoff for refreshed access tokens", async () => {
    const verify = vi.fn().mockResolvedValue({ iss: config.issuer, sub: staff.subject, auth_time: 100, iat: 200, exp: 300 });
    vi.spyOn(CognitoJwtVerifier.prototype, "verify").mockImplementation(verify);
    expect(await createCognito(config).verifyAccess("refreshed")).toMatchObject({ issued: 100, expires: 300 });
  });

  it.each(["CONFIRMED", "RESET_REQUIRED", "FORCE_CHANGE_PASSWORD"])("only sets a temporary password for %s", async status => {
    const { auth, send } = provider(status);
    const reissue = status === "FORCE_CHANGE_PASSWORD";
    expect(await auth.resetPassword(staff, "private")).toBe(reissue ? "reissued" : "reset");
    const commands = send.mock.calls.map(([cmd]) => cmd);
    expect(commands.map(c => c.constructor.name)).toEqual(["AdminGetUserCommand", "AdminListGroupsForUserCommand",
      ...(reissue ? [] : ["AdminUserGlobalSignOutCommand"]), "AdminSetUserPasswordCommand"]);
    expect(commands.at(-1).input).toEqual({ UserPoolId: config.poolId, Username: staff.username, Password: "private", Permanent: false });
  });

  it("stops before changing a confirmed password if global sign-out fails", async () => {
    const { auth, send } = provider("CONFIRMED");
    send.mockRejectedValueOnce(new Error("Sign-out failed"));
    await expect(auth.resetPassword(staff, "private")).rejects.toThrow(/Sign-out/);
    expect(send).toHaveBeenCalledTimes(3);
  });

  it.each(["issuer", "username", "subject", "disabled", "federated", "group", "extra group", "pagination"])("rejects %s drift before a write", async drift => {
    const { user, groups, auth, send } = provider("CONFIRMED");
    if (drift === "username") user.Username = "other";
    if (drift === "subject") user.UserAttributes[0].Value = "replacement";
    if (drift === "disabled") user.Enabled = false;
    if (drift === "federated") user.UserStatus = "EXTERNAL_PROVIDER";
    if (drift === "group") groups.Groups[0].GroupName = "sales";
    if (drift === "extra group") groups.Groups.push({ GroupName: "admin" });
    if (drift === "pagination") Object.assign(groups, { NextToken: "more" });
    expect(await auth.resetPassword(drift === "issuer" ? { ...staff, issuer: "other" } : staff, "private")).toBeNull();
    expect(send).toHaveBeenCalledTimes(drift === "issuer" ? 0 : 2);
  });
});
