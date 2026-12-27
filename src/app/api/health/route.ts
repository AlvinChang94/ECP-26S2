import { getDeps } from "@/services/deps";

export async function GET() {
  try {
    const { db, auth, navision } = await getDeps();
    if (auth) await navision.getStaffDirectory();
    await db.staffBinding.findFirst({ select: { staffId: true } });
    return Response.json({ ready: true, activation: process.env.ORDERFLOW_ACTIVATION_ID }, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return Response.json({ ready: false }, { status: 503, headers: { "Cache-Control": "no-store" } });
  }
}
