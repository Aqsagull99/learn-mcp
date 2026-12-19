-- Reports over a range of months (step 14, instruction 4). Until now a report
-- covered one calendar year. Now it covers from_month for months_total months
-- (1 to 24), so a report can run over more than a year, which is when it asks
-- the person who started it to confirm the size first.
--
-- year stays: it is the first month's year, so every step 13 query and check
-- that uses it still holds. A step 13 report is from_month = January of its
-- year, for 12 months.

alter table public.sales_reports add column from_month date;
alter table public.sales_reports add column months_total integer not null default 12;
update public.sales_reports set from_month = make_date(year, 1, 1) where from_month is null;
alter table public.sales_reports alter column from_month set not null;

alter table public.sales_reports add constraint sales_reports_from_month_check
  check (from_month = date_trunc('month', from_month)::date and extract(year from from_month) = year);
alter table public.sales_reports add constraint sales_reports_months_total_check
  check (months_total between 1 and 24);

-- Progress was "0 to 12 months". Now it is 0 up to the report's own length.
alter table public.sales_reports drop constraint sales_reports_months_read_check;
alter table public.sales_reports add constraint sales_reports_months_read_check
  check (months_read between 0 and months_total);

-- Who confirmed (or declined) a large report's size, and when: the starter, as
-- the run read them from the answer it was sent. Null for a report that didn't ask.
alter table public.sales_reports add column confirmed_by text check (length(confirmed_by) between 1 and 200);
alter table public.sales_reports add column confirmed_at timestamptz;
alter table public.sales_reports add constraint sales_reports_confirmed_check
  check ((confirmed_by is null) = (confirmed_at is null));

-- The connector may record the confirmation; it still can't change who started
-- a report, for which company, or its range.
grant update (confirmed_by, confirmed_at) on public.sales_reports to stockroom_connector;
