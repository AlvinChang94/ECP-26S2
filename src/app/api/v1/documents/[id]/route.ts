import { documentScope, suggestedDocumentType } from "@/domain/access";
import { toHighlights } from "@/app/_lib/highlights";
import { needsTyping } from "@/services/intake";
import { loadDocumentRow } from "@/services/documents";
import { json, withStaff } from "../../access";

export async function GET(request: Request, context: RouteContext<"/api/v1/documents/[id]">) {
  return withStaff(request, "inbox", async (deps, staff) => {
    const { id } = await context.params;
    const row = await deps.db.document.findFirst({ where: { id, ...documentScope(staff.role) } });
    if (!row) return json({ error: "not_found" }, 404);
    const { fileName, receivedAt, processing, detectedType, confirmedType, readerNote } = row;
    const reading = processing === "ready" ? await loadDocumentRow(deps, row) : null;
    const edited = new Set(reading?.edits.map(edit => edit.field));
    const highlights = reading
      ? toHighlights(reading.fields.filter(field => field.value && !edited.has(field.key))) : [];
    const manualEntryRequired = await needsTyping(deps, row);
    const suggestedType = processing === "ready" && !confirmedType
      ? suggestedDocumentType(staff.role, row, deps.config.confidenceThreshold) : null;
    const draft = manualEntryRequired && row.wholePdf && row.pdfDraftJson ? JSON.parse(row.pdfDraftJson) : null;
    return json({ id, fileName, receivedAt, processing, detectedType, detectedConfidence: row.detectedConfidence,
      suggestedType, confirmedType, readerNote, draft, reader: row.extractorName, values: reading?.values ?? null, highlights, manualEntryRequired });
  });
}
