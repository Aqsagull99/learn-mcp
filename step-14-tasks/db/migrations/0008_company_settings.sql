-- Each company's own settings (book lesson 19.11): one row per company, read
-- inside that company's transaction. There is no shared default: a company
-- without a row has no settings yet, and the tools say so instead of guessing.
--
-- Same rules as every company table (migration 0007): org_id on the row, row-level
-- security enabled and forced, one policy that checks reads and writes.
create table public.company_settings (
  org_id                  text primary key,
  -- An ISO 4217 code, such as PKR or USD.
  currency                text not null check (currency ~ '^[A-Z]{3}$'),
  -- The month the company's financial year starts, 1 (January) to 12.
  fiscal_year_start_month smallint not null check (fiscal_year_start_month between 1 and 12),
  -- Orders at or above this amount count as large sales.
  sales_threshold         numeric(12, 2) not null check (sales_threshold >= 0),
  updated_at              timestamptz not null default now(),
  -- The user who last changed them, from the verified token.
  updated_by              text not null
);

alter table public.company_settings enable row level security;
alter table public.company_settings force row level security;
create policy tenant_isolation on public.company_settings for all to public
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

-- The connector reads settings and writes them with one upsert
-- (INSERT ... ON CONFLICT DO UPDATE), so it needs SELECT, INSERT and UPDATE
-- here, and still nothing else: no DELETE, no TRUNCATE.
grant select, insert, update on public.company_settings to stockroom_connector;
