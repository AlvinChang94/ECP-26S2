-- Keep the grants already saved by the administrator when creating the initial roles.
CREATE TABLE `AccessRole` (
    `id` VARCHAR(191) NOT NULL PRIMARY KEY,
    `name` VARCHAR(191) NOT NULL,
    `nameKey` VARCHAR(191) NOT NULL,
    `workflow` VARCHAR(191) NOT NULL,
    `areas` VARCHAR(191) NOT NULL,
    `revision` INTEGER NOT NULL DEFAULT 1
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE UNIQUE INDEX `AccessRole_nameKey_key` ON `AccessRole`(`nameKey`);

INSERT INTO `AccessRole` (`id`,`name`,`nameKey`,`workflow`,`areas`) VALUES
    ('sales', 'Sales team member', 'sales team member', 'sales', COALESCE((SELECT `value` FROM `AppSetting` WHERE `key` = 'application.sales'), '["orders","poReview","inbox","aliases","shipments","outbox"]')),
    ('product_manager', 'Product manager', 'product manager', 'product_manager', COALESCE((SELECT `value` FROM `AppSetting` WHERE `key` = 'application.product_manager'), '["orders","spr","outbox"]')),
    ('approver', 'Approver', 'approver', 'approver', COALESCE((SELECT `value` FROM `AppSetting` WHERE `key` = 'application.approver'), '["spr","outbox"]')),
    ('finance', 'Finance', 'finance', 'finance', COALESCE((SELECT `value` FROM `AppSetting` WHERE `key` = 'application.finance'), '["orders","inbox","payments","outbox"]')),
    ('purchase', 'Purchase team', 'purchase team', 'purchase', COALESCE((SELECT `value` FROM `AppSetting` WHERE `key` = 'application.purchase'), '["orders","inbox","spr","shipments","outbox"]')),
    ('admin', 'IT administrator', 'it administrator', 'admin', COALESCE((SELECT `value` FROM `AppSetting` WHERE `key` = 'application.admin'), '["outbox","audit","settings"]'));

ALTER TABLE `StaffBinding` ADD COLUMN `cognitoGroup` VARCHAR(191) NULL,
    ADD INDEX `StaffBinding_role_idx`(`role`),
    ADD CONSTRAINT `StaffBinding_role_fkey` FOREIGN KEY (`role`) REFERENCES `AccessRole`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
