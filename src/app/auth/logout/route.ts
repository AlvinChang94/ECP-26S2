import { type NextRequest, NextResponse } from "next/server";
import { getDeps } from "@/services/deps";
import { SESSION_COOKIE, signOut } from "@/services/identity";

export async function POST(request: NextRequest) {
  const { db, auth } = await getDeps();
  if (!auth || request.headers.get("origin") !== auth.config.origin) return new Response(null, { status: 403 });
  const cookie = request.cookies.get(SESSION_COOKIE);
  if (cookie) await signOut(db, cookie.value);
  const query = new URLSearchParams({ client_id: auth.config.clientId, logout_uri: auth.config.origin + "/sign-in" });
  const response = NextResponse.redirect(auth.config.domain + "/logout?" + query, 303);
  response.headers.set("Cache-Control", "no-store");
  response.cookies.delete(SESSION_COOKIE);
  return response;
}
