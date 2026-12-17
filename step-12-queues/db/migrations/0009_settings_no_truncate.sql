-- Row-level security doesn't apply to TRUNCATE, which would empty
-- company_settings for every company at once. Migration 0007 took that right
-- from every role on the tables that existed then; 0008 created a new table,
-- whose owner got TRUNCATE again by default. The data matrix caught it.
--
-- A new migration, not an edit of 0008: 0008 has already run on every tenant
-- database, and an edited migration stops the runner.
revoke truncate on public.company_settings from public, stockroom_connector, neondb_owner;
