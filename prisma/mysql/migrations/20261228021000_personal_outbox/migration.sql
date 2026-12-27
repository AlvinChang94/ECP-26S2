-- Resolve historical staff messages only for an unambiguous, already-linked address.
ALTER TABLE `OutboxMessage` ADD COLUMN `recipientStaffId` VARCHAR(191) NULL;
UPDATE `OutboxMessage` SET `recipientStaffId` = (
    SELECT CASE WHEN COUNT(*) = 1 THEN MIN(`staffId`) ELSE NULL END
    FROM `StaffBinding` WHERE LOWER(`StaffBinding`.`email`) = LOWER(`OutboxMessage`.`toAddress`)
) WHERE `type` IN ('spr_approval_request','spr_reminder','spr_escalation','spr_decision','spr_lapsed',
    'vendor_payment_due','document_due_alert','task_assigned','ship_date_alert');
CREATE INDEX `OutboxMessage_recipientStaffId_id_idx` ON `OutboxMessage`(`recipientStaffId`, `id`);
