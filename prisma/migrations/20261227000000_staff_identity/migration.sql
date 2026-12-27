-- AlterTable
ALTER TABLE "Document" ADD COLUMN "intakeRole" TEXT;

-- AlterTable
ALTER TABLE "AuditEvent" ADD COLUMN "actorId" TEXT;

-- AlterTable
ALTER TABLE "Spr" ADD COLUMN "assigneeId" TEXT;
ALTER TABLE "Spr" ADD COLUMN "requesterId" TEXT;

-- AlterTable
ALTER TABLE "ApprovalToken" ADD COLUMN "recipientId" TEXT;

-- CreateTable
CREATE TABLE "StaffBinding" (
    "staffId" TEXT NOT NULL PRIMARY KEY,
    "issuer" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "username" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "validFrom" DATETIME NOT NULL
);

-- CreateTable
CREATE TABLE "StaffSession" (
    "digest" TEXT NOT NULL PRIMARY KEY,
    "staffId" TEXT NOT NULL,
    "revision" INTEGER NOT NULL,
    "expiresAt" DATETIME NOT NULL,
    "lastSeen" DATETIME NOT NULL,
    CONSTRAINT "StaffSession_staffId_fkey" FOREIGN KEY ("staffId") REFERENCES "StaffBinding" ("staffId") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "SignInAttempt" (
    "digest" TEXT NOT NULL PRIMARY KEY,
    "nonce" TEXT NOT NULL,
    "verifier" TEXT NOT NULL,
    "returnPath" TEXT,
    "expiresAt" DATETIME NOT NULL
);

-- CreateIndex
CREATE UNIQUE INDEX "StaffBinding_issuer_subject_key" ON "StaffBinding"("issuer", "subject");

-- CreateIndex
CREATE INDEX "StaffSession_expiresAt_idx" ON "StaffSession"("expiresAt");

-- CreateIndex
CREATE INDEX "StaffSession_staffId_idx" ON "StaffSession"("staffId");

-- CreateIndex
CREATE INDEX "SignInAttempt_expiresAt_idx" ON "SignInAttempt"("expiresAt");

