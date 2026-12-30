-- API-key authentication looks its row up by token_hash on every request, and
-- the refresh / magic-link partial indexes exclude `api_key`.
--
-- The same index is created by `00000000000001_custom_constraints_and_triggers`
-- for a fresh database. A database that applied that migration before the
-- index was added there never re-runs it, so this forward migration brings it
-- level. IF NOT EXISTS makes it a no-op on a fresh database.
CREATE UNIQUE INDEX IF NOT EXISTS "auth_tokens_token_hash_api_key_key"
  ON "auth_tokens"("token_hash")
  WHERE "type" = 'api_key';
