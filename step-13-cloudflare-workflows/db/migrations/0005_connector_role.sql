-- The connector role: the only database role the Worker uses (through Hyperdrive).
--
-- Why a migration and not the Neon console: a role made in the console, API or
-- default CLI joins neon_superuser, which has BYPASSRLS, so every row-level
-- security policy (prompt 6) would be skipped. A role made with CREATE ROLE in
-- SQL joins nothing and starts with no rights, so we grant only what the
-- tools need. test/roles.test.ts fails if it ever gets BYPASSRLS.
--
-- The migration sets no password, because this file is committed. Run
-- "npm run db:connector-password" on each branch to set one (roles and their
-- passwords belong to a branch).
--
-- The owner role (neondb_owner) keeps running migrations and seed scripts.

-- Every attribute spelled out, though "no" is already the default for each.
-- Neon's owner role may create a role like this but not ALTER these
-- attributes later, so a role that already exists is checked, not changed:
-- one with any power it shouldn't have stops the migration.
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'stockroom_connector') then
    create role stockroom_connector
      login nosuperuser nobypassrls nocreatedb nocreaterole noreplication noinherit
      connection limit 50;
  end if;
  if exists (
    select 1 from pg_roles
    where rolname = 'stockroom_connector'
      and (rolsuper or rolbypassrls or rolcreatedb or rolcreaterole or rolreplication)
  ) then
    raise exception 'stockroom_connector already exists with powers it must not have (superuser, BYPASSRLS, CREATEDB, CREATEROLE or REPLICATION). Drop it and run the migrations again.';
  end if;
  -- Nor may it inherit rights from a group such as neon_superuser.
  if exists (
    select 1 from pg_auth_members m join pg_roles r on r.oid = m.member
    where r.rolname = 'stockroom_connector'
  ) then
    raise exception 'stockroom_connector is a member of another role. Remove that membership and run the migrations again.';
  end if;
end
$$;

-- No schema rights beyond "look inside": it can't create or alter tables.
grant usage on schema public, staging to stockroom_connector;

-- Reads: the five business tables, and the flat spreadsheet compare_designs uses.
grant select on public.customers, public.categories, public.products, public.orders, public.order_items
  to stockroom_connector;
grant select on staging.flat_sales to stockroom_connector;

-- Writes: create_order (prompt 5) adds orders and their lines, nothing else.
-- No UPDATE, DELETE or TRUNCATE anywhere, and nothing on schema_migrations or
-- the other staging tables.
grant insert on public.orders, public.order_items to stockroom_connector;
