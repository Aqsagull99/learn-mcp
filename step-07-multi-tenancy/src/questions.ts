/**
 * The ten business questions answer_business_question can run, and the three
 * comparisons compare_designs can run.
 *
 * Every query here is fixed SQL that we wrote and reviewed. The model picks a
 * question by name and may pass a few checked values (dates, a limit), which
 * go in as parameters ($1, $2 ...), never into the SQL text. It can never send
 * SQL of its own.
 *
 * $1 is always the caller's company (org_id), taken from the tenant context (src/tenant.ts).
 * Every table in every query is filtered by it, so a question can only ever
 * see the caller's own company.
 */

/** Values every question receives, in this order: $1 org_id, $2 from, $3 to, $4 limit. */
export interface QuestionParams {
  orgId: string;
  from: string | null;
  to: string | null;
  limit: number;
}

interface Question {
  title: string;
  /** For the tool description, so the model knows when to pick it. */
  description: string;
  sql: string;
}

// The date filter every question shares (and list_orders too). A missing date means "no limit on that side".
export const IN_RANGE = "($2::date is null or o.order_date >= $2::date) and ($3::date is null or o.order_date <= $3::date)";

export const QUESTIONS = {
  monthly_revenue: {
    title: "Revenue by month",
    description: "revenue and number of orders for each month",
    sql: `
      select to_char(o.order_date, 'YYYY-MM') as month,
             count(distinct o.order_id)::int as orders,
             round(sum(oi.quantity * oi.unit_price), 2)::float8 as revenue
      from orders o
      join order_items oi on oi.org_id = o.org_id and oi.order_id = o.order_id
      where o.org_id = $1 and ${IN_RANGE}
      group by 1
      order by 1`,
  },
  top_products: {
    title: "Top products by revenue",
    description: "the best-selling products, with units sold and revenue",
    sql: `
      select p.name as product,
             c.name as category,
             sum(oi.quantity)::int as units_sold,
             round(sum(oi.quantity * oi.unit_price), 2)::float8 as revenue
      from order_items oi
      join orders o     on o.org_id = oi.org_id and o.order_id = oi.order_id
      join products p   on p.org_id = oi.org_id and p.product_id = oi.product_id
      join categories c on c.org_id = p.org_id and c.category_id = p.category_id
      where oi.org_id = $1 and ${IN_RANGE}
      group by p.name, c.name
      order by revenue desc, product
      limit $4`,
  },
  best_customers: {
    title: "Best customers by revenue",
    description: "the customers who spent the most, with their order count and city",
    sql: `
      select cu.name as customer,
             cu.city,
             count(distinct o.order_id)::int as orders,
             round(sum(oi.quantity * oi.unit_price), 2)::float8 as revenue
      from orders o
      join customers cu  on cu.org_id = o.org_id and cu.customer_id = o.customer_id
      join order_items oi on oi.org_id = o.org_id and oi.order_id = o.order_id
      where o.org_id = $1 and ${IN_RANGE}
      group by cu.name, cu.city
      order by revenue desc, customer
      limit $4`,
  },
  revenue_by_category: {
    title: "Revenue by product category",
    description: "revenue and units sold for each product category",
    sql: `
      select c.name as category,
             sum(oi.quantity)::int as units_sold,
             round(sum(oi.quantity * oi.unit_price), 2)::float8 as revenue
      from order_items oi
      join orders o     on o.org_id = oi.org_id and o.order_id = oi.order_id
      join products p   on p.org_id = oi.org_id and p.product_id = oi.product_id
      join categories c on c.org_id = p.org_id and c.category_id = p.category_id
      where oi.org_id = $1 and ${IN_RANGE}
      group by c.name
      order by revenue desc, category`,
  },
  revenue_by_city: {
    title: "Revenue by customer city",
    description: "revenue and number of customers for each city the customers are in",
    sql: `
      select cu.city,
             count(distinct cu.customer_id)::int as customers,
             round(sum(oi.quantity * oi.unit_price), 2)::float8 as revenue
      from orders o
      join customers cu  on cu.org_id = o.org_id and cu.customer_id = o.customer_id
      join order_items oi on oi.org_id = o.org_id and oi.order_id = o.order_id
      where o.org_id = $1 and ${IN_RANGE}
      group by cu.city
      order by revenue desc, city`,
  },
  average_order_value: {
    title: "Average order value",
    description: "the number of orders, total revenue and the average value of one order",
    sql: `
      select count(*)::int as orders,
             coalesce(round(sum(total), 2), 0)::float8 as revenue,
             coalesce(round(avg(total), 2), 0)::float8 as average_order_value
      from (
        select sum(oi.quantity * oi.unit_price) as total
        from orders o
        join order_items oi on oi.org_id = o.org_id and oi.order_id = o.order_id
        where o.org_id = $1 and ${IN_RANGE}
        group by o.order_id
      ) as order_totals`,
  },
  largest_orders: {
    title: "Largest orders",
    description: "the biggest single orders, with their customer, date and total",
    sql: `
      select o.order_id,
             o.order_date::text as order_date,
             cu.name as customer,
             count(*)::int as lines,
             round(sum(oi.quantity * oi.unit_price), 2)::float8 as total
      from orders o
      join customers cu  on cu.org_id = o.org_id and cu.customer_id = o.customer_id
      join order_items oi on oi.org_id = o.org_id and oi.order_id = o.order_id
      where o.org_id = $1 and ${IN_RANGE}
      group by o.order_id, o.order_date, cu.name
      order by total desc, o.order_id
      limit $4`,
  },
  inactive_customers: {
    title: "Customers who stopped ordering",
    description:
      "customers whose last order is more than 90 days before the 'to' date (or before today if no 'to' date is given)",
    sql: `
      select cu.name as customer,
             cu.city,
             max(o.order_date)::text as last_order,
             (coalesce($3::date, current_date) - max(o.order_date))::int as days_since
      from customers cu
      join orders o on o.org_id = cu.org_id and o.customer_id = cu.customer_id
      where cu.org_id = $1 and ($2::date is null or o.order_date >= $2::date)
        and o.order_date <= coalesce($3::date, current_date)
      group by cu.name, cu.city
      having coalesce($3::date, current_date) - max(o.order_date) > 90
      order by days_since desc, customer
      limit $4`,
  },
  price_changes: {
    title: "Products sold at more than one price",
    description:
      "products whose sale price changed, with the lowest and highest price paid and today's list price " +
      "(each order keeps the price it was sold at)",
    sql: `
      select p.name as product,
             min(oi.unit_price)::float8 as lowest_price_paid,
             max(oi.unit_price)::float8 as highest_price_paid,
             p.list_price::float8 as list_price_today
      from order_items oi
      join orders o   on o.org_id = oi.org_id and o.order_id = oi.order_id
      join products p on p.org_id = oi.org_id and p.product_id = oi.product_id
      where oi.org_id = $1 and ${IN_RANGE}
      group by p.name, p.list_price
      having min(oi.unit_price) <> max(oi.unit_price)
      order by product`,
  },
  products_never_sold: {
    title: "Products with no sales",
    description: "products in the catalog that were not sold in the period",
    sql: `
      select p.name as product,
             c.name as category,
             p.list_price::float8 as list_price
      from products p
      join categories c on c.org_id = p.org_id and c.category_id = p.category_id
      where p.org_id = $1
        and not exists (
          select 1
          from order_items oi
          join orders o on o.org_id = oi.org_id and o.order_id = oi.order_id
          where oi.org_id = p.org_id and oi.product_id = p.product_id and ${IN_RANGE}
        )
      order by product`,
  },
} satisfies Record<string, Question>;

export type QuestionName = keyof typeof QUESTIONS;
export const QUESTION_NAMES = Object.keys(QUESTIONS) as [QuestionName, ...QuestionName[]];

/**
 * The comparisons compare_designs runs. Each one asks the same thing of the
 * flat spreadsheet (staging.flat_sales) and of the normalized tables, with
 * the query a person would naturally write for each design. $1 is the company.
 */
export const COMPARISONS = {
  total_revenue: {
    title: "Total revenue",
    explanation:
      "In the flat table, a cell such as '1, 5' can't be multiplied, so rows that list several products " +
      "drop out of the total. The normalized order_items table has one product per row, so every sale counts.",
    flatSql: `
      select count(*) filter (where quantity !~ '^[0-9]+$')::int as rows_skipped,
             coalesce(round(sum(quantity::int * unit_price::numeric)
                            filter (where quantity ~ '^[0-9]+$' and unit_price ~ '^[0-9]+(\\.[0-9]+)?$'), 2), 0)::float8 as revenue
      from staging.flat_sales
      where org_id = $1`,
    normalizedSql: `
      select coalesce(round(sum(quantity * unit_price), 2), 0)::float8 as revenue
      from order_items
      where org_id = $1`,
  },
  units_by_product: {
    title: "Units sold per product",
    explanation:
      "Looking a product up by name in the flat table misses every sale hidden inside a list cell " +
      "('Green Tea, Crisps'). In the normalized design each sale is its own order_items row.",
    flatSql: `
      select product_name as product, sum(quantity::int)::int as units
      from staging.flat_sales
      where org_id = $1 and quantity ~ '^[0-9]+$'
      group by product_name
      order by product_name`,
    normalizedSql: `
      select p.name as product, sum(oi.quantity)::int as units
      from order_items oi
      join products p on p.org_id = oi.org_id and p.product_id = oi.product_id
      where oi.org_id = $1
      group by p.name
      order by p.name`,
  },
  customer_cities: {
    title: "Each customer's city",
    explanation:
      "The flat table copies the city onto every order line, so when a customer moves, old and new rows " +
      "disagree (an update anomaly). The normalized customers table stores the city once.",
    flatSql: `
      select customer_name as customer,
             string_agg(distinct customer_city, ', ' order by customer_city) as cities,
             count(distinct customer_city)::int as city_count
      from staging.flat_sales
      where org_id = $1
      group by customer_name
      order by customer_name`,
    normalizedSql: `
      select name as customer, city as cities, 1 as city_count
      from customers
      where org_id = $1
      order by name`,
  },
} as const;

export type ComparisonName = keyof typeof COMPARISONS;
export const COMPARISON_NAMES = Object.keys(COMPARISONS) as [ComparisonName, ...ComparisonName[]];
