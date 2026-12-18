import type { Client } from "pg";
import { asDedicatedOwnerFor, asOwnerFor } from "./test-env";

/**
 * A small, known set of sales for one company, so every answer can be worked
 * out by hand (the numbers in the comments). It goes into the run's own Neon
 * branch, next to the demo company's data from the migrations.
 *
 *   Order 1, 2026-01-10, Shop A (Lahore):  Green Tea 2 x 650 = 1300, Crisps 10 x 100 = 1000   total 2300
 *   Order 2, 2026-01-20, Shop B (Karachi): Black Tea 1 x 500 = 500                            total  500
 *   Order 3, 2026-02-05, Shop A (Lahore):  Green Tea 1 x 700 = 700,  Crisps  5 x 100 =  500   total 1200
 *   Cake is in the catalog but never sold. Revenue in all: 4000.
 *
 * The flat spreadsheet copy has the same sales, but order 3 is one row with
 * lists ("Green Tea, Crisps"), and it gives Shop A the city Islamabad.
 */
export async function seedSales(orgId: string, where: "shared" | "dedicated" = "shared"): Promise<void> {
  // As the owner, acting as this company (row-level security, migration 0007),
  // in the shared database or in the enterprise company's own database.
  const asOwner: (orgId: string, work: (client: Client) => Promise<void>) => Promise<void> =
    where === "shared" ? asOwnerFor : asDedicatedOwnerFor;
  await asOwner(orgId, async (client) => {
    await client.query(
      `insert into categories (org_id, category_id, name) values ($1, 1, 'Tea'), ($1, 2, 'Snacks')`,
      [orgId],
    );
    await client.query(
      `insert into customers (org_id, customer_id, name, email, city) values
         ($1, 1, 'Shop A', 'a@shop.example', 'Lahore'),
         ($1, 2, 'Shop B', 'b@shop.example', 'Karachi')`,
      [orgId],
    );
    await client.query(
      `insert into products (org_id, product_id, category_id, name, list_price) values
         ($1, 1, 1, 'Green Tea', 700), ($1, 2, 1, 'Black Tea', 500), ($1, 3, 2, 'Crisps', 100), ($1, 4, 2, 'Cake', 300)`,
      [orgId],
    );
    await client.query(
      `insert into orders (org_id, order_id, customer_id, order_date) values
         ($1, 1, 1, '2026-01-10'), ($1, 2, 2, '2026-01-20'), ($1, 3, 1, '2026-02-05')`,
      [orgId],
    );
    await client.query(
      `insert into order_items (org_id, order_id, line_no, product_id, quantity, unit_price) values
         ($1, 1, 1, 1, 2, 650), ($1, 1, 2, 3, 10, 100),
         ($1, 2, 1, 2, 1, 500),
         ($1, 3, 1, 1, 1, 700), ($1, 3, 2, 3, 5, 100)`,
      [orgId],
    );
    await client.query(
      `insert into staging.flat_sales values
         ($1, 1, 1, '2026-01-10', 'Shop A', 'a@shop.example', 'Lahore',    'Green Tea', 'Tea', '2', '650.00'),
         ($1, 1, 2, '2026-01-10', 'Shop A', 'a@shop.example', 'Lahore',    'Crisps', 'Snacks', '10', '100.00'),
         ($1, 2, 1, '2026-01-20', 'Shop B', 'b@shop.example', 'Karachi',   'Black Tea', 'Tea', '1', '500.00'),
         ($1, 3, 1, '2026-02-05', 'Shop A', 'a@shop.example', 'Islamabad', 'Green Tea, Crisps', 'Tea, Snacks', '1, 5', '700.00, 100.00')`,
      [orgId],
    );
  });
}
