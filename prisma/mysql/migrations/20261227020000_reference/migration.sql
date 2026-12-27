-- CreateTable
CREATE TABLE `ReferenceSnapshot` (
    `id` VARCHAR(191) NOT NULL,
    `importedAt` DATETIME(3) NOT NULL,
    `payload` LONGTEXT NOT NULL,

    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ApprovedExport` (
    `path` VARCHAR(191) NOT NULL,
    `digest` VARCHAR(191) NOT NULL,
    `fileKey` LONGTEXT NOT NULL,
    `sourceVersion` VARCHAR(191) NULL,
    `approvedBy` VARCHAR(191) NOT NULL,
    `approvedAt` DATETIME(3) NOT NULL,
    `snapshotId` VARCHAR(191) NOT NULL,
    `customerCard` LONGTEXT NULL,

    PRIMARY KEY (`path`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `VendorOrder` (
    `sprNo` VARCHAR(191) NOT NULL,
    `poNumber` VARCHAR(191) NOT NULL,
    `status` VARCHAR(191) NOT NULL,
    `revision` INTEGER NOT NULL DEFAULT 1,
    `quantity` INTEGER NOT NULL,
    `createdAt` DATETIME(3) NOT NULL,
    `reviewedBy` VARCHAR(191) NULL,
    `reviewedAt` DATETIME(3) NULL,
    `paymentDueDate` VARCHAR(191) NULL,
    `documentsDueAt` DATETIME(3) NULL,
    `purchaseJson` LONGTEXT NULL,

    UNIQUE INDEX `VendorOrder_poNumber_key`(`poNumber`),
    INDEX `VendorOrder_status_idx`(`status`),
    PRIMARY KEY (`sprNo`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `GoodsArrival` (
    `id` VARCHAR(191) NOT NULL,
    `poNumber` VARCHAR(191) NOT NULL,
    `itemNo` VARCHAR(191) NOT NULL,
    `quantity` INTEGER NOT NULL,
    `receivedAt` DATETIME(3) NOT NULL,
    `actorId` VARCHAR(191) NOT NULL,

    INDEX `GoodsArrival_poNumber_receivedAt_idx`(`poNumber`, `receivedAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

