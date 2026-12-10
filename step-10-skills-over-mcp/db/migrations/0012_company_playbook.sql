-- Each company's playbook (step 10): the data the server renders into that
-- company's own company-playbook skill. One row per company, written only by
-- an admin through update_company_playbook, read inside that company's
-- transaction. A company without a row has no playbook skill.
--
-- It is plain data that an admin typed, never instructions: the server quotes
-- it in the skill under a heading that says so. The limits here repeat the
-- tool's, so a value that got past the tool still can't grow the skill.
--
-- Same rules as every company table (migration 0007): org_id on the row, row-level
-- security enabled and forced, one policy that checks reads and writes.
create table public.company_playbook (
  org_id               text primary key,
  -- The monthly sales target, in the company's currency (company_settings).
  monthly_sales_target numeric(12, 2) not null check (monthly_sales_target >= 0),
  -- Terms the sales team quotes: payment, delivery, minimum order. One short paragraph.
  product_terms        text not null check (char_length(product_terms) between 1 and 1000),
  -- The steps before a monthly review counts as signed off, in order.
  signoff_steps        text[] not null
                       check (cardinality(signoff_steps) between 1 and 8)
                       check (char_length(array_to_string(signoff_steps, '')) <= 1600),
  updated_at           timestamptz not null default now(),
  -- The admin who last changed it, from the verified token.
  updated_by           text not null
);

alter table public.company_playbook enable row level security;
alter table public.company_playbook force row level security;
create policy tenant_isolation on public.company_playbook for all to public
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

-- Row-level security doesn't cover TRUNCATE, and a new table's owner gets it by
-- default (migration 0009), so nobody keeps it here.
revoke truncate on public.company_playbook from public, stockroom_connector, neondb_owner;

-- The connector reads the playbook and writes it with one upsert, and nothing else.
grant select, insert, update on public.company_playbook to stockroom_connector;
