import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { S3FileStore } from "../../src/adapters/s3FileStore";
import { getDeps } from "../../src/services/deps";
import { ingestDocument } from "../../src/services/intake";
import { createWorker } from "../../src/services/worker";
import { renderProofOfPayment } from "../sample-data/pdfs";
import { parseExtractedFields } from "../../src/services/documents";

// Run only on the dedicated assessment queue before promotion. Uses a synthetic PDF and no outbound mail.
async function main() {
  assert(process.env.DATABASE_URL === "file:./storage/identity-test/orderflow.db" && process.env.S3_BUCKET);
  const deps = await getDeps();
  assert(deps.auth && deps.config.notifier.kind === "outbox" && deps.config.dataPack === "synthetic");
  deps.files = new S3FileStore(process.env.S3_BUCKET, "ap-southeast-1", undefined, "assessment/");
  const step = createWorker(deps);
  const actor = { id: "farah", name: "Farah Lim", role: "finance" } as const;
  const { bytes } = await renderProofOfPayment({ layout: "B", payerName: "Synthetic", amount: "1,234.00", currency: "USD",
    paymentDate: "2026-12-27", reference: "PI-9101", bankReference: "QUEUE-VERIFY" });
  const input = { bytes, fileName: "synthetic-queue.pdf", wholePdf: false, channel: "upload", sender: "Synthetic", requestId: randomUUID(), chosenType: "proof_of_payment" } as const;
  const { documentId } = await ingestDocument(deps, actor, input);
  assert.equal((await ingestDocument(deps, actor, input)).documentId, documentId);
  for (let i = 0; i < 3; i++) {
    await step();
    const row = await deps.db.document.findUniqueOrThrow({ where: { id: documentId } });
    if (row.processing !== "ready") continue;
    assert(row.sourceVersion);
    const fields = parseExtractedFields(row);
    assert(fields.some(field => field.key === "reference" && field.value === "PI-9101" && field.bbox));
    assert.equal(row.typeStatus, "detected");
    console.log("S3 version, replayed upload, SQS worker, PI evidence and human review verified.", row.readerNote);
    return;
  }
  throw new Error("Receipt did not complete");
}
main().catch(error => { console.error(error.name, error.stack?.split("\n").find((s: string) => s.trim().startsWith("at main"))); process.exitCode = 1; })
  .finally(async () => (await getDeps()).db.$disconnect());
