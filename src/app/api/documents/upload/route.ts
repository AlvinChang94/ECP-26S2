// What: route handler that receives an uploaded PDF and hands it to the intake service.
// Who calls it: the upload form on the Inbox page (a normal HTML form post with a file).
// To extend: route handlers are only used for file upload and download in this project; everything else is a server action.
import { actorOf, getStaff, homePathFor } from "@/app/_lib/session";
import { resolveAi } from "@/adapters/aiConfig";
import { canOpen } from "@/domain/access";
import { isDocumentType } from "@/domain/documents";
import { getDeps } from "@/services/deps";
import { UserError } from "@/services/errors";
import { maxPdfBytes, ingestDocument, pathForRoute } from "@/services/intake";

/**
 * After a form post the browser must fetch the next page with GET, which is what status 303 means.
 * The Location is a relative path on purpose: behind `next start`, request.url names the server itself
 * (http://localhost:3000), so an absolute URL built from it sent browsers on AWS to their own computer.
 */
function seeOther(path: string): Response {
  return new Response(null, { status: 303, headers: { Location: path } });
}

export async function POST(request: Request): Promise<Response> {
  const member = await getStaff();
  if (!member) return seeOther("/sign-in");
  // Least privilege (src/domain/access.ts): only the roles that take documents in may upload them.
  const deps = await getDeps();
  if (!canOpen(member, "inbox", deps.config.roleAccess)) {
    return seeOther(`${await homePathFor(member)}?error=${encodeURIComponent("Uploading documents is not part of your role.")}`);
  }

  if (request.headers.get("origin") !== deps.config.appBaseUrl) return new Response(null, { status: 403 });
  const tooLarge = () => seeOther("/inbox?error=" + encodeURIComponent("The maximum file size is " + deps.config.maxUploadMiB + " MiB."));
  if (Number(request.headers.get("content-length")) > maxPdfBytes(deps.config) + 1024 * 1024) return tooLarge();
  const form = await request.formData().catch(() => null);
  if (!form) return seeOther("/inbox?error=" + encodeURIComponent("Invalid upload. Choose a PDF file."));
  const file = form.get("file");
  if (!(file instanceof File) || file.size === 0) {
    return seeOther(`/inbox?error=${encodeURIComponent("Choose a PDF file to upload.")}`);
  }
  if (file.size > maxPdfBytes(deps.config)) return tooLarge();
  const typeText = String(form.get("type") ?? "");
  const chosenType = isDocumentType(typeText) ? typeText : null;

  try {
    const result = await ingestDocument(deps, actorOf(member), {
      bytes: new Uint8Array(await file.arrayBuffer()),
      fileName: file.name,
      channel: "upload",
      sender: member.name,
      chosenType,
      wholePdf: !form.has("localOnly") && form.get("pdfProvider") === resolveAi(deps.config.ai).provider,
      requestId: String(form.get("requestId") || "") || undefined,
    });
    const notice = result.sameFileAs ? `?notice=${encodeURIComponent("Note: exactly the same file was received before.")}` : "";
    // When the person chose the type while uploading, the document is already confirmed and routed: go straight there.
    if (result.route) return seeOther(pathForRoute(result.documentId, result.route, actorOf(member), deps.config.roleAccess));
    return seeOther(`/documents/${result.documentId}${notice}`);
  } catch (error) {
    if (error instanceof UserError) return seeOther(`/inbox?error=${encodeURIComponent(error.message)}`);
    throw error;
  }
}
