import { NextResponse } from "next/server";
import { getDeps } from "@/services/deps";
import { LOGIN_COOKIE, startLogin } from "@/services/identity";

export async function GET(request: Request) {
  const { db, auth } = await getDeps();
  if (!auth) return new Response(null, { status: 404 });
  const login = await startLogin(db, auth, new URL(request.url).searchParams.get("next"));
  const response = NextResponse.redirect(login.location, 303);
  response.headers.set("Cache-Control", "no-store");
  response.headers.set("Referrer-Policy", "no-referrer");
  response.cookies.set(LOGIN_COOKIE, login.cookie, { httpOnly: true, secure: true, sameSite: "lax", path: "/auth", expires: login.expiresAt });
  return response;
}
