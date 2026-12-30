-- Who recorded each order. create_order fills it with the signed-in user's id
-- from the verified token, so every new order can be traced to a person.
-- Orders loaded from the old spreadsheet have no recorder, so the column
-- allows null. The connector role's INSERT grant on orders (0005) is for the
-- whole table, so it covers this new column too.
alter table public.orders add column created_by text;

comment on column public.orders.created_by is
  'The user id (from the sign-in token) who recorded the order through create_order; null for imported orders.';
