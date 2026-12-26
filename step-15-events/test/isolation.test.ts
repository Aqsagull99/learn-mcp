import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { withClient } from "../src/db";
import { QUESTION_NAMES } from "../src/questions";
import { seedSales } from "./fixture";
import { asOwnerFor, ownerUrl } from "./test-env";
import { callTool, companyOf, connect, signUp } from "./oauth";

/** Two people with their own companies, both connected. Sara's company has sales; Ali's has none. */
async function twoUsers() {
  const sara = await signUp("sara");
  const ali = await signUp("ali");
  await seedSales(await companyOf(sara.userId));
  return {
    sara: { ...sara, token: await connect(sara.cookie) },
    ali: { ...ali, token: await connect(ali.cookie) },
  };
}

describe("tenant isolation: each company sees only its own sales", () => {
  it("gives another company no rows for any of the ten questions", async () => {
    const { sara, ali } = await twoUsers();
    for (const question of QUESTION_NAMES) {
      const theirs = await callTool(ali.token, "answer_business_question", { question });
      // average_order_value always returns one row of zeros; every other question returns nothing.
      const rows = question === "average_order_value" ? [{ orders: 0, revenue: 0, average_order_value: 0 }] : [];
      expect(theirs.structuredContent.rows, question).toEqual(rows);
    }
    // The demo company's 306 orders (from the migrations) never show up either.
    const schema = await callTool(ali.token, "describe_schema");
    for (const table of schema.structuredContent.tables) expect(table.rowsInMyCompany).toBe(0);

    // Sara still sees her own.
    const own = await callTool(sara.token, "answer_business_question", { question: "average_order_value" });
    expect(own.structuredContent.rows[0].orders).toBe(3);
  });

  it("keeps the flat spreadsheet apart too", async () => {
    const { ali } = await twoUsers();
    const compared = await callTool(ali.token, "compare_designs", { comparison: "customer_cities" });
    expect(compared.structuredContent.flat).toEqual([]);
    expect(compared.structuredContent.normalized).toEqual([]);
  });

  it("shows a company's sales to every member of that company", async () => {
    const { sara, ali } = await twoUsers();
    // Make Ali a member of Sara's company, and connect him to it.
    const company = await companyOf(sara.userId);
    await env.DB.prepare(`delete from "member" where "userId" = ?`).bind(ali.userId).run();
    await env.DB.prepare(
      `insert into "member" ("id", "organizationId", "userId", "role", "createdAt") values (?, ?, ?, 'member', ?)`,
    )
      .bind(crypto.randomUUID(), company, ali.userId, Date.now())
      .run();
    const aliInCompany = await connect(ali.cookie);

    const result = await callTool(aliInCompany, "answer_business_question", { question: "average_order_value" });
    expect(result.structuredContent.rows[0].orders).toBe(3);
  });

  it("does not accept a company id as tool input", async () => {
    const { sara, ali } = await twoUsers();
    const result = await callTool(ali.token, "answer_business_question", {
      question: "best_customers",
      orgId: await companyOf(sara.userId),
    });
    expect(result.isError).toBe(true);
  });
});

describe("the database refuses rows that cross companies", () => {
  it("rejects an order that points at another company's customer", async () => {
    const { sara, ali } = await twoUsers();
    const saraCompany = await companyOf(sara.userId);
    const aliCompany = await companyOf(ali.userId);

    // Sara's company has customer 1. An order for Ali's company can't point at it,
    // because the foreign key is (org_id, customer_id), not customer_id alone.
    const error = await asOwnerFor(aliCompany, (client) =>
      client
        .query(`insert into orders (org_id, order_id, customer_id, order_date) values ($1, 99, 1, '2026-03-01')`, [aliCompany])
        .then(() => null, (e: Error) => e.message),
    );
    expect(error).toContain("orders_org_id_customer_id_fkey");
    expect(saraCompany).not.toBe(aliCompany);
  });
});

describe("constraints", () => {
  const tryInsert = (sql: string, values: unknown[]) =>
    asOwnerFor(values[0] as string, (client) => client.query(sql, values).then(() => "inserted", (e: Error) => e.message));

  it("refuses a quantity of zero and a negative price", async () => {
    const { sara } = await twoUsers();
    const company = await companyOf(sara.userId);
    const sql = `insert into order_items (org_id, order_id, line_no, product_id, quantity, unit_price) values ($1, 2, 9, 1, $2, $3)`;
    expect(await tryInsert(sql, [company, 0, 10])).toContain("order_items_quantity_check");
    expect(await tryInsert(sql, [company, 1, -5])).toContain("order_items_unit_price_check");
  });

  it("refuses a second customer with the same email in one company", async () => {
    const { sara } = await twoUsers();
    const company = await companyOf(sara.userId);
    const result = await tryInsert(
      `insert into customers (org_id, name, email, city) values ($1, 'Copy', 'a@shop.example', 'Lahore')`,
      [company],
    );
    expect(result).toContain("customers_org_id_email_key");
  });

  it("records every migration that ran", async () => {
    const rows = await withClient(ownerUrl, async (client) =>
      (await client.query<{ name: string }>("select name from public.schema_migrations order by name")).rows,
    );
    expect(rows.map((r) => r.name)).toEqual([
      "0001_staging_flat_sales.sql",
      "0002_first_normal_form.sql",
      "0003_second_normal_form.sql",
      "0004_third_normal_form.sql",
      "0005_connector_role.sql",
      "0006_order_created_by.sql",
      "0007_row_level_security.sql",
      "0008_company_settings.sql",
      "0009_settings_no_truncate.sql",
      "0010_policy_passages.sql",
      "0011_search_indexes.sql",
      "0012_company_playbook.sql",
      "0013_order_imports.sql",
      "0014_sales_reports.sql",
      "0015_report_tasks.sql",
      "0016_report_ranges.sql",
      "0017_event_outbox.sql",
    ]);
  });
});

describe("roles", () => {
  it("lets an admin list the company's members", async () => {
    const { sara } = await twoUsers();
    const result = await callTool(sara.token, "list_company_members");
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent.members).toHaveLength(1);
    expect(result.structuredContent.members[0].role).toBe("admin");
  });

  it("refuses a member with a clear 403 error", async () => {
    const { ali } = await twoUsers();
    await env.DB.prepare(`update "member" set "role" = 'member' where "userId" = ?`).bind(ali.userId).run();

    const result = await callTool(ali.token, "list_company_members");
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("403");
  });
});
