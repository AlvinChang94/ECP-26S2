-- AlterTable
ALTER TABLE `Document` ADD COLUMN `intakeRole` VARCHAR(191) NULL;

-- AlterTable
ALTER TABLE `AuditEvent` ADD COLUMN `actorId` VARCHAR(191) NULL;

-- AlterTable
ALTER TABLE `Spr` ADD COLUMN `assigneeId` VARCHAR(191) NULL,
    ADD COLUMN `requesterId` VARCHAR(191) NULL;

-- AlterTable
ALTER TABLE `ApprovalToken` ADD COLUMN `recipientId` VARCHAR(191) NULL;

-- CreateTable
CREATE TABLE `StaffBinding` (
    `staffId` VARCHAR(191) NOT NULL,
    `issuer` VARCHAR(191) NOT NULL,
    `subject` VARCHAR(191) NOT NULL,
    `username` VARCHAR(191) NOT NULL,
    `name` VARCHAR(191) NOT NULL,
    `email` VARCHAR(191) NOT NULL,
    `role` VARCHAR(191) NOT NULL,
    `active` BOOLEAN NOT NULL DEFAULT true,
    `revision` INTEGER NOT NULL DEFAULT 1,
    `validFrom` DATETIME(3) NOT NULL,

    UNIQUE INDEX `StaffBinding_issuer_subject_key`(`issuer`, `subject`),
    PRIMARY KEY (`staffId`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `StaffSession` (
    `digest` VARCHAR(191) NOT NULL,
    `staffId` VARCHAR(191) NOT NULL,
    `revision` INTEGER NOT NULL,
    `expiresAt` DATETIME(3) NOT NULL,
    `lastSeen` DATETIME(3) NOT NULL,

    INDEX `StaffSession_expiresAt_idx`(`expiresAt`),
    INDEX `StaffSession_staffId_idx`(`staffId`),
    PRIMARY KEY (`digest`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `SignInAttempt` (
    `digest` VARCHAR(191) NOT NULL,
    `nonce` VARCHAR(191) NOT NULL,
    `verifier` VARCHAR(191) NOT NULL,
    `returnPath` LONGTEXT NULL,
    `expiresAt` DATETIME(3) NOT NULL,

    INDEX `SignInAttempt_expiresAt_idx`(`expiresAt`),
    PRIMARY KEY (`digest`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `StaffSession` ADD CONSTRAINT `StaffSession_staffId_fkey` FOREIGN KEY (`staffId`) REFERENCES `StaffBinding`(`staffId`) ON DELETE CASCADE ON UPDATE CASCADE;

