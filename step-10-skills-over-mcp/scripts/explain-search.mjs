// Shows, with EXPLAIN ANALYZE, how Postgres runs the search tools' queries for one
// company: whether it uses the vector index or reads every row (book lesson 19.15).
//
// Usage: node scripts/explain-search.mjs [.secrets.db-dev] [orgId] [ACME]
//
// It runs the tools' own SQL (src/search-sql.ts) as the connector role, in a
// read-only transaction with the company set, exactly like the Worker, then once
// more with the other plans switched off, to show the vector index can be used at all.
// The question vector is from the test embedder: the plan doesn't depend on it.

import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import pg from "pg";
import { SEARCH_PASSAGES_SQL, SEARCH_PRODUCT_WORDS_SQL, SEARCH_PRODUCTS_SQL } from "../src/search-sql.ts";
import { REAL_MODEL, testEmbed, toVectorLiteral } from "./retrieval-lib.mjs";

const [envFile = ".secrets.db-dev", orgId = "org_demo", suffix] = process.argv.slice(2);
const key = suffix ? `CONNECTOR_DATABASE_URL_${suffix}` : "CONNECTOR_DATABASE_URL";
const url = parseEnv(readFileSync(envFile, "utf8"))[key];
if (!url) throw new Error(`${key} is missing in ${envFile}.`);

const vector = toVectorLiteral(testEmbed("How much discount can a salesperson give?"));
const queries = [
  ["search_sales_policy", SEARCH_PASSAGES_SQL, [orgId, vector, REAL_MODEL]],
  ["find_products (meaning)", SEARCH_PRODUCTS_SQL, [orgId, vector, REAL_MODEL, 10]],
  ["find_products (words)", SEARCH_PRODUCT_WORDS_SQL, [orgId, "Do we have the 950g one?", 10]],
];

const client = new pg.Client({ connectionString: url });
await client.connect();
try {
  await client.query("begin read only");
  await client.query("select set_config('app.tenant_id', $1, true)", [orgId]);
  const counts = (await client.query(
    "select (select count(*) from policy_passages)::int as passages, (select count(*) from products)::int as products",
  )).rows[0];
  console.log(`${suffix ?? "shared"} database, company ${orgId}: ${counts.passages} passages, ${counts.products} products visible\n`);
  for (const forced of [false, true]) {
    if (forced) {
      // Only for this demonstration: makes every other plan look expensive, so Postgres uses the vector index if it can.
      for (const setting of ["enable_seqscan", "enable_bitmapscan", "enable_sort"]) await client.query(`set local ${setting} = off`);
    }
    console.log(forced ? "=== Other plans switched off (only to show the vector index can be used)" : "=== The plan the tools get");
    for (const [name, sql, values] of queries) {
      const plan = (await client.query(`explain (analyze, costs off, summary on) ${sql}`, values)).rows.map((r) =>
        // The question's 1,024 numbers are not worth printing.
        r["QUERY PLAN"].replace(/'\[[^\]]*\]'::vector/g, "<question vector>"),
      );
      console.log(`--- ${name}\n${plan.join("\n")}\n`);
    }
  }
  await client.query("rollback");
} finally {
  await client.end();
}
