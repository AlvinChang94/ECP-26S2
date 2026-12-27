import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { z } from "zod";
import { sha256OfBytes } from "@/domain/hash";
import type { Deps } from "./deps";
import { maxPdfBytes, receiveMailPdf } from "./intake";

const envelope = z.strictObject({
  messageId: z.string().regex(/^[a-zA-Z0-9_-]{1,120}$/),
  index: z.int().min(0).max(99),
  role: z.enum(["sales", "purchase", "finance"]),
  receivedAt: z.iso.datetime(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  version: z.string().min(1).max(1024).refine(value => value !== "null"),
});

export function mailConsumer(deps: Deps, client: Pick<S3Client, "send"> = new S3Client({ region: deps.config.identity?.region })) {
  const config = deps.config.mail;
  if (!config || !deps.auth || deps.config.dataPack !== "synthetic") throw new Error("Mail intake is disabled.");
  return async (payload: unknown) => {
    const receipt = envelope.parse(payload);
    const { role, messageId, index, version, sha256 } = receipt;
    // Never accept a bucket, object key, identity or link from a queue message.
    const object = await client.send(new GetObjectCommand({
      Bucket: config.bucket, Key: `staged/${role}/${messageId}/${index}.pdf`, VersionId: version,
    }));
    if (!object.Body || object.VersionId !== version || object.ContentType !== "application/pdf" ||
        !object.ContentLength || object.ContentLength > maxPdfBytes(deps.config)) throw new Error("Invalid staged mail object.");
    const bytes = await object.Body.transformToByteArray();
    if (bytes.byteLength !== object.ContentLength || sha256OfBytes(bytes) !== sha256) throw new Error("Mail attachment integrity check failed.");
    const sender = z.email().max(254).parse(object.Metadata?.sender);
    const fileName = z.string().regex(/^[\w .()-]{1,120}\.pdf$/i).parse(object.Metadata?.filename);
    return receiveMailPdf(deps, role, { bytes, fileName, sender, receivedAt: new Date(receipt.receivedAt),
      requestId: "ses:" + messageId + ":" + index });
  };
}
