-- Row-level security on every table that holds company rows (book lessons 19.8
-- and 19.9). The tools already filter by org_id; this makes Postgres filter too,
-- so one forgotten WHERE can't show one company another's rows.
--
-- For each table:
--   ENABLE  turns the policies on.
--   FORCE   applies them to the table's owner as well. (On Neon the owner role,
--           neondb_owner, also has BYPASSRLS, which skips policies even when
--           forced. So the Worker never uses it, and the seed scripts set the
--           company anyway, as if they were bound by the policy.)
--   One policy, for every role (TO PUBLIC), for every command:
--     USING       which existing rows a statement may see, update or delete;
--     WITH CHECK  which rows it may write.
--   current_setting('app.tenant_id', true) is null (or '') when no company was
--   set, so nothing matches: a query without a company sees no rows and can
--   write none. It fails closed.
--
-- The company is set per transaction by forTenant() in src/tenant.ts with
-- set_config('app.tenant_id', $1, true). The "true" makes it end with the
-- transaction, so a pooled connection never carries one company into the next
-- request (lesson 19.9).

do $$
declare
  t text;
begin
  foreach t in array array[
    -- The normalized business tables the tools use.
    'public.customers', 'public.categories', 'public.products', 'public.orders', 'public.order_items',
    -- The spreadsheet and its normalization steps (step 5). They hold company rows too.
    'staging.flat_sales', 'staging.sales_1nf', 'staging.orders_2nf', 'staging.products_2nf', 'staging.order_lines_2nf'
  ] loop
    execute format('alter table %s enable row level security', t);
    execute format('alter table %s force row level security', t);
    execute format(
      'create policy tenant_isolation on %s for all to public
         using (org_id = current_setting(''app.tenant_id'', true))
         with check (org_id = current_setting(''app.tenant_id'', true))',
      t
    );
  end loop;
end
$$;

-- Row-level security doesn't apply to TRUNCATE, which empties a table for every
-- company at once. No role keeps that right on these tables, not even the owner.
revoke truncate on all tables in schema public, staging from public, stockroom_connector, neondb_owner;

-- A SECURITY DEFINER function runs with its owner's rights, so it could read
-- past the policies for whoever calls it. There are none today; this also stops
-- any function created later in these schemas from being callable by everyone
-- by default. (test/data-matrix.test.ts checks the connector can reach none.)
revoke execute on all functions in schema public, staging from public;
alter default privileges in schema public, staging revoke execute on functions from public;
