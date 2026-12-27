CREATE TABLE "MailReceipt" (
    "key" TEXT NOT NULL PRIMARY KEY,
    "fingerprint" TEXT NOT NULL,
    "documentId" TEXT NOT NULL,
    "recordedAt" DATETIME NOT NULL
);
