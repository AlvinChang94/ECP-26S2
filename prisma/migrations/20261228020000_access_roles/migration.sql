-- Keep the grants already saved by the administrator when creating the initial roles.
CREATE TABLE "AccessRole" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "nameKey" TEXT NOT NULL,
    "workflow" TEXT NOT NULL,
    "areas" TEXT NOT NULL,
    "revision" INTEGER NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX "AccessRole_nameKey_key" ON "AccessRole"("nameKey");

INSERT INTO "AccessRole" ("id","name","nameKey","workflow","areas") VALUES
    ('sales', 'Sales team member', 'sales team member', 'sales', COALESCE((SELECT "value" FROM "AppSetting" WHERE "key" = 'application.sales'), '["orders","poReview","inbox","aliases","shipments","outbox"]')),
    ('product_manager', 'Product manager', 'product manager', 'product_manager', COALESCE((SELECT "value" FROM "AppSetting" WHERE "key" = 'application.product_manager'), '["orders","spr","outbox"]')),
    ('approver', 'Approver', 'approver', 'approver', COALESCE((SELECT "value" FROM "AppSetting" WHERE "key" = 'application.approver'), '["spr","outbox"]')),
    ('finance', 'Finance', 'finance', 'finance', COALESCE((SELECT "value" FROM "AppSetting" WHERE "key" = 'application.finance'), '["orders","inbox","payments","outbox"]')),
    ('purchase', 'Purchase team', 'purchase team', 'purchase', COALESCE((SELECT "value" FROM "AppSetting" WHERE "key" = 'application.purchase'), '["orders","inbox","spr","shipments","outbox"]')),
    ('admin', 'IT administrator', 'it administrator', 'admin', COALESCE((SELECT "value" FROM "AppSetting" WHERE "key" = 'application.admin'), '["outbox","audit","settings"]'));

-- Rebuild only the binding table. Keep existing subjects, session revisions and foreign keys.
PRAGMA foreign_keys=OFF;
BEGIN TRANSACTION;
CREATE TABLE "new_StaffBinding" (
    "staffId" TEXT NOT NULL PRIMARY KEY,
    "issuer" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "username" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "validFrom" DATETIME NOT NULL,
    "cognitoGroup" TEXT,
    CONSTRAINT "StaffBinding_role_fkey" FOREIGN KEY ("role") REFERENCES "AccessRole" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
INSERT INTO "new_StaffBinding" SELECT *, NULL FROM "StaffBinding";
DROP TABLE "StaffBinding";
ALTER TABLE "new_StaffBinding" RENAME TO "StaffBinding";
CREATE UNIQUE INDEX "StaffBinding_issuer_subject_key" ON "StaffBinding"("issuer", "subject");
CREATE INDEX "StaffBinding_role_idx" ON "StaffBinding"("role");
COMMIT;
PRAGMA foreign_keys=ON;
