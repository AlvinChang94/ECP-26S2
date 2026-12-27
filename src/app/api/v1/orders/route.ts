import { orderSummary } from "./summary";
import { listOrderOverviews } from "@/services/orderDashboard";
import { json, withStaff } from "../access";

export async function GET(request: Request) {
  return withStaff(request, "orders", async (deps) => {
    const query = new URL(request.url).searchParams;
    const search = query.get("search")?.trim() ?? "";
    const limit = Number(query.get("limit") ?? 25);
    const offset = Number(query.get("offset") ?? 0);
    if (search.length > 100 || !Number.isSafeInteger(limit) || limit <= 0 || limit > 100 ||
        !Number.isSafeInteger(offset) || offset < 0) return json({ error: "invalid_filter" }, 400);
    const rows = await listOrderOverviews(deps, search);
    const items = rows.slice(offset, offset + limit).map(orderSummary);
    return json({ items, total: rows.length, nextOffset: offset + limit < rows.length ? offset + limit : null });
  });
}
