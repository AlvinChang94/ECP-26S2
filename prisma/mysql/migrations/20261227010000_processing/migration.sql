-- AlterTable
ALTER TABLE `Document` ADD COLUMN `attempts` INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN `leaseUntil` DATETIME(3) NULL,
    ADD COLUMN `processing` VARCHAR(191) NOT NULL DEFAULT 'ready',
    ADD COLUMN `readerNote` VARCHAR(191) NULL,
    ADD COLUMN `readingId` VARCHAR(191) NULL,
    ADD COLUMN `receiptKey` VARCHAR(191) NULL,
    ADD COLUMN `requestedType` VARCHAR(191) NULL,
    ADD COLUMN `sourceVersion` VARCHAR(191) NULL;

-- AlterTable
ALTER TABLE `OutboxMessage` ADD COLUMN `dispatchAt` DATETIME(3) NULL,
    ADD COLUMN `dispatchState` VARCHAR(191) NOT NULL DEFAULT 'legacy',
    ADD COLUMN `sesId` VARCHAR(191) NULL;

-- CreateTable
CREATE TABLE `AiReading` (
    `id` VARCHAR(191) NOT NULL,
    `model` VARCHAR(191) NOT NULL,
    `revision` VARCHAR(191) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL,
    `status` VARCHAR(191) NOT NULL,
    `requestId` VARCHAR(191) NULL,
    `inputTokens` INTEGER NULL,
    `outputTokens` INTEGER NULL,
    `proposals` LONGTEXT NULL,

    INDEX `AiReading_createdAt_idx`(`createdAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateIndex
CREATE UNIQUE INDEX `Document_receiptKey_key` ON `Document`(`receiptKey`);

-- CreateIndex
CREATE INDEX `Document_processing_leaseUntil_idx` ON `Document`(`processing`, `leaseUntil`);

-- CreateIndex
CREATE INDEX `Document_intakeRole_receivedAt_idx` ON `Document`(`intakeRole`, `receivedAt`);

-- CreateIndex
CREATE INDEX `OutboxMessage_dispatchState_dispatchAt_idx` ON `OutboxMessage`(`dispatchState`, `dispatchAt`);

