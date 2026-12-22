ALTER TABLE "cycles"
  ADD COLUMN "carried_issue_ids" UUID[] NOT NULL DEFAULT ARRAY[]::UUID[],
  ADD COLUMN "completion_snapshot" JSONB;

-- Issues left behind in an archived workflow state show no status on clients
-- that never received the state. Re-announce those states (still archived) so
-- caches that are already warm can name them.
INSERT INTO "sync_actions" ("organization_id", "action", "model_name", "model_id", "data")
SELECT t."organization_id", 'A', 'WorkflowState', ws."id", jsonb_build_object(
  'archivedAt', to_char(ws."archived_at" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'color', ws."color",
  'createdAt', to_char(ws."created_at" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'description', ws."description",
  'id', ws."id",
  'name', ws."name",
  'position', ws."position",
  'teamId', ws."team_id",
  'type', ws."type",
  'updatedAt', to_char(ws."updated_at" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
)
FROM "workflow_states" ws
JOIN "teams" t ON t."id" = ws."team_id"
WHERE ws."archived_at" IS NOT NULL
  AND t."archived_at" IS NULL
  AND EXISTS (
    SELECT 1 FROM "issues" i
    WHERE i."state_id" = ws."id" AND i."archived_at" IS NULL AND NOT i."trashed"
  );
