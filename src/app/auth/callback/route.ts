import { type NextRequest, NextResponse } from "next/server";
import { getDeps } from "@/services/deps";
import { finishLogin, LOGIN_COOKIE, SESSION_COOKIE } from "@/services/identity";

export async function GET(request: NextRequest) {
  const { db, auth, config } = await getDeps();
  if (!auth) return new Response(null, { status: 404 });
  const query = request.nextUrl.searchParams;
  const result = await finishLogin(db, auth, request.cookies.get(LOGIN_COOKIE)?.value ?? "", query.get("state") ?? "", query.get("code") ?? "", config.roleAccess)
    .catch(() => null);
  const response = NextResponse.redirect(auth.config.origin + (result?.path ?? "/sign-in?denied=1"), 303);
  response.headers.set("Cache-Control", "no-store");
  response.headers.set("Referrer-Policy", "no-referrer");
  const flags = { httpOnly: true, secure: true, sameSite: "lax" } as const;
  response.cookies.set(LOGIN_COOKIE, "", { ...flags, path: "/auth", maxAge: 0 });
  if (result) response.cookies.set(SESSION_COOKIE, result.session, { ...flags, path: "/", expires: result.expiresAt });
  return response;
}
