// What: shows a document's type: what was detected (with confidence) or what a person confirmed.
// Who calls it: the Inbox list and the document page.
// To extend: the wording of each state lives here so every page says it the same way.
import type { DocumentRow } from "@/adapters/db";
import { documentTypeLabel } from "@/domain/documents";

export function TypeBadge({ document, threshold }: { threshold: number; document: Pick<DocumentRow, "typeStatus" | "confirmedType" | "detectedType" | "detectedConfidence"> & { wholePdf?: boolean } }) {
  if (document.typeStatus === "confirmed" && document.confirmedType) {
    return <span className="badge badge-ok">{documentTypeLabel(document.confirmedType)} · confirmed</span>;
  }
  if (document.wholePdf) {
    return <span className="badge badge-warning">
      {document.detectedType === "unknown" ? "Review original" : documentTypeLabel(document.detectedType) + " · verify draft"}
    </span>;
  }
  if (document.detectedType === "unknown") {
    return <span className="badge badge-blocking">Type not recognised · choose it</span>;
  }
  const unsure = document.detectedConfidence < threshold;
  return (
    <span className={unsure ? "badge badge-warning" : "badge badge-info"}>
      {documentTypeLabel(document.detectedType)} · detected, {document.detectedConfidence}% sure{unsure ? " · please check" : ""}
    </span>
  );
}
