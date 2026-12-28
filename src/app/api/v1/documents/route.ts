import { mayUpload, documentScope } from "@/domain/access";
import { isDocumentType } from "@/domain/documents";
import { maxPdfBytes, ingestDocument } from "@/services/intake";
import { json, withStaff } from "../access";

export async function GET(request: Request) {
  return withStaff(request, "inbox", async (deps, staff) => {
    const cursor = new URL(request.url).searchParams.get("before");
    if (cursor && !/^[a-z0-9]{1,40}$/.test(cursor)) return json({ error: "invalid_cursor" }, 400);
    const rows = await deps.db.document.findMany({
      where: { ...documentScope(staff.role), ...(cursor ? { id: { lt: cursor } } : {}) },
      orderBy: { id: "desc" }, take: 51,
      select: { id: true, fileName: true, receivedAt: true, processing: true, detectedType: true, confirmedType: true },
    });
    return json({ items: rows.slice(0, 50), nextCursor: rows.length > 50 ? rows[49].id : null });
  });
}

export async function POST(request: Request) {
  return withStaff(request, "inbox", async (deps, staff) => {
    const requestId = request.headers.get("idempotency-key");
    if (!requestId) return json({ error: "missing_idempotency_key" }, 400);
    const length = Number(request.headers.get("content-length"));
    if (!Number.isSafeInteger(length) || length < 1) return json({ error: "length_required" }, 411);
    if (length > maxPdfBytes(deps.config) + 1024 * 1024) return json({ error: "upload_too_large" }, 413);
    const form = await request.formData().catch(() => null);
    const file = form?.get("file");
    const type = form?.get("type") ?? null;
    const localOnly = form?.get("localOnly");
    if (localOnly != null && localOnly !== "true" && localOnly !== "false") return json({ error: "invalid_upload" }, 400);
    if (!(file instanceof File) || (type !== null && (typeof type !== "string" || !isDocumentType(type)))) {
      return json({ error: "invalid_upload" }, 400);
    }
    if (file.size > maxPdfBytes(deps.config)) return json({ error: "upload_too_large" }, 413);
    if (!mayUpload(staff.role, type)) return json({ error: "forbidden" }, 403);
    const receipt = await ingestDocument(deps, staff, { bytes: new Uint8Array(await file.arrayBuffer()), requestId,
      channel: "upload", sender: staff.name, fileName: file.name, chosenType: type, wholePdf: localOnly === "true" ? false : undefined });
    const response = json({ id: receipt.documentId }, 202);
    response.headers.set("Location", "/api/v1/documents/" + receipt.documentId);
    return response;
  });
}
