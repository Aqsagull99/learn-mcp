-- Yearly sales reports (step 13). start_sales_report records one row here and
-- starts a run of the sales report Workflow, whose instance id is report_id.
-- The Workflow reads the year month by month, then saves the summary in this
-- row. The row, not the run, is the source of truth: Cloudflare keeps a
-- finished run's state for only 3 days on the Free plan, and the row is also
-- what makes every step safe to repeat (each write is guarded by the status).
--
-- Same rules as every company table (migrations 0007 and 0013): org_id on the
-- row and in every key, row-level security enabled and forced, one policy that
-- checks reads and writes.

create table public.sales_reports (
  org_id      text        not null check (length(org_id) between 1 and 64),
  -- Also the id of the Workflow instance that builds it.
  report_id   uuid        not null,
  -- The user who started it, from the verified token. The report is theirs:
  -- only they and the company's admins may see it.
  created_by  text        not null check (length(created_by) between 1 and 200),
  year        integer     not null check (year between 2000 and 2100),
  -- running: the Workflow is reading the year.
  -- awaiting_approval: the summary is saved, waiting for an admin's decision.
  -- published / rejected: an admin decided.
  -- refused: someone lost the right to it part-way (the reason says who and why).
  -- expired: no decision in time. failed: a step kept failing (the reason says which).
  status      text        not null default 'running'
              check (status in ('running', 'awaiting_approval', 'published', 'rejected', 'refused', 'expired', 'failed')),
  -- Progress for get_report_status: how many of the 12 months have been read.
  months_read integer     not null default 0 check (months_read between 0 and 12),
  -- The finished summary: totals by month, top products and customers (src/report-shapes.ts).
  -- Small by design: ids, names and numbers, never order rows.
  summary     jsonb       check (octet_length(summary::text) <= 20000),
  -- The admin who approved or rejected it.
  decided_by  text        check (length(decided_by) between 1 and 200),
  -- Why it was refused, expired or failed, in words the user can act on. Never a database error.
  reason      text        check (char_length(reason) <= 500),
  created_at  timestamptz not null default now(),
  decided_at  timestamptz,
  primary key (org_id, report_id),
  check ((status in ('refused', 'expired', 'failed')) = (reason is not null)),
  check (status not in ('awaiting_approval', 'published', 'rejected') or summary is not null),
  check ((status in ('published', 'rejected')) = (decided_by is not null and decided_at is not null))
);

-- get_report_status looks up a person's reports; admins look across the company by status.
create index sales_reports_created_by_idx on public.sales_reports (org_id, created_by, created_at desc);
create index sales_reports_status_idx on public.sales_reports (org_id, status);

alter table public.sales_reports enable row level security;
alter table public.sales_reports force row level security;
create policy tenant_isolation on public.sales_reports for all to public
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

-- Row-level security doesn't cover TRUNCATE, and a new table's owner gets it by
-- default (migration 0009), so nobody keeps it here.
revoke truncate on public.sales_reports from public, stockroom_connector, neondb_owner;

-- The connector starts reports, reads them, and moves them along. It can't
-- change who started a report, for which company or year, or delete one.
grant select, insert on public.sales_reports to stockroom_connector;
grant update (status, months_read, summary, decided_by, reason, decided_at) on public.sales_reports to stockroom_connector;
