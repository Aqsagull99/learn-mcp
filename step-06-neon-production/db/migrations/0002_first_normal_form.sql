-- 0002: first normal form (1NF).
--
-- The rule: every cell holds one value, and there are no repeating groups.
--
-- What breaks it in staging.flat_sales: five rows hold lists in
-- product_name, product_category, quantity and unit_price, such as
-- "Basmati Rice 5kg, Sugar 1kg" with quantity "4, 10". You can't sum a
-- quantity of "4, 10" or find every sale of sugar with "=".
--
-- The fix: one row per product sold, and real number types for quantity and
-- price now that each cell holds one value. The key becomes
-- (org_id, order_id, product_name): within one company, an order sells each
-- product at most once.

create table staging.sales_1nf (
  org_id           text          not null,
  order_id         integer       not null,
  line_no          integer       not null,
  order_date       date          not null,
  customer_name    text          not null,
  customer_email   text          not null,
  customer_city    text          not null,
  product_name     text          not null,
  product_category text          not null,
  quantity         integer       not null,
  unit_price       numeric(10,2) not null,
  primary key (org_id, order_id, product_name),
  unique (org_id, order_id, line_no)
);

-- Stop if a row's lists don't line up (three products but two prices, say):
-- splitting it would pair a product with the wrong price.
do $$
declare
  bad text;
begin
  select string_agg(order_id::text, ', ' order by order_id) into bad
  from staging.flat_sales
  where cardinality(string_to_array(product_name, ',')) <> cardinality(string_to_array(product_category, ','))
     or cardinality(string_to_array(product_name, ',')) <> cardinality(string_to_array(quantity, ','))
     or cardinality(string_to_array(product_name, ',')) <> cardinality(string_to_array(unit_price, ','));
  if bad is not null then
    raise exception 'Orders % have lists of different lengths in one row; fix the import first', bad;
  end if;
end $$;

-- unnest() over the four lists walks them side by side: item 1 of each, then
-- item 2 of each, and so on. "with ordinality" numbers the items, which gives
-- each product its own line number. A row with one product gives one item.
insert into staging.sales_1nf
select f.org_id,
       f.order_id,
       f.line_no + item.position - 1,
       f.order_date,
       f.customer_name,
       f.customer_email,
       f.customer_city,
       trim(item.product_name),
       trim(item.product_category),
       trim(item.quantity)::integer,
       trim(item.unit_price)::numeric(10,2)
from staging.flat_sales f
cross join lateral unnest(
  string_to_array(f.product_name, ','),
  string_to_array(f.product_category, ','),
  string_to_array(f.quantity, ','),
  string_to_array(f.unit_price, ',')
) with ordinality as item(product_name, product_category, quantity, unit_price, position);
