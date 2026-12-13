-- One appeal per SPR: the first rejection is kept while the appeal waits for a decision.
ALTER TABLE "Spr" ADD COLUMN "firstRejectedBy" TEXT;
ALTER TABLE "Spr" ADD COLUMN "firstRejectedAt" DATETIME;
ALTER TABLE "Spr" ADD COLUMN "firstRejectionRemarks" TEXT;
ALTER TABLE "Spr" ADD COLUMN "appealedAt" DATETIME;
ALTER TABLE "Spr" ADD COLUMN "appealReason" TEXT;
