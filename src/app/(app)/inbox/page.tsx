// Authenticated staff upload PDFs and review documents permitted for their role.
import Link from "next/link";
import { readMessages } from "@/app/_lib/forms";
import { randomUUID } from "node:crypto";
import { canOpenPath, mayUpload, suggestedDocumentType } from "@/domain/access";
import { areaPage } from "@/app/_lib/session";
import { ConfirmButton } from "@/components/ConfirmButton";
import { Notices } from "@/components/Notices";
import { PageHeader } from "@/components/PageHeader";
import { TypeBadge } from "@/components/TypeBadge";
import { DOCUMENT_SPECS, DOCUMENT_TYPES } from "@/domain/documents";
import { formatDateTime } from "@/domain/time";
import { resolveAi } from "@/adapters/aiConfig";
import { canReadWholePdf } from "@/adapters/extractor/llm/wholePdf";
import { listDocuments } from "@/services/intake";
import { confirmTypeAction, removeDocumentAction } from "./actions";

const CHANNEL_LABELS: Record<string, string> = { email: "Email", whatsapp: "WhatsApp", upload: "Upload" };

function routeLink(document: { id: string; routedKind: string | null; routedId: string | null }): { href: string; label: string } {
  if (document.routedKind === "order" && document.routedId) return { href: `/orders/${document.routedId}/review`, label: document.routedId };
  if (document.routedKind === "proforma" && document.routedId) return { href: `/orders/${encodeURIComponent(document.routedId)}`, label: document.routedId };
  if (document.routedKind === "shipment" && document.routedId) return { href: `/shipments/${document.routedId}`, label: document.routedId };
  if (document.routedKind === "payment") return { href: "/payments", label: "Payments" };
  return { href: `/documents/${document.id}`, label: "Filed" };
}

export default async function InboxPage(props: PageProps<"/inbox">) {
  const searchParams = await props.searchParams;
  const { member, deps } = await areaPage("inbox");
  const active = resolveAi(deps.config.ai);
  const documents = await listDocuments(deps, 100, member.role);

  return (
    <>
      <PageHeader title="Inbox and upload" />
      <Notices messages={readMessages(searchParams)} />

      <div className="card">
        <h2>Upload a PDF</h2>
        <p className="muted small">Up to {deps.config.maxUploadMiB} MiB and {deps.config.maxPdfPages} pages.</p>
        <form action="/api/documents/upload" method="post" encType="multipart/form-data" className="stack">
          <input type="hidden" name="requestId" value={randomUUID()} />
          <div className="field">
            <label htmlFor="file">PDF file</label>
            <input id="file" name="file" type="file" accept="application/pdf,.pdf" required />
          </div>
          <div className="field">
            <label htmlFor="type">Document type</label>
            <select id="type" name="type" defaultValue="">
              <option value="">Detect automatically</option>
              {DOCUMENT_TYPES.filter((t) => mayUpload(member.role, t)).map((type) => (
                <option key={type} value={type}>
                  {DOCUMENT_SPECS[type].label}
                </option>
              ))}
            </select>
          </div>
          {canReadWholePdf(deps.config, member.role, "upload") && (
            <div>
              <input type="hidden" name="pdfProvider" value={active.provider} />
              <p className="muted small">OrderFlow sends the complete PDF, including attachments, to {active.label} in one request.
                Only upload files you can share. Check the draft against the original, especially handwriting.</p>
              <label><input type="checkbox" name="localOnly" value="yes" autoComplete="off" /> Read locally without AI</label>
            </div>
          )}
          <button className="btn" type="submit">
            Upload and read
          </button>
        </form>
      </div>

      <div className="card card-tight">
        <div className="card-title">Documents ({documents.length})</div>
        <table className="table">
          <thead>
            <tr>
              <th>Received</th>
              <th>From</th>
              <th>File</th>
              <th>Type</th>
              <th>Goes to</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {documents.length === 0 ? (
              <tr>
                <td colSpan={6} className="muted">
                  No documents yet.
                </td>
              </tr>
            ) : null}
            {documents.map((document) => {
              const confirmed = document.typeStatus === "confirmed";
              const suggested = suggestedDocumentType(member.role, document, deps.config.confidenceThreshold);
              const route = routeLink(document);
              return (
                <tr key={document.id}>
                  <td className="nowrap">{formatDateTime(document.receivedAt, deps.config.timeZone)}</td>
                  <td>
                    <span className="badge badge-neutral">{CHANNEL_LABELS[document.channel] ?? document.channel}</span>
                    <div className="muted small">{document.sender ?? "Unknown sender"}</div>
                  </td>
                  <td className="mono">
                    <Link href={`/documents/${document.id}`}>{document.fileName}</Link>
                  </td>
                  <td>
                    <TypeBadge document={document} threshold={deps.config.confidenceThreshold} />
                  </td>
                  <td>
                    {/* Least privilege: link to where the document went only when this member's role may open it. */}
                    {!confirmed ? (
                      <span className="muted">{document.processing === "ready" ? "Needs review" : document.processing === "reading" ? "Reading" : "Received"}</span>
                    ) : canOpenPath(member, route.href, deps.config.roleAccess) ? (
                      <Link href={route.href}>{route.label}</Link>
                    ) : (
                      route.label
                    )}
                  </td>
                  <td className="nowrap">
                    {!confirmed && suggested && document.processing === "ready" ? (
                      <form action={confirmTypeAction} className="inline-form">
                        <input type="hidden" name="documentId" value={document.id} />
                        <input type="hidden" name="type" value={suggested} />
                        <button className="btn btn-small" type="submit">
                          Confirm type
                        </button>
                      </form>
                    ) : null}
                    {!confirmed && !suggested && document.processing === "ready" ? (
                      <Link className="btn btn-secondary btn-small" href={`/documents/${document.id}`}>
                        {document.wholePdf ? "Review PDF" : "Choose type"}
                      </Link>
                    ) : null}{" "}
                    {mayUpload(member.role, document.confirmedType) && <form action={removeDocumentAction} className="inline-form">
                      <input type="hidden" name="documentId" value={document.id} />
                      <ConfirmButton
                        className="btn btn-danger btn-small"
                        question={`Remove ${document.fileName}? An order that exists only because of it is removed too. The audit log keeps a record.`}
                      >
                        Remove
                      </ConfirmButton>
                    </form>}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </>
  );
}
