-- Sales reports as MCP tasks (step 14). A report's report_id is also its
-- task id, and the sales_reports row is the task's source of truth.
--
-- 1. updated_at: a task answer carries lastUpdatedAt, so the row records when
--    it last changed. A trigger sets it on every update, so no query has to
--    remember to, and the connector needs no right to write it.
-- 2. Two more statuses, for step 14's instruction 4, added now so it needs no
--    second migration:
--      awaiting_input: the run waits for the starter to confirm a very large
--                      report (the task's input_required);
--      cancelled:      the starter or an admin cancelled the task; the run is
--                      terminated, and the reason says who and when.
--    A cancelled report, like a refused, expired or failed one, always has a reason.

alter table public.sales_reports add column updated_at timestamptz not null default now();
-- Existing rows: the best we know is when they were last decided, or created.
update public.sales_reports set updated_at = coalesce(decided_at, created_at);

create function public.sales_reports_touch() returns trigger
  language plpgsql
  set search_path = ''
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

create trigger sales_reports_touch
  before update on public.sales_reports
  for each row execute function public.sales_reports_touch();

alter table public.sales_reports drop constraint sales_reports_status_check;
alter table public.sales_reports add constraint sales_reports_status_check
  check (status in ('running', 'awaiting_input', 'awaiting_approval', 'published', 'rejected', 'refused', 'expired', 'failed', 'cancelled'));

-- Was: a reason exactly when refused, expired or failed. Now cancelled too.
alter table public.sales_reports drop constraint sales_reports_check;
alter table public.sales_reports add constraint sales_reports_reason_status_check
  check ((status in ('refused', 'expired', 'failed', 'cancelled')) = (reason is not null));
