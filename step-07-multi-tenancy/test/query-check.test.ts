/// <reference types="vite/client" />
// The query check: does every query a tool runs carry its own company filter?
//
// The data matrix can't tell. If a query forgets "org_id = $1", row-level
// security still hides the other companies' rows, so every reply looks right,
// and the bug waits until a role without row-level security runs that query,
// or a policy is changed. So this test runs each tool query as a role that
// BYPASSES row-level security (Neon's owner role, neondb_owner, has BYPASSRLS),
// for a company that has no data at all, on a branch where other companies
// have plenty. With its own filter in place, every query comes back empty (or
// all zeros). Without it, the other companies' rows come back, and this fails.
//
// Two more rules keep the list complete:
//   - every exported *_SQL query in the tool files is either checked here or
//     exempted with a reason, and
//   - no tool file runs SQL written inline, only those exported queries.
import { beforeAll, describe, expect, it } from "vitest";
import { withClient } from "../src/db";
import * as orderTools from "../src/order-tools";
import { COMPARISONS, QUESTIONS } from "../src/questions";
import * as salesTools from "../src/sales-tools";
import * as settings from "../src/settings";
import { parameterCount } from "../src/tool-helpers";
import { seedSales } from "./fixture";
import { companyOf, signUp } from "./oauth";
import { ownerUrl } from "./test-env";

// A company id no one has: every correct query must find nothing for it.
const EMPTY = `org_empty_${crypto.randomUUID().slice(0, 8)}`;

/** Each tool query with values for the empty company ($1), wide open otherwise. */
const CHECKED: Record<string, { sql: string; values: unknown[] }> = {
  ...Object.fromEntries(
    Object.entries(QUESTIONS).map(([name, q]) => [`QUESTIONS.${name}`, { sql: q.sql, values: [EMPTY, null, null, 50].slice(0, parameterCount(q.sql)) }]),
  ),
  ...Object.fromEntries(
    Object.entries(COMPARISONS).flatMap(([name, c]) => [
      [`COMPARISONS.${name}.flat`, { sql: c.flatSql, values: [EMPTY] }],
      [`COMPARISONS.${name}.normalized`, { sql: c.normalizedSql, values: [EMPTY] }],
    ]),
  ),
  SCHEMA_COUNTS_SQL: { sql: salesTools.SCHEMA_COUNTS_SQL, values: [EMPTY] },
  LIST_ORDERS_SQL: { sql: orderTools.LIST_ORDERS_SQL, values: [EMPTY, null, null, null, null, null, null, 51] },
  MATCHING_TOTALS_SQL: { sql: orderTools.MATCHING_TOTALS_SQL, values: [EMPTY, null, null, null, null] },
  FIND_CUSTOMER_SQL: { sql: orderTools.FIND_CUSTOMER_SQL, values: [EMPTY, "Shop A"] },
  FIND_PRODUCTS_SQL: { sql: orderTools.FIND_PRODUCTS_SQL, values: [EMPTY, ["green tea", "crisps", "cake"]] },
  GET_SETTINGS_SQL: { sql: settings.GET_SETTINGS_SQL, values: [EMPTY] },
};

/** Queries this check doesn't run, and why that's safe. */
const EXEMPT: Record<string, string> = {
  SCHEMA_COLUMNS_SQL: "reads the catalog (information_schema), which holds no company rows",
  SCHEMA_CONSTRAINTS_SQL: "reads the catalog (pg_constraint), which holds no company rows",
  INSERT_ORDER_SQL: "writes one row with org_id = $1; WITH CHECK refuses any other company",
  UPSERT_SETTINGS_SQL: "writes one row with org_id = $1; WITH CHECK refuses any other company, and ON CONFLICT can only meet this company's row",
  INSERT_ORDER_ITEMS_SQL: "writes with org_id = $1; WITH CHECK and the (org_id, product_id) foreign key refuse another company's product",
};

/** True when a result holds nothing: no rows, or only zeros, nulls and empty text. */
const isEmpty = (rows: Record<string, unknown>[]) =>
  rows.every((row) => Object.values(row).every((v) => v === null || v === 0 || v === "0" || v === ""));

beforeAll(async () => {
  // Other companies with data: the demo company from the migrations, and this one.
  await seedSales(await companyOf((await signUp("query-check")).userId));
});

describe("query check: every tool query filters by company on its own", () => {
  it("runs as a role that really bypasses row-level security", async () => {
    const rows = await withClient(ownerUrl, async (client) =>
      (await client.query<{ bypass: boolean }>("select rolbypassrls as bypass from pg_roles where rolname = current_user")).rows,
    );
    // If this ever fails, the check below would prove nothing: find another bypassing role.
    expect(rows[0].bypass).toBe(true);
  });

  it("finds nothing for a company with no data, even with row-level security skipped", async () => {
    const leaking = await withClient(ownerUrl, async (client) => {
      const found: string[] = [];
      for (const [name, { sql, values }] of Object.entries(CHECKED)) {
        const { rows } = await client.query(sql, values);
        if (!isEmpty(rows)) found.push(`${name}: ${JSON.stringify(rows).slice(0, 120)}`);
      }
      return found;
    });
    expect(leaking).toEqual([]);
  });

  it("checks or exempts every query the tools export", () => {
    const exported = [...Object.keys(salesTools), ...Object.keys(orderTools), ...Object.keys(settings)].filter((name) => name.endsWith("_SQL"));
    const unlisted = exported.filter((name) => !(name in CHECKED) && !(name in EXEMPT));
    expect(unlisted).toEqual([]);
  });

  it("finds no SQL written inline in a tool file", () => {
    // Only the tenant module may run statements of its own (BEGIN, set_config, COMMIT).
    const sources = import.meta.glob("../src/*.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
    const inline = Object.entries(sources)
      .filter(([file]) => !file.endsWith("/tenant.ts"))
      .flatMap(([file, source]) => [...source.matchAll(/\.query(?:<[^>]*>)?\(\s*[`"']/g)].map(() => file));
    expect(inline).toEqual([]);
  });
});
