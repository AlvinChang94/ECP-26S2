-- CreateTable
CREATE TABLE "ReferenceSnapshot" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "importedAt" DATETIME NOT NULL,
    "payload" TEXT NOT NULL
);

-- CreateTable
CREATE TABLE "ApprovedExport" (
    "path" TEXT NOT NULL PRIMARY KEY,
    "digest" TEXT NOT NULL,
    "fileKey" TEXT NOT NULL,
    "sourceVersion" TEXT,
    "approvedBy" TEXT NOT NULL,
    "approvedAt" DATETIME NOT NULL,
    "snapshotId" TEXT NOT NULL,
    "customerCard" TEXT
);

-- CreateTable
CREATE TABLE "VendorOrder" (
    "sprNo" TEXT NOT NULL PRIMARY KEY,
    "poNumber" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "quantity" INTEGER NOT NULL,
    "createdAt" DATETIME NOT NULL,
    "reviewedBy" TEXT,
    "reviewedAt" DATETIME,
    "paymentDueDate" TEXT,
    "documentsDueAt" DATETIME,
    "purchaseJson" TEXT
);

-- CreateTable
CREATE TABLE "GoodsArrival" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "poNumber" TEXT NOT NULL,
    "itemNo" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL,
    "receivedAt" DATETIME NOT NULL,
    "actorId" TEXT NOT NULL
);

-- CreateIndex
CREATE UNIQUE INDEX "VendorOrder_poNumber_key" ON "VendorOrder"("poNumber");

-- CreateIndex
CREATE INDEX "VendorOrder_status_idx" ON "VendorOrder"("status");

-- CreateIndex
CREATE INDEX "GoodsArrival_poNumber_receivedAt_idx" ON "GoodsArrival"("poNumber", "receivedAt");

