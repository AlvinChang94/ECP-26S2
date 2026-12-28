import { sha256OfBytes } from "@/domain/hash";
import { mayReadDocument } from "@/domain/access";
import type { StaffRole } from "@/domain/navision";
import type { Deps } from "@/services/deps";

export async function pdfResponse(deps: Deps, role: StaffRole, id: string) {
  const document = await deps.db.document.findUnique({ where: { id } });
  if (!document || !mayReadDocument(role, document)) return new Response("No such document.", { status: 404 });
  const bytes = await deps.files.get(document.fileKey, document.sourceVersion);
  if (sha256OfBytes(bytes) !== document.sha256) {
    return new Response("This file differs from the received PDF. Request the original.", {
      status: 409, headers: { "Cache-Control": "private, no-store" },
    });
  }
  return new Response(Buffer.from(bytes), {
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": `inline; filename="${document.fileName.replace(/[^\w.\-]+/g, "_")}"`,
      "Cache-Control": "private, no-store",
    },
  });
}
