// What: one document: the PDF with highlighted fields, the detected type with a way to confirm or change it, and what was read.
// Who calls it: links from the Inbox; the upload route sends people here after an upload.
// To extend: once the type is confirmed the work continues on the routed page (order review, payments or shipment).
import { ReadingStatus } from "@/components/ReadingStatus";
import { mayReadDocument, mayUpload, suggestedDocumentType } from "@/domain/access";
import { requireArea } from "@/app/_lib/session";
import Link from "next/link";
import { notFound } from "next/navigation";
import { readMessages } from "@/app/_lib/forms";
import { oneParam, toHighlights } from "@/app/_lib/highlights";
import { confirmTypeAction, typeValuesAction } from "@/app/(app)/inbox/actions";
import { Notices } from "@/components/Notices";
import { PageHeader } from "@/components/PageHeader";
import { PdfViewer } from "@/components/PdfViewer";
import { Timeline } from "@/components/Timeline";
import { TypeBadge } from "@/components/TypeBadge";
import { DOCUMENT_SPECS, DOCUMENT_TYPES, isDocumentType } from "@/domain/documents";
import { fieldLabel, findFieldSpec, lineKey } from "@/domain/fields";
import { displayMoney, formatMoney, parseMoney } from "@/domain/money";
import { formatDateTime } from "@/domain/time";
import { listEntityTimeline } from "@/services/audit";
import { getDeps } from "@/services/deps";
import { loadDocument, type LoadedDocument } from "@/services/documents";
import { UserError } from "@/services/errors";
import { needsTyping } from "@/services/intake";

export default async function DocumentPage(props: PageProps<"/documents/[id]">) {
  const member = await requireArea("inbox");
  const { id } = await props.params;
  const searchParams = await props.searchParams;
  const selectedField = oneParam(searchParams.field);
  const deps = await getDeps();

  let loaded: LoadedDocument;
  try {
    loaded = await loadDocument(deps, id);
    if (!mayReadDocument(member.role, loaded.document)) notFound();
  } catch (error) {
    if (error instanceof UserError) notFound();
    throw error;
  }
  const { document, spec, fields, values } = loaded;
  if (document.processing !== "ready") {
    return <><PageHeader title={document.fileName} /><ReadingStatus processing={document.processing} /></>;
  }
  const confirmed = document.typeStatus === "confirmed";
  // Nothing could be read (a scan): instead of confirming an empty reading, the person types the values from the PDF.
  const typing = await needsTyping(deps, document);
  const typeAsParam = oneParam(searchParams.typeAs);
  const typeAs = typing && typeAsParam && isDocumentType(typeAsParam) && mayUpload(member.role, typeAsParam) ? typeAsParam : null;
  const typeAsSpec = typeAs ? DOCUMENT_SPECS[typeAs] : null;
  /** Money is shown as an amount ("17.2000" as printed shows 17.20); the value as read stays stored unchanged. */
  const shown = (key: string, value: string | null | undefined): string | null => {
    if (value === null || value === undefined) return null;
    const money = spec && findFieldSpec(spec, key)?.kind === "money" ? parseMoney(value) : null;
    return money ? displayMoney(formatMoney(money)) : value;
  };
  /** Rows offered for line items; more can be added afterwards on the PO review or shipment page. */
  const lineRows = [0, 1, 2, 3, 4];
  const suggested = suggestedDocumentType(member.role, document, deps.config.confidenceThreshold);
  const timeline = await listEntityTimeline(deps, "document", document.id);
  const routedHref =
    document.routedKind === "order" && document.routedId
      ? `/orders/${document.routedId}/review`
      : document.routedKind === "shipment" && document.routedId
        ? `/shipments/${document.routedId}`
        : document.routedKind === "payment"
          ? "/payments"
          : null;

  return (
    <>
      <PageHeader title={document.fileName} subtitle={`Received ${formatDateTime(document.receivedAt, deps.config.timeZone)} by ${document.channel} from ${document.sender ?? "an unknown sender"}`}>
        <Link className="btn btn-secondary" href="/inbox">
          Back to Inbox
        </Link>
      </PageHeader>
      <Notices messages={readMessages(searchParams)} />
      {document.readerNote && <p className="notice notice-info">{document.readerNote}</p>}

      <div className="split">
        <div className="split-left">
          <PdfViewer fileUrl={`/api/documents/${document.id}/file`} highlights={toHighlights(fields)} selectedKey={selectedField} />
        </div>

        <div>
          <div className="card">
            <h2>Document type</h2>
            <div className="row">
              <TypeBadge document={document} threshold={deps.config.confidenceThreshold} />
              <span className="muted small">Read by: {document.extractorName}</span>
            </div>
            {document.detectedReasons ? (
              <ul className="muted small" style={{ margin: "8px 0 0", paddingLeft: 18 }}>
                {document.detectedReasons.split("\n").map((reason) => (
                  <li key={reason}>{reason}</li>
                ))}
              </ul>
            ) : null}

            {!confirmed && !suggested ? (
              <div className="notice notice-warning" style={{ marginTop: 10 }}>
                The reader is not sure what this document is. Choose the type; nothing happens with the document until you do.
              </div>
            ) : null}
            {!confirmed ? null : (
              <p style={{ marginTop: 10 }}>
                Confirmed by {document.confirmedBy} on {formatDateTime(document.confirmedAt, deps.config.timeZone)}.{" "}
                {routedHref ? (
                  <Link href={routedHref}>Continue: {document.routedId ?? "open"}</Link>
                ) : (
                  <span className="muted">Filed: no workflow uses this document type yet.</span>
                )}
              </p>
            )}

            {!mayUpload(member.role, document.confirmedType) ? <p className="muted">Read only. Sales maintains this document.</p> : typing ? (
              <form method="get" className="inline-form" style={{ marginTop: 6 }} data-testid="scan-type">
                <select name="typeAs" defaultValue={typeAs ?? ""} aria-label="Document type" required>
                  <option value="" disabled>
                    Choose the type...
                  </option>
                  {DOCUMENT_TYPES.filter((t) => mayUpload(member.role, t)).map((type) => (
                    <option key={type} value={type}>
                      {DOCUMENT_SPECS[type].label}
                    </option>
                  ))}
                </select>
                <button className="btn" type="submit">
                  Type its values
                </button>
              </form>
            ) : (
              <form action={confirmTypeAction} className="inline-form" style={{ marginTop: 6 }}>
                <input type="hidden" name="documentId" value={document.id} />
                <select name="type" defaultValue={confirmed ? (document.confirmedType ?? "") : suggested ?? ""} aria-label="Document type" required>
                  <option value="" disabled>
                    Choose the type...
                  </option>
                  {DOCUMENT_TYPES.filter((t) => mayUpload(member.role, t)).map((type) => (
                    <option key={type} value={type}>
                      {DOCUMENT_SPECS[type].label}
                    </option>
                  ))}
                </select>
                <button className={confirmed ? "btn btn-secondary" : "btn"} type="submit">
                  {confirmed ? "Change type" : "Confirm type"}
                </button>
              </form>
            )}
          </div>

          {typeAs && typeAsSpec ? (
            <div className="card" data-testid="scan-typing">
              <h2>Type what the PDF says ({typeAsSpec.label})</h2>
              <form action={typeValuesAction} className="stack">
                <input type="hidden" name="documentId" value={document.id} />
                <input type="hidden" name="type" value={typeAs} />
                {typeAsSpec.fields.map((field) => (
                  <div className="field" key={field.key}>
                    <label htmlFor={`typed-${field.key}`}>
                      {field.label}
                      {field.required ? " *" : ""}
                    </label>
                    <input id={`typed-${field.key}`} name={`field:${field.key}`} type="text" autoComplete="off" />
                  </div>
                ))}
                {typeAsSpec.lineFields.length > 0 ? (
                  <table className="table">
                    <thead>
                      <tr>
                        <th>#</th>
                        {typeAsSpec.lineFields.map((field) => (
                          <th key={field.key}>{field.label}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {lineRows.map((index) => (
                        <tr key={index}>
                          <td className="muted">{index + 1}</td>
                          {typeAsSpec.lineFields.map((field) => (
                            <td key={field.key}>
                              <input
                                name={`field:${lineKey(index, field.key)}`}
                                type="text"
                                autoComplete="off"
                                aria-label={`Line ${index + 1}: ${field.label}`}
                                style={{ width: "100%" }}
                              />
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                ) : null}
                <div>
                  <button className="btn" type="submit">
                    Confirm as {typeAsSpec.label}
                  </button>
                </div>
              </form>
            </div>
          ) : null}

          {typing ? null : (
            <div className="card card-tight">
              <div className="card-title">What was read {spec ? `(as ${spec.label})` : ""}</div>
              {fields.length === 0 ? (
                <p className="muted" style={{ padding: 16 }}>
                  Nothing read yet.
                </p>
              ) : (
                <table className="table">
                  <thead>
                    <tr>
                      <th>Field</th>
                      <th>Value</th>
                      <th className="right">Confidence</th>
                    </tr>
                  </thead>
                  <tbody>
                    {fields.map((field) => (
                      <tr key={field.key} className={field.key === selectedField ? "table-row-selected" : undefined}>
                        <td>
                          {field.bbox ? (
                            <Link className="field-link" href={`/documents/${document.id}?field=${encodeURIComponent(field.key)}`} scroll={false}>
                              {spec ? fieldLabel(spec, field.key) : field.key}
                            </Link>
                          ) : spec ? (
                            fieldLabel(spec, field.key)
                          ) : (
                            field.key
                          )}
                        </td>
                        <td>{shown(field.key, values[field.key]) ?? <span className="muted">not found</span>}</td>
                        <td className="right muted">{field.value === null ? "" : `${Math.round(field.confidence * 100)}%`}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>

          )}

          <div className="card">
            <h2>History</h2>
            <Timeline timeZone={deps.config.timeZone} entries={timeline} />
          </div>
        </div>
      </div>
    </>
  );
}
