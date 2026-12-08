// Copies the demo company's sales (org_demo) into your own company, so your
// signed-in account sees data when Claude or ChatGPT calls the tools.
//
// Usage:
//   npm run db:seed-mine -- <yourOrgId>                    into the dev branch (.secrets.db-dev)
//   npm run db:seed-mine -- <yourOrgId> .secrets.db-prod   into the production branch
//
// It runs as the owner role (OWNER_DATABASE_URL), because the Worker's
// connector role may only add orders, not customers or products.
//
// Find your company id with the who_am_i tool once you are signed in to this
// step's server. The id is typed here by you, on your machine. No MCP tool
// ever takes a company id as input.
//
// It is safe to run twice: rows that are already there are skipped.

import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import pg from "pg";

const DEMO = "org_demo";
const [orgId, envFile = ".secrets.db-dev"] = process.argv.slice(2);

if (!orgId || !/^[A-Za-z0-9_-]{6,64}$/.test(orgId) || orgId === DEMO) {
  console.error("Give your company id (from who_am_i), for example: npm run db:seed-mine -- AbC123xyz");
  process.exit(1);
}
if (!existsSync(envFile)) {
  console.error(`${envFile} not found.`);
  process.exit(1);
}
const connectionString = parseEnv(readFileSync(envFile, "utf8")).OWNER_DATABASE_URL;
if (!connectionString) {
  console.error(`OWNER_DATABASE_URL is missing in ${envFile}.`);
  process.exit(1);
}

// Parents before children, so every foreign key finds its row. Each statement
// copies the demo rows with only org_id changed; the ids stay the same, which
// is fine because every key includes the company.
const COPIES = [
  ["categories", "insert into public.categories (org_id, category_id, name) select $1, category_id, name from public.categories where org_id = $2 on conflict do nothing"],
  ["customers", "insert into public.customers (org_id, customer_id, name, email, city) select $1, customer_id, name, email, city from public.customers where org_id = $2 on conflict do nothing"],
  ["products", "insert into public.products (org_id, product_id, category_id, name, list_price) select $1, product_id, category_id, name, list_price from public.products where org_id = $2 on conflict do nothing"],
  ["orders", "insert into public.orders (org_id, order_id, customer_id, order_date) select $1, order_id, customer_id, order_date from public.orders where org_id = $2 on conflict do nothing"],
  ["order_items", "insert into public.order_items (org_id, order_id, line_no, product_id, quantity, unit_price) select $1, order_id, line_no, product_id, quantity, unit_price from public.order_items where org_id = $2 on conflict do nothing"],
  // The flat spreadsheet too, so compare_designs can show your company the anomalies.
  ["staging.flat_sales", "insert into staging.flat_sales select $1, order_id, line_no, order_date, customer_name, customer_email, customer_city, product_name, product_category, quantity, unit_price from staging.flat_sales where org_id = $2 on conflict do nothing"],
];

const client = new pg.Client({ connectionString, connectionTimeoutMillis: 10_000 });
client.on("error", (error) => console.error(`Database connection error: ${error.message}`));
await client.connect();

try {
  // All or nothing: a failure halfway leaves your company exactly as it was.
  await client.query("begin");
  for (const [table, sql] of COPIES) {
    const { rowCount } = await client.query(sql, [orgId, DEMO]);
    console.log(`${table}: ${rowCount} row(s) copied`);
  }
  await client.query("commit");
  console.log(`Done. Company ${orgId} now has the demo sales.`);
} catch (error) {
  await client.query("rollback").catch(() => {});
  console.error(`Nothing was copied: ${error.message}`);
  process.exitCode = 1;
} finally {
  await client.end().catch(() => {});
}
