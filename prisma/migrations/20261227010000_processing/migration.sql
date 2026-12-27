-- CreateTable
CREATE TABLE "AiReading" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "model" TEXT NOT NULL,
    "revision" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL,
    "status" TEXT NOT NULL,
    "requestId" TEXT,
    "inputTokens" INTEGER,
    "outputTokens" INTEGER,
    "proposals" TEXT
);

-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_Document" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "fileKey" TEXT NOT NULL,
    "fileName" TEXT NOT NULL,
    "sha256" TEXT NOT NULL,
    "channel" TEXT NOT NULL,
    "sender" TEXT,
    "receivedAt" DATETIME NOT NULL,
    "receivedBy" TEXT NOT NULL,
    "intakeRole" TEXT,
    "sourceVersion" TEXT,
    "receiptKey" TEXT,
    "requestedType" TEXT,
    "processing" TEXT NOT NULL DEFAULT 'ready',
    "leaseUntil" DATETIME,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "readerNote" TEXT,
    "readingId" TEXT,
    "detectedType" TEXT NOT NULL,
    "detectedConfidence" INTEGER NOT NULL,
    "detectedReasons" TEXT,
    "typeStatus" TEXT NOT NULL,
    "confirmedType" TEXT,
    "confirmedBy" TEXT,
    "confirmedAt" DATETIME,
    "extractorName" TEXT NOT NULL,
    "fieldsJson" TEXT NOT NULL,
    "editsFromEventId" INTEGER NOT NULL DEFAULT 0,
    "reference" TEXT,
    "routedKind" TEXT,
    "routedId" TEXT,
    "createdAt" DATETIME NOT NULL
);
INSERT INTO "new_Document" ("channel", "confirmedAt", "confirmedBy", "confirmedType", "createdAt", "detectedConfidence", "detectedReasons", "detectedType", "editsFromEventId", "extractorName", "fieldsJson", "fileKey", "fileName", "id", "intakeRole", "receivedAt", "receivedBy", "reference", "routedId", "routedKind", "sender", "sha256", "typeStatus") SELECT "channel", "confirmedAt", "confirmedBy", "confirmedType", "createdAt", "detectedConfidence", "detectedReasons", "detectedType", "editsFromEventId", "extractorName", "fieldsJson", "fileKey", "fileName", "id", "intakeRole", "receivedAt", "receivedBy", "reference", "routedId", "routedKind", "sender", "sha256", "typeStatus" FROM "Document";
DROP TABLE "Document";
ALTER TABLE "new_Document" RENAME TO "Document";
CREATE UNIQUE INDEX "Document_receiptKey_key" ON "Document"("receiptKey");
CREATE INDEX "Document_processing_leaseUntil_idx" ON "Document"("processing", "leaseUntil");
CREATE INDEX "Document_intakeRole_receivedAt_idx" ON "Document"("intakeRole", "receivedAt");
CREATE INDEX "Document_sha256_idx" ON "Document"("sha256");
CREATE INDEX "Document_typeStatus_idx" ON "Document"("typeStatus");
CREATE INDEX "Document_reference_idx" ON "Document"("reference");
CREATE TABLE "new_OutboxMessage" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "createdAt" DATETIME NOT NULL,
    "channel" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "toName" TEXT NOT NULL,
    "toAddress" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "sentAt" DATETIME,
    "sentBy" TEXT,
    "entityType" TEXT,
    "entityId" TEXT,
    "orderNo" TEXT,
    "dedupeKey" TEXT,
    "deliveredAt" DATETIME,
    "dispatchState" TEXT NOT NULL DEFAULT 'legacy',
    "dispatchAt" DATETIME,
    "sesId" TEXT,
    "deliveryError" TEXT
);
INSERT INTO "new_OutboxMessage" ("body", "channel", "createdAt", "dedupeKey", "deliveredAt", "deliveryError", "entityId", "entityType", "id", "orderNo", "sentAt", "sentBy", "status", "subject", "toAddress", "toName", "type") SELECT "body", "channel", "createdAt", "dedupeKey", "deliveredAt", "deliveryError", "entityId", "entityType", "id", "orderNo", "sentAt", "sentBy", "status", "subject", "toAddress", "toName", "type" FROM "OutboxMessage";
DROP TABLE "OutboxMessage";
ALTER TABLE "new_OutboxMessage" RENAME TO "OutboxMessage";
CREATE UNIQUE INDEX "OutboxMessage_dedupeKey_key" ON "OutboxMessage"("dedupeKey");
CREATE INDEX "OutboxMessage_dispatchState_dispatchAt_idx" ON "OutboxMessage"("dispatchState", "dispatchAt");
CREATE INDEX "OutboxMessage_type_idx" ON "OutboxMessage"("type");
CREATE INDEX "OutboxMessage_orderNo_idx" ON "OutboxMessage"("orderNo");
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;

-- CreateIndex
CREATE INDEX "AiReading_createdAt_idx" ON "AiReading"("createdAt");

