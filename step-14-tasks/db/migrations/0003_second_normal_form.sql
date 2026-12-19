-- 0003: second normal form (2NF).
--
-- The rule: in a table with a composite key, every other column depends on
-- the whole key, not on part of it.
--
-- What breaks it in staging.sales_1nf, whose key is (org_id, order_id, product_name):
-- - order_date, customer_name, customer_email and customer_city depend on the
--   order alone (org_id, order_id). They repeat on every line of the order.
-- - product_category depends on the product alone (org_id, product_name). It
--   repeats on every line that sold the product.
-- - quantity and unit_price depend on the whole key: how many of this product
--   this order bought, and at what price. They stay on the line.
--
-- The fix: split by what each column depends on. Orders get one row each,
-- products get one row each, and the lines keep only what needs the whole key.

-- One row per order. If one order's lines disagreed about its date or
-- customer, "select distinct" would give two rows and the primary key would stop the migration.
create table staging.orders_2nf (
  org_id         text    not null,
  order_id       integer not null,
  order_date     date    not null,
  customer_name  text    not null,
  customer_email text    not null,
  customer_city  text    not null,
  primary key (org_id, order_id)
);

insert into staging.orders_2nf
select distinct org_id, order_id, order_date, customer_name, customer_email, customer_city
from staging.sales_1nf;

-- One row per product, with its category and its list price.
create table staging.products_2nf (
  org_id           text          not null,
  product_name     text          not null,
  product_category text          not null,
  list_price       numeric(10,2) not null,
  primary key (org_id, product_name)
);

-- A product must have one category; two would mean the data needs fixing first.
do $$
declare
  bad text;
begin
  select string_agg(product_name, ', ') into bad
  from (
    select product_name from staging.sales_1nf
    group by org_id, product_name having count(distinct product_category) > 1
  ) as conflicting;
  if bad is not null then
    raise exception 'Products % have more than one category', bad;
  end if;
end $$;

-- The list price is the price on the product's most recent sale. Older sales
-- keep the price they were sold at, on their own lines (see unit_price below).
insert into staging.products_2nf
select distinct on (org_id, product_name)
       org_id, product_name, product_category, unit_price
from staging.sales_1nf
order by org_id, product_name, order_date desc, order_id desc;

-- One row per product on an order. unit_price stays here: it is the price this
-- order paid, which depends on the order and the product together.
create table staging.order_lines_2nf (
  org_id       text          not null,
  order_id     integer       not null,
  product_name text          not null,
  line_no      integer       not null,
  quantity     integer       not null,
  unit_price   numeric(10,2) not null,
  primary key (org_id, order_id, product_name),
  foreign key (org_id, order_id) references staging.orders_2nf (org_id, order_id),
  foreign key (org_id, product_name) references staging.products_2nf (org_id, product_name)
);

insert into staging.order_lines_2nf
select org_id, order_id, product_name, line_no, quantity, unit_price
from staging.sales_1nf;
