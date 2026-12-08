// What: route handler that receives an uploaded PDF and hands it to the intake service.
// Who calls it: the upload form on the Inbox page (a normal HTML form post with a file).
// To extend: route handlers are only used for file upload and download in this project; everything else is a server action.
import { actorOf, getPersona, homePathFor } from "@/app/_lib/session";
import { canOpen } from "@/domain/access";
import { isDocumentType } from "@/domain/documents";
import { getDeps } from "@/services/deps";
import { UserError } from "@/services/errors";
import { ingestDocument, pathForRoute } from "@/services/intake";

/**
 * After a form post the browser must fetch the next page with GET, which is what status 303 means.
 * The Location is a relative path on purpose: behind `next start`, request.url names the server itself
 * (http://localhost:3000), so an absolute URL built from it sent browsers on AWS to their own computer.
 */
function seeOther(path: string): Response {
  return new Response(null, { status: 303, headers: { Location: path } });
}

export async function POST(request: Request): Promise<Response> {
  const persona = await getPersona();
  if (!persona) return seeOther("/sign-in");
  // Least privilege (src/domain/access.ts): only the roles that take documents in may upload them.
  if (!canOpen(persona.role, "inbox")) {
    return seeOther(`${homePathFor(persona.role)}?error=${encodeURIComponent("Uploading documents is not part of your role.")}`);
  }

  const form = await request.formData();
  const file = form.get("file");
  if (!(file instanceof File) || file.size === 0) {
    return seeOther(`/inbox?error=${encodeURIComponent("Choose a PDF file to upload.")}`);
  }
  const typeText = String(form.get("type") ?? "");
  const chosenType = isDocumentType(typeText) ? typeText : null;

  try {
    const deps = await getDeps();
    const result = await ingestDocument(deps, actorOf(persona), {
      bytes: new Uint8Array(await file.arrayBuffer()),
      fileName: file.name,
      channel: "upload",
      sender: persona.name,
      chosenType,
    });
    const notice = result.sameFileAs ? `?notice=${encodeURIComponent("Note: exactly the same file was received before.")}` : "";
    // When the person chose the type while uploading, the document is already confirmed and routed: go straight there.
    if (result.route) return seeOther(pathForRoute(result.documentId, result.route));
    return seeOther(`/documents/${result.documentId}${notice}`);
  } catch (error) {
    if (error instanceof UserError) return seeOther(`/inbox?error=${encodeURIComponent(error.message)}`);
    throw error;
  }
}
