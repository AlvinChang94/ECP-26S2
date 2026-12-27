// What: keeps PDF bytes in an Amazon S3 bucket instead of a local folder (same FileStore interface as LocalFileStore).
// Who calls it: buildDeps()/getDeps() in src/services/deps.ts when STORAGE_BACKEND=s3. Intake writes uploads; the PDF route and extractors read them.
// To extend: the bucket itself (encryption, versioning, no public access) is set up in infra/orderflow.yaml, not here.
import { GetObjectCommand, HeadObjectCommand, NoSuchKey, NotFound, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { sha256OfBytes } from "@/domain/hash";
import type { FileStore } from "./fileStore";

/** The one S3 call this class needs, so a test can pass a fake instead of a real client. */
export type S3Sender = Pick<S3Client, "send">;

export class S3FileStore implements FileStore {
  private readonly client: S3Sender;

  constructor(
    private readonly bucket: string,
    region: string,
    client?: S3Sender,
    private readonly prefix = "",
  ) {
    // Credentials are never passed in: the SDK finds them itself (the EC2 instance role on AWS, `aws configure` on a laptop).
    this.client = client ?? new S3Client({ region });
  }

  async put(key: string, bytes: Uint8Array): Promise<void | string> {
    const target = { Bucket: this.bucket, Key: this.prefix + checkedKey(key) };
    const object = { ...target, Body: bytes, ContentType: contentTypeOf(key) };
    if (!this.prefix) return (await this.client.send(new PutObjectCommand(object))).VersionId;

    // Different business receipts may refer to the same bytes. Replacing that
    // key would make the version used by the older receipt eligible for expiry.
    const digest = sha256OfBytes(bytes);
    const checksum = Buffer.from(digest, "hex").toString("base64");
    for (let attempt = 0; ; attempt++) {
      try {
        const saved = await this.client.send(new PutObjectCommand({ ...object, IfNoneMatch: "*", ChecksumSHA256: checksum }));
        return pinned(saved.VersionId);
      } catch (error) {
        const status = (error as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode;
        if (status === 409 && attempt < 2) continue;
        if (status !== 412) throw error;
        const current = await this.client.send(new HeadObjectCommand({ ...target, ChecksumMode: "ENABLED" }));
        const version = pinned(current.VersionId);
        // Earlier releases used the SDK default checksum. Verify those exact bytes once.
        const matches = current.ChecksumSHA256 ? current.ChecksumSHA256 === checksum : sha256OfBytes(await this.get(key, version)) === digest;
        if (!matches) throw new Error("Existing evidence does not match the submitted bytes.");
        return version;
      }
    }
  }

  async get(key: string, version?: string | null): Promise<Uint8Array> {
    const result = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: this.prefix + checkedKey(key), ...(version ? { VersionId: version } : {}) }));
    if (!result.Body) throw new Error(`S3 returned no content for ${key}.`);
    return result.Body.transformToByteArray();
  }

  async exists(key: string): Promise<boolean> {
    try {
      await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: this.prefix + checkedKey(key) }));
      return true;
    } catch (error) {
      if (error instanceof NotFound || error instanceof NoSuchKey) return false;
      throw error;
    }
  }
}

/** Keys are relative paths such as "documents/ab12.pdf". Anything that looks like a path trick is refused, as in LocalFileStore. */
function checkedKey(key: string): string {
  if (key.length === 0 || key.startsWith("/") || key.split("/").includes("..") || key.includes("\\")) {
    throw new Error(`Not a valid file key: ${key}`);
  }
  return key;
}

function pinned(version: string | undefined) {
  if (!version || version === "null") throw new Error("The evidence bucket must have versioning enabled.");
  return version;
}

function contentTypeOf(key: string): string {
  if (key.toLowerCase().endsWith(".json")) return "application/json";
  return key.toLowerCase().endsWith(".pdf") ? "application/pdf" : "application/octet-stream";
}
