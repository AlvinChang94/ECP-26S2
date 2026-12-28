import { resolveAi } from "@/adapters/aiConfig";
import { canReadWholePdf } from "@/adapters/extractor/llm/wholePdf";
import { MAX_DRAFT_LINES } from "@/domain/pdfReview";
import { areasFor, mayUpload } from "@/domain/access";
import { DOCUMENT_TYPES } from "@/domain/documents";
import { navisionReference } from "@/services/navisionReference";
import { maxPdfBytes } from "@/services/intake";
import { json, withStaff } from "../access";

export async function GET(request: Request) {
  return withStaff(request, null, async (deps, staff) => {
    const { id, name, role, roleId, roleName } = staff;
    const { config } = deps;
    const areas = areasFor(staff, config.roleAccess);
    const uploads = areas.includes("inbox") && mayUpload(role, null) ? {
      types: DOCUMENT_TYPES.filter(type => mayUpload(role, type)),
      maxBytes: maxPdfBytes(config),
      pdfProvider: canReadWholePdf(config, role, "upload") ? resolveAi(config.ai).provider : null,
      maxDraftLines: MAX_DRAFT_LINES,
      maxPages: config.maxPdfPages,
      confidenceThreshold: config.confidenceThreshold,
    } : null;
    return json({ id, name, role, roleId, roleName, areas, timeZone: config.timeZone, fallbackCurrency: config.fallbackCurrency, navision: await navisionReference(deps), uploads });
  });
}
