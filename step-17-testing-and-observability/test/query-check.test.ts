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
import * as eventOutbox from "../src/event-outbox";
import * as orderTools from "../src/order-tools";
import * as policyTools from "../src/policy-tools";
import { testEmbed, TEST_MODEL, toVectorLiteral } from "../scripts/retrieval-lib.mjs";
import { COMPARISONS, QUESTIONS } from "../src/questions";
import * as reportTools from "../src/report-tools";
import * as salesReport from "../src/sales-report-workflow";
import * as salesTools from "../src/sales-tools";
import * as settings from "../src/settings";
import { parameterCount } from "../src/tool-helpers";
import { seedSales } from "./fixture";
import { describeProducts, loadPolicySet } from "./policy-fixture";
import { companyOf, signUp } from "./oauth";
import { ownerUrl } from "./test-env";

// A company id no one has: every correct query must find nothing for it.
const EMPTY = `org_empty_${crypto.randomUUID().slice(0, 8)}`;
// Any question's vector: a search with its company filter would find nothing for EMPTY whatever it asks.
const ANY_VECTOR = toVectorLiteral(testEmbed("discount for a new customer"));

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
  ORDER_FORM_CUSTOMERS_SQL: { sql: orderTools.ORDER_FORM_CUSTOMERS_SQL, values: [EMPTY, orderTools.FORM_LIMIT + 1] },
  ORDER_FORM_PRODUCTS_SQL: { sql: orderTools.ORDER_FORM_PRODUCTS_SQL, values: [EMPTY, orderTools.FORM_LIMIT + 1] },
  SEARCH_PASSAGES_SQL: { sql: policyTools.SEARCH_PASSAGES_SQL, values: [EMPTY, ANY_VECTOR, TEST_MODEL] },
  // A document id other companies on this branch do have.
  FIND_DOCUMENT_SQL: { sql: policyTools.FIND_DOCUMENT_SQL, values: [EMPTY, "discounts"] },
  PASSAGE_MODELS_SQL: { sql: policyTools.PASSAGE_MODELS_SQL, values: [EMPTY] },
  SEARCH_PRODUCTS_SQL: { sql: policyTools.SEARCH_PRODUCTS_SQL, values: [EMPTY, ANY_VECTOR, TEST_MODEL, 10] },
  PRODUCT_MODELS_SQL: { sql: policyTools.PRODUCT_MODELS_SQL, values: [EMPTY] },
  // Words the other company's products really contain, so only the filter keeps them out.
  SEARCH_PRODUCT_WORDS_SQL: { sql: policyTools.SEARCH_PRODUCT_WORDS_SQL, values: [EMPTY, "green tea crisps snack", 10] },
  // The sales report Workflow (step 13): a whole year, and every id the other company could have.
  MONTH_TOTALS_SQL: { sql: salesReport.MONTH_TOTALS_SQL, values: [EMPTY, "2000-01-01", "2100-01-01"] },
  MONTH_PRODUCTS_SQL: { sql: salesReport.MONTH_PRODUCTS_SQL, values: [EMPTY, "2000-01-01", "2100-01-01"] },
  MONTH_CUSTOMERS_SQL: { sql: salesReport.MONTH_CUSTOMERS_SQL, values: [EMPTY, "2000-01-01", "2100-01-01"] },
  PRODUCT_NAMES_SQL: { sql: salesReport.PRODUCT_NAMES_SQL, values: [EMPTY, [1, 2, 3, 4]] },
  CUSTOMER_NAMES_SQL: { sql: salesReport.CUSTOMER_NAMES_SQL, values: [EMPTY, [1, 2]] },
  // The report tools (step 13): the person "test" started a report in another company, and the caller is an admin.
  RUNNING_REPORTS_SQL: { sql: reportTools.RUNNING_REPORTS_SQL, values: [EMPTY, "test"] },
  FIND_REPORT_SQL: { sql: reportTools.FIND_REPORT_SQL, values: [EMPTY, null, "test", true] },
  // Events (step 15): every event from the start of the stream.
  POLL_EVENTS_SQL: { sql: eventOutbox.POLL_EVENTS_SQL, values: [EMPTY, "order.created", "0", 50] },
  RECENT_EVENTS_SQL: { sql: eventOutbox.RECENT_EVENTS_SQL, values: [EMPTY, null, 50] },
};

/** Queries this check doesn't run, and why that's safe. */
const EXEMPT: Record<string, string> = {
  SCHEMA_COLUMNS_SQL: "reads the catalog (information_schema), which holds no company rows",
  SCHEMA_CONSTRAINTS_SQL: "reads the catalog (pg_constraint), which holds no company rows",
  INSERT_ORDER_SQL: "writes one row with org_id = $1; WITH CHECK refuses any other company",
  UPSERT_SETTINGS_SQL: "writes one row with org_id = $1; WITH CHECK refuses any other company, and ON CONFLICT can only meet this company's row",
  INSERT_ORDER_ITEMS_SQL: "writes with org_id = $1; WITH CHECK and the (org_id, product_id) foreign key refuse another company's product",
  DELETE_DOCUMENT_SQL: "deletes only where org_id = $1 (and USING hides other companies' rows); test/policy-search.test.ts checks another company's document survives",
  INSERT_DOCUMENT_SQL: "writes one row with org_id = $1; WITH CHECK refuses any other company",
  INSERT_PASSAGES_SQL: "writes rows with org_id = $1; WITH CHECK and the (org_id, document_id) foreign key refuse another company's document",
  REPORT_SQL: "reads one report by its full key (org_id = $1 and report_id = $2); test/sales-report.test.ts checks another company's id finds nothing",
  REPORT_PROGRESS_SQL: "updates one report by its full key (org_id = $1 and report_id = $2); USING hides other companies' rows",
  SAVE_REPORT_SQL: "updates one report by its full key (org_id = $1 and report_id = $2); USING hides other companies' rows",
  END_REPORT_SQL: "updates one report by its full key (org_id = $1 and report_id = $2); USING hides other companies' rows",
  INSERT_REPORT_SQL: "writes one row with org_id = $1; WITH CHECK refuses any other company",
  DECIDE_REPORT_SQL: "updates one report by its full key (org_id = $1 and report_id = $2); USING hides other companies' rows",
  // Step 14, instruction 4: the size question and tasks/cancel.
  AWAIT_INPUT_SQL: "updates one report by its full key (org_id = $1 and report_id = $2); USING hides other companies' rows",
  CONFIRM_REPORT_SQL: "updates one report by its full key (org_id = $1 and report_id = $2); USING hides other companies' rows",
  CANCEL_REPORT_SQL: "updates one report by its full key (org_id = $1 and report_id = $2); test/tenancy/cross-tenant.test.ts checks tasks/cancel can't reach another company's report",
};

/** True when a result holds nothing: no rows, or only zeros, nulls and empty text. */
const isEmpty = (rows: Record<string, unknown>[]) =>
  rows.every((row) => Object.values(row).every((v) => v === null || v === 0 || v === "0" || v === ""));

beforeAll(async () => {
  // Other companies with data: the demo company from the migrations, and this one.
  const other = await companyOf((await signUp("query-check")).userId);
  await seedSales(other);
  // Policies and embedded product descriptions too, so a search without its filter would find them.
  await loadPolicySet(other, "shared");
  await describeProducts(other, { 1: "Green tea leaves for a light, fresh cup", 3: "Salted potato crisps, a crunchy snack" });
  // A running sales report (step 13) started by "test", so a report query without its filter would find it.
  await withClient(ownerUrl, (client) =>
    client.query(`insert into sales_reports (org_id, report_id, created_by, year, from_month) values ($1, $2, 'test', 2026, '2026-01-01')`, [other, crypto.randomUUID()]),
  );
  // An event (step 15), so an event query without its filter would find it.
  await withClient(ownerUrl, (client) =>
    client.query(`insert into event_outbox (org_id, event_id, name, payload, user_id, request_id) values ($1, $2, 'order.created', '{}'::jsonb, 'test', 'test')`, [other, crypto.randomUUID()]),
  );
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
    const exported = [
      ...Object.keys(salesTools),
      ...Object.keys(orderTools),
      ...Object.keys(settings),
      ...Object.keys(policyTools),
      ...Object.keys(salesReport),
      ...Object.keys(reportTools),
      ...Object.keys(eventOutbox),
    ].filter((name) => name.endsWith("_SQL"));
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
