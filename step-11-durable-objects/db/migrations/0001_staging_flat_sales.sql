-- 0001: the flat sales spreadsheet, loaded as it arrived.
--
-- This is the "before" picture. Stockroom's demo company kept a year of sales
-- (December 2025 to November 2026) in one spreadsheet: one row per order line,
-- with the customer's name, email and city and the product's name, category
-- and price copied onto every row. A few rows squeeze several products into
-- one cell. The next migrations normalize it; this table stays as it is, so
-- compare_designs can show what the flat design gets wrong.
--
-- It lives in its own schema, "staging", which is where raw imports go before
-- they are cleaned. The normalized tables will live in "public".

create schema staging;

create table staging.flat_sales (
  -- The company (tenant) that owns the row. Every business row carries one.
  org_id           text    not null,
  order_id         integer not null,
  -- The line's position inside its order: 1, 2, 3 ...
  line_no          integer not null,
  order_date       date    not null,
  -- Customer details, repeated on every line of every order they placed.
  customer_name    text    not null,
  customer_email   text    not null,
  customer_city    text    not null,
  -- Product details, repeated on every line that sold the product.
  -- These three are text, not numbers, because some cells hold a list such as
  -- "Basmati Rice 5kg, Sugar 1kg". That is exactly what 1NF will forbid.
  product_name     text    not null,
  product_category text    not null,
  quantity         text    not null,
  unit_price       text    not null,
  -- A row is one line of one order. Nothing in the spreadsheet identifies a
  -- customer or a product on its own: they only exist inside an order line.
  primary key (org_id, order_id, line_no)
);

-- The demo company's year of sales, generated with fixed arithmetic instead of
-- random numbers, so every database that runs this file gets the same rows.
with customers (customer_no, name, email, city, moved_to) as (
  values
    (1,  'Al-Noor General Store', 'orders@alnoor.example',       'Lahore',     'Islamabad'),
    (2,  'Madina Cash & Carry',   'buying@madina.example',       'Karachi',    null),
    (3,  'Green Valley Mart',     'purchase@greenvalley.example', 'Islamabad', null),
    (4,  'City Corner Store',     'owner@citycorner.example',    'Rawalpindi', null),
    (5,  'Khyber Wholesale',      'accounts@khyber.example',     'Peshawar',   null),
    (6,  'Sunrise Superstore',    'orders@sunrise.example',      'Faisalabad', null),
    (7,  'Indus Retail',          'buyer@indusretail.example',   'Hyderabad',  null),
    (8,  'Ravi Traders',          'ravi@ravitraders.example',    'Lahore',     null),
    (9,  'Quetta Fresh Mart',     'fresh@quettamart.example',    'Quetta',     null),
    (10, 'Multan Daily Needs',    'orders@dailyneeds.example',   'Multan',     null),
    (11, 'Seaside Grocers',       'hello@seaside.example',       'Karachi',    null)
),
products (product_no, name, category, price) as (
  values
    (1,  'Basmati Rice 5kg',     'Rice & Grains', 1450.00),
    (2,  'Sugar 1kg',            'Baking',         165.00),
    (3,  'Cooking Oil 5L',       'Oils & Ghee',   2650.00),
    (4,  'Desi Ghee 1kg',        'Oils & Ghee',   2400.00),
    (5,  'Black Tea 950g',       'Beverages',     1750.00),
    (6,  'Mango Juice 1L',       'Beverages',      320.00),
    (7,  'Chickpeas 1kg',        'Pulses',         420.00),
    (8,  'Red Lentils 1kg',      'Pulses',         390.00),
    (9,  'Wheat Flour 10kg',     'Rice & Grains', 1350.00),
    (10, 'Laundry Powder 1kg',   'Household',      560.00),
    (11, 'Dish Soap 500ml',      'Household',      280.00),
    (12, 'Biscuits Family Pack', 'Snacks',         240.00),
    (13, 'Salted Crisps 150g',   'Snacks',         150.00),
    (14, 'Iodized Salt 800g',    'Baking',          60.00)
),
-- 300 orders spread evenly over the year, each from one of the 11 customers,
-- with one to four lines.
orders as (
  select n                                    as order_id,
         date '2025-12-01' + ((n - 1) * 365 / 300) as order_date,
         ((n * 7) % 11) + 1                   as customer_no,
         (n % 4) + 1                          as line_count
  from generate_series(1, 300) as n
),
lines as (
  select o.order_id, o.order_date, o.customer_no, l as line_no,
         ((o.order_id * 5 + l * 3) % 14) + 1 as product_no,
         ((o.order_id + l) % 10) + 1          as quantity
  from orders o
  cross join lateral generate_series(1, o.line_count) as l
)
insert into staging.flat_sales
select 'org_demo',
       li.order_id,
       li.line_no,
       li.order_date,
       c.name,
       c.email,
       -- Al-Noor moved from Lahore to Islamabad on 1 May 2026, but whoever
       -- typed the orders kept copying the old city onto every third one.
       case
         when c.moved_to is not null and li.order_date >= date '2026-05-01' and li.order_id % 3 <> 0
           then c.moved_to
         else c.city
       end,
       p.name,
       p.category,
       li.quantity::text,
       -- Cooking oil went up on 1 June 2026. Orders before that keep the old price.
       to_char(
         case when p.product_no = 3 and li.order_date >= date '2026-06-01' then 2890.00 else p.price end,
         'FM999990.00'
       )
from lines li
join customers c on c.customer_no = li.customer_no
join products p on p.product_no = li.product_no;

-- Rows typed by hand, the messy way: several products in one cell.
insert into staging.flat_sales
  (org_id, order_id, line_no, order_date, customer_name, customer_email, customer_city,
   product_name, product_category, quantity, unit_price)
values
  ('org_demo', 301, 1, '2026-02-14', 'Madina Cash & Carry', 'buying@madina.example', 'Karachi',
   'Basmati Rice 5kg, Sugar 1kg', 'Rice & Grains, Baking', '4, 10', '1450.00, 165.00'),
  ('org_demo', 302, 1, '2026-04-03', 'Ravi Traders', 'ravi@ravitraders.example', 'Lahore',
   'Black Tea 950g, Mango Juice 1L, Biscuits Family Pack', 'Beverages, Beverages, Snacks', '2, 12, 6', '1750.00, 320.00, 240.00'),
  ('org_demo', 303, 1, '2026-07-21', 'Khyber Wholesale', 'accounts@khyber.example', 'Peshawar',
   'Red Lentils 1kg, Chickpeas 1kg', 'Pulses, Pulses', '20, 15', '390.00, 420.00'),
  ('org_demo', 304, 1, '2026-09-09', 'Seaside Grocers', 'hello@seaside.example', 'Karachi',
   'Dish Soap 500ml, Laundry Powder 1kg', 'Household, Household', '8, 5', '280.00, 560.00'),
  ('org_demo', 305, 1, '2026-11-17', 'Green Valley Mart', 'purchase@greenvalley.example', 'Islamabad',
   'Cooking Oil 5L, Desi Ghee 1kg', 'Oils & Ghee, Oils & Ghee', '3, 2', '2890.00, 2400.00'),

  -- Bismillah Traders ordered once, and saffron was sold once. These rows are
  -- the only place either one is recorded.
  ('org_demo', 306, 1, '2026-10-02', 'Bismillah Traders', 'bismillah@traders.example', 'Sialkot',
   'Saffron 1g', 'Spices', '5', '1200.00');
