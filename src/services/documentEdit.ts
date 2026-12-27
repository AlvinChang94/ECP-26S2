// What: edit for the fields of any confirmed document that is not a customer PO (proofs of payment, shipping documents).
// Who calls it: the payments and shipments services, when a person corrects a value the reader got wrong.
// To extend: customer POs have their own, richer version in poEdit.ts.
import type { Actor } from "@/domain/audit";
import { fieldLabel, findFieldSpec, normalizeInput } from "@/domain/fields";
import { recordAudit } from "./audit";
import type { Deps } from "./deps";
import { loadDocument } from "./documents";
import { requireThat } from "./errors";

type EditDeps = Pick<Deps, "db" | "clock">;

type Change = { field: string; value: string | null };

/** Load one snapshot for the whole corrections form. Keep one audit event per change.
 * The caller owns the transaction, including the subsequent reconciliation. */
export async function editDocumentFields(deps: EditDeps, actor: Actor, input: {
  documentId: string; changes: Change[]; orderNo?: string | null; reason?: string;
}) {
  const loaded = await loadDocument(deps, input.documentId);
  requireThat(loaded.spec && loaded.document.typeStatus === "confirmed", "Confirm the document type before changing its values.");
  const { spec } = loaded;
  const fields = new Set<string>();
  for (const { field } of input.changes) {
    requireThat(findFieldSpec(spec, field), `"${field}" is not a field of a ${spec.label}.`);
    requireThat(!fields.has(field), "Enter each field only once.");
    fields.add(field);
  }
  let changed = 0;
  for (const { field, value } of input.changes) {
    const oldValue = loaded.values[field] ?? null;
    const newValue = normalizeInput(value);
    if (oldValue === newValue) continue;
    await recordAudit(deps, {
      actor, action: "field_edit", entityType: "document", entityId: input.documentId, orderNo: input.orderNo ?? null,
      field, oldValue, newValue, reason: input.reason ?? null,
      summary: `${actor.name} changed ${fieldLabel(spec, field)} on ${loaded.document.fileName} from "${oldValue ?? "(empty)"}" to "${newValue ?? "(empty)"}".`,
    });
    changed++;
  }
  return changed;
}
