// Copies the demo company's sales (org_demo) into your own company, so your
// signed-in account sees data when Claude or ChatGPT calls the tools.
//
// Usage:
//   npm run db:seed-mine -- <yourOrgId>                    into the dev branch (.secrets.db-dev)
//   npm run db:seed-mine -- <yourOrgId> .secrets.db-prod   into the production branch
//   npm run db:seed-mine -- <orgId> .secrets.db-prod ACME  into a dedicated (enterprise) database
//
// It runs as the owner role (OWNER_DATABASE_URL, or OWNER_DATABASE_URL_<NAME>
// for a dedicated database), because the Worker's connector role may only add
// orders, not customers or products. The demo company is copied inside the
// same database, so every tenant database holds the org_demo rows (migrations
// put them there).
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
const [orgId, envFile = ".secrets.db-dev", databaseName] = process.argv.slice(2);

if (!orgId || !/^[A-Za-z0-9_-]{6,64}$/.test(orgId) || orgId === DEMO) {
  console.error("Give your company id (from who_am_i), for example: npm run db:seed-mine -- AbC123xyz");
  process.exit(1);
}
if (!existsSync(envFile)) {
  console.error(`${envFile} not found.`);
  process.exit(1);
}
if (databaseName !== undefined && !/^[A-Z0-9_]+$/.test(databaseName)) {
  console.error("The database name is the suffix of OWNER_DATABASE_URL_<NAME>, for example ACME.");
  process.exit(1);
}
const variable = databaseName ? `OWNER_DATABASE_URL_${databaseName}` : "OWNER_DATABASE_URL";
const connectionString = parseEnv(readFileSync(envFile, "utf8"))[variable];
if (!connectionString) {
  console.error(`${variable} is missing in ${envFile}.`);
  process.exit(1);
}

// Parents before children, so every foreign key finds its row. The rows are
// copied with only org_id changed; the ids stay the same, which is fine
// because every key includes the company. Fixed table names, never input.
const TABLES = ["public.categories", "public.customers", "public.products", "public.orders", "public.order_items",
  // The flat spreadsheet too, so compare_designs can show your company the anomalies.
  "staging.flat_sales"];

// Row-level security (migration 0007) shows a transaction only the company in
// app.tenant_id, and lets it write only that company's rows. The owner role
// on Neon happens to have BYPASSRLS, but this script doesn't count on it: it
// acts as one company at a time, exactly like the Worker, with the same
// set_config(..., true) call.
const actAs = (client, company) => client.query("select set_config('app.tenant_id', $1, true)", [company]);

const client = new pg.Client({ connectionString, connectionTimeoutMillis: 10_000 });
client.on("error", (error) => console.error(`Database connection error: ${error.message}`));
await client.connect();

try {
  // All or nothing: a failure halfway leaves your company exactly as it was.
  await client.query("begin");
  for (const table of TABLES) {
    // Read as the demo company...
    await actAs(client, DEMO);
    // to_jsonb lets Postgres write the values (dates stay '2026-01-10', not a
    // JavaScript Date shifted by your time zone).
    const { rows } = await client.query(`select to_jsonb(t) as row from ${table} as t where org_id = $1`, [DEMO]);
    // ...and write as yours. jsonb_populate_recordset turns the rows back into the table's own row type.
    await actAs(client, orgId);
    const { rowCount } = await client.query(
      `insert into ${table} select * from jsonb_populate_recordset(null::${table}, $1::jsonb) on conflict do nothing`,
      [JSON.stringify(rows.map(({ row }) => ({ ...row, org_id: orgId })))],
    );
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
