-- AlterTable
ALTER TABLE `Spr` ADD COLUMN `appealReason` LONGTEXT NULL,
    ADD COLUMN `appealedAt` DATETIME(3) NULL,
    ADD COLUMN `firstRejectedAt` DATETIME(3) NULL,
    ADD COLUMN `firstRejectedBy` VARCHAR(191) NULL,
    ADD COLUMN `firstRejectionRemarks` LONGTEXT NULL;
