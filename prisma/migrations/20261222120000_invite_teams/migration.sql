-- Teams an invitation adds its recipient to on acceptance. NOT NULL is spelled
-- out because Prisma does not emit it for list columns.
ALTER TABLE "organization_invites"
  ADD COLUMN "team_ids" UUID[] NOT NULL DEFAULT ARRAY[]::UUID[];
