-- Background order imports (step 12). bulk_import_orders records one row in
-- imports and hands the orders to a queue; the queue's consumer writes each
-- order and records every CSV row's outcome in import_rows.
--
-- import_rows is also the idempotency ledger: its key is (company, import,
-- row). The consumer saves an order and its ledger rows in one transaction,
-- so a queue message delivered twice finds its rows already there and writes
-- nothing the second time (Queues deliver at least once).
--
-- Same rules as every company table (migration 0007): org_id on the row and in
-- every key, row-level security enabled and forced, one policy that checks
-- reads and writes.

create table public.imports (
  org_id         text        not null check (length(org_id) between 1 and 64),
  import_id      uuid        not null,
  -- The user who started it, from the verified token. get_import_status shows
  -- each person only their own imports, and the consumer re-checks this user's
  -- membership and role before every batch.
  created_by     text        not null check (length(created_by) between 1 and 200),
  -- Every data row of the CSV (the tool's limit is 1,000), and the orders sent to the queue.
  total_rows     integer     not null check (total_rows between 1 and 1000),
  total_orders   integer     not null check (total_orders between 0 and 1000),
  -- queued: the rows are on their way. refused: stopped, with the reason; later
  -- batches write nothing. "Finished" isn't stored: an import is finished when
  -- every row has an outcome in import_rows.
  status         text        not null default 'queued' check (status in ('queued', 'refused')),
  refused_reason text        check (char_length(refused_reason) <= 500),
  created_at     timestamptz not null default now(),
  primary key (org_id, import_id),
  check ((status = 'refused') = (refused_reason is not null))
);

-- get_import_status looks up a person's latest import.
create index imports_created_by_idx on public.imports (org_id, created_by, created_at desc);

create table public.import_rows (
  org_id       text        not null check (length(org_id) between 1 and 64),
  import_id    uuid        not null,
  -- The row's number as a spreadsheet shows it: the header is row 1, so data starts at 2.
  row_no       integer     not null check (row_no between 2 and 1001),
  order_ref    text        check (char_length(order_ref) <= 100),
  outcome      text        not null check (outcome in ('imported', 'failed')),
  -- The order this row became part of, when it was imported.
  order_id     integer,
  -- Why a row failed, in words the user can act on. Never a database error.
  reason       text        check (char_length(reason) <= 300),
  processed_at timestamptz not null default now(),
  primary key (org_id, import_id, row_no),
  foreign key (org_id, import_id) references public.imports (org_id, import_id),
  foreign key (org_id, order_id) references public.orders (org_id, order_id),
  check ((outcome = 'imported') = (order_id is not null)),
  check ((outcome = 'failed') = (reason is not null))
);

-- Which rows of an import made which order (the consumer's duplicate check, and status counts).
create index import_rows_order_idx on public.import_rows (org_id, order_id);

do $$
declare
  t text;
begin
  foreach t in array array['public.imports', 'public.import_rows'] loop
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

-- Row-level security doesn't cover TRUNCATE, and a new table's owner gets it by
-- default (migration 0009), so nobody keeps it here.
revoke truncate on public.imports, public.import_rows from public, stockroom_connector, neondb_owner;

-- The connector starts imports and reads them, and may change only an import's
-- status (to refuse it). Ledger rows are written once and never changed or
-- deleted. No DELETE anywhere.
grant select, insert on public.imports, public.import_rows to stockroom_connector;
grant update (status, refused_reason) on public.imports to stockroom_connector;
