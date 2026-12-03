// What: copies Spectra's private data pack (data/Sample data and data/spectra) to the private S3 bucket, so the AWS server can load the Spectra demo.
// Who calls it: a team member on their laptop: `npm run pack:upload -- <bucket>` (the bucket is the stack output DataPackBucketName). AWS keys come from `aws configure`, never from .env.
// To extend: the server side is infra/ec2/load-data-pack.sh, which mirrors the "pack/" prefix back into data/. Keep the two in step.
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { DeleteObjectsCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";

const DATA_DIR = path.resolve(process.cwd(), "data");
const FOLDERS = ["Sample data", "spectra"];
const PREFIX = "pack/";
/** Rebuilt by every seed, so not uploaded. Paths relative to data/, with forward slashes. */
const SKIP = [/^spectra\/inbox\//, /^spectra\/fabricated\/.*\.pdf$/i, /\/\.DS_Store$/];

function filesUnder(folder: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(path.join(DATA_DIR, folder)).sort()) {
    const relative = `${folder}/${name}`;
    if (statSync(path.join(DATA_DIR, relative)).isDirectory()) out.push(...filesUnder(relative));
    else if (!SKIP.some((pattern) => pattern.test(relative))) out.push(relative);
  }
  return out;
}

async function main(): Promise<void> {
  const bucket = process.argv[2] ?? process.env.DATA_PACK_BUCKET;
  if (!bucket) {
    console.error("Give the bucket name: npm run pack:upload -- <DataPackBucketName from the stack outputs>");
    process.exit(1);
  }
  const files = FOLDERS.flatMap(filesUnder);
  if (!files.includes("spectra/scenario.json")) {
    console.error("data/spectra/scenario.json is missing: this computer does not have the Spectra pack.");
    process.exit(1);
  }
  const region = process.env.AWS_REGION ?? "ap-southeast-1";
  const s3 = new S3Client({ region });

  for (const file of files) {
    await s3.send(new PutObjectCommand({ Bucket: bucket, Key: PREFIX + file, Body: readFileSync(path.join(DATA_DIR, file)), ServerSideEncryption: "AES256" }));
  }
  // Mirror, not merge: a file deleted on the laptop is deleted in the bucket (older versions stay for 30 days).
  const wanted = new Set(files.map((file) => PREFIX + file));
  const stale: string[] = [];
  let token: string | undefined;
  do {
    const page = await s3.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: PREFIX, ContinuationToken: token }));
    for (const object of page.Contents ?? []) if (object.Key && !wanted.has(object.Key)) stale.push(object.Key);
    token = page.NextContinuationToken;
  } while (token);
  if (stale.length > 0) await s3.send(new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: stale.map((Key) => ({ Key })) } }));
  console.log(`${files.length} files uploaded to s3://${bucket}/${PREFIX} (${stale.length} old ones removed). On the server: orderflow-reset-demo.`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
