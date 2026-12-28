import { z } from "zod";
import { canOpen, documentScope, mayUpload } from "@/domain/access";
import { DOCUMENT_TYPES } from "@/domain/documents";
import { validReviewEntry } from "@/domain/pdfReview";
import { confirmDocumentType, needsTyping } from "@/services/intake";
import { json, withStaff } from "../../../access";

// Malformed entries are a bad request. The service also checks the selected type.
const entryKey = z.string().max(64).regex(/^(?:lines\[\d{1,2}\]\.)?[a-zA-Z][a-zA-Z0-9]*$/);
const confirmation = z.strictObject({
  type: z.enum(DOCUMENT_TYPES),
  typedValues: z.record(entryKey, z.string().trim().min(1).max(500)).refine(values => {
    const count = Object.keys(values).length;
    return count > 0 && count <= 128 && Object.entries(values).every(([key, value]) => validReviewEntry(key, value));
  }).optional(),
});

/** Each document has one initial confirmation. Correct an existing type on the web. */
export async function PUT(request: Request, context: RouteContext<"/api/v1/documents/[id]/confirmation">) {
  return withStaff(request, "inbox", async (deps, staff) => {
    const input = confirmation.safeParse(await request.json().catch(() => null));
    if (!input.success) return json({ error: "invalid_request" }, 400);
    const { type, typedValues } = input.data;
    if (!mayUpload(staff.role, type)) return json({ error: "forbidden" }, 403);
    const { id } = await context.params;
    const row = await deps.db.document.findFirst({ where: { id, ...documentScope(staff.role) } });
    if (!row) return json({ error: "not_found" }, 404);
    if (row.processing !== "ready") return json({ error: "not_ready" }, 409);
    if (row.confirmedType && row.confirmedType !== type) return json({ error: "already_confirmed" }, 409);
    if (!typedValues && await needsTyping(deps, row)) return json({ error: "manual_entry_required" }, 422);
    const route = await confirmDocumentType(deps, staff, id, type, { firstConfirmationOnly: true, typedValues });
    const orders = route.kind === "order" || route.kind === "proforma";
    return json({ id, confirmedType: type, kind: route.kind,
      orderNo: orders && canOpen(staff, "orders", deps.config.roleAccess) ? route.routedId : null,
      shipmentNo: route.kind === "shipment" && canOpen(staff, "shipments", deps.config.roleAccess) ? route.routedId : null });
  });
}
