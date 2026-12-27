// What: route handler that returns the stored PDF of a document, for the PDF viewer and for downloading.
// Who calls it: <PdfViewer fileUrl="/api/documents/ID/file" /> and "Open PDF" links.
// To extend: with S3 this could redirect to a short-lived signed URL instead of streaming the bytes.
import { staffForArea } from "@/app/_lib/session";
import { pdfResponse } from "../../pdf";
import { getDeps } from "@/services/deps";

export async function GET(_request: Request, context: RouteContext<"/api/documents/[id]/file">): Promise<Response> {
  // Documents belong to the roles that take them in (sales, Finance, purchase): src/domain/access.ts.
  const member = await staffForArea("inbox");
  if (member === "none") return new Response("Sign in first.", { status: 401 });
  if (member === "forbidden") return new Response("Your role does not use documents.", { status: 403 });
  const { id } = await context.params;
  return pdfResponse(await getDeps(), member.role, id);
}
