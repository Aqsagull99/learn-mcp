import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { seedSales } from "../fixture";
import { callTool, companyOf, connect, mcp, signUp } from "../oauth";

// Negative tests for the tenant context (step 7, instruction 3). Each one acts
// as one person and tries to reach what they shouldn't, and passes only if
// that fails.

/** Moves a user into another company (and out of their own), so their next connection speaks for it. */
async function moveInto(userId: string, orgId: string, role: "admin" | "member") {
  await env.DB.prepare(`delete from "member" where "userId" = ?`).bind(userId).run();
  await env.DB.prepare(`insert into "member" ("id", "organizationId", "userId", "role", "createdAt") values (?, ?, ?, ?, ?)`)
    .bind(crypto.randomUUID(), orgId, userId, role, Date.now())
    .run();
}

/** Minimal valid arguments for every tool, so a refusal can only come from what a test adds. */
const VALID_ARGS: Record<string, Record<string, unknown>> = {
  who_am_i: {},
  list_company_members: {},
  describe_schema: {},
  answer_business_question: { question: "best_customers" },
  compare_designs: { comparison: "customer_cities" },
  list_orders: {},
  get_sales_summary: { group_by: "month" },
  create_order: { customer: "Shop A", items: [{ product: "Green Tea", quantity: 1 }] },
  open_order_form: {},
  list_my_companies: {},
  get_company_settings: {},
  update_company_settings: { currency: "PKR", fiscal_year_start_month: 7, sales_threshold: 1000 },
  update_company_playbook: { monthly_sales_target: 100000, product_terms: "Payment within 30 days.", signoff_steps: ["Sales lead checks the figures."] },
  invite_member: { email: "someone@example.com" },
  remove_member: { email: "someone@example.com" },
  search_sales_policy: { question: "What is the discount limit?" },
  find_products: { description: "a crunchy snack" },
  add_policy_document: { document_id: "discounts", text: ["# Discounts", "", "1. Up to 5% off without approval."].join("\n") },
  // The draft order (step 11): its UserState object is named from the token, never from an argument.
  add_to_draft: { customer: "Shop A", items: [{ product: "Green Tea", quantity: 1 }] },
  view_draft: {},
  clear_draft: {},
  submit_draft: {},
  // Bulk import (step 12): the company comes from the token, never from the CSV or an argument.
  bulk_import_orders: { csv: "order_ref,order_date,customer,product,quantity,unit_price\nA-1,2026-01-05,Shop A,Green Tea,1," },
  get_import_status: {},
  // Sales reports (step 13): the run gets the envelope built from the token, never an argument.
  start_sales_report: { year: 2026 },
  // Step 14: the task tool takes only the year too; tasks/get takes only a task id.
  generate_sales_report: { year: 2026 },
  get_report_status: {},
  approve_report: { report_id: "1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed", decision: "approve" },
  // Events (step 15): the company's own outbox, chosen by the token.
  list_recent_events: {},
};

/** Words a tool input must never use: the company and the person come only from the token. */
const IDENTITY_FIELD = /^(org|organi[sz]ation|company|tenant|user|member)(_?id)?$/i;

describe("a removed member", () => {
  it("is refused on every kind of call, not only who_am_i", async () => {
    const sara = await signUp("sara");
    await seedSales(await companyOf(sara.userId));
    const token = await connect(sara.cookie);
    expect((await callTool(token, "answer_business_question", { question: "best_customers" })).isError).toBeFalsy();

    await env.DB.prepare(`delete from "member" where "userId" = ?`).bind(sara.userId).run();

    for (const [name, args] of [
      ["answer_business_question", { question: "best_customers" }],
      ["create_order", VALID_ARGS.create_order],
    ] as const) {
      const response = await mcp(token, "tools/call", { name, arguments: args }, name);
      expect(response.status, name).toBe(403);
      expect(await response.text()).toContain("no longer a member");
    }
    // tools/list too: a removed member learns nothing about the server.
    const listed = await mcp(token, "tools/list", {});
    await listed.text();
    expect(listed.status).toBe(403);
  });

  it("is refused for the company they left even while they belong to another", async () => {
    const sara = await signUp("sara");
    const ali = await signUp("ali");
    const aliOwnCompany = await companyOf(ali.userId);
    const saraCompany = await companyOf(sara.userId);
    await seedSales(saraCompany);

    // Ali joins Sara's company and connects to it.
    await moveInto(ali.userId, saraCompany, "member");
    const tokenForSaras = await connect(ali.cookie);
    expect((await callTool(tokenForSaras, "who_am_i")).structuredContent.orgId).toBe(saraCompany);

    // Ali is back in his own company only. The old token still names Sara's.
    await moveInto(ali.userId, aliOwnCompany, "admin");
    const response = await mcp(tokenForSaras, "tools/call", { name: "list_orders", arguments: {} }, "list_orders");
    expect(response.status).toBe(403);
    await response.text();
  });
});

describe("a demoted admin", () => {
  it("can call an admin tool before the demotion and is refused on the very next call after it", async () => {
    const sara = await signUp("sara");
    const token = await connect(sara.cookie);
    expect((await callTool(token, "list_company_members")).isError).toBeFalsy();

    await env.DB.prepare(`update "member" set "role" = 'member' where "userId" = ?`).bind(sara.userId).run();

    const refused = await callTool(token, "list_company_members");
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toContain("403");
    // Membership still lets her use the company's data; only the admin tool is closed.
    expect((await callTool(token, "who_am_i")).structuredContent.role).toBe("member");
    expect((await callTool(token, "list_orders")).isError).toBeFalsy();
  });
});

describe("a tool argument that names another company", () => {
  it("is not part of any tool's input schema", async () => {
    const sara = await signUp("sara");
    const token = await connect(sara.cookie);
    const response = await mcp(token, "tools/list", {});
    const { result } = (await response.json()) as {
      result: { tools: { name: string; inputSchema: { properties?: Record<string, unknown>; additionalProperties?: unknown } }[] };
    };

    // Every tool is covered by this file, so a new tool must be added to VALID_ARGS.
    expect(result.tools.map((t) => t.name).sort()).toEqual(Object.keys(VALID_ARGS).sort());
    for (const tool of result.tools) {
      const fields = Object.keys(tool.inputSchema.properties ?? {});
      expect(fields.filter((f) => IDENTITY_FIELD.test(f)), tool.name).toEqual([]);
      // Strict schemas: an extra field is refused, not silently dropped.
      expect(tool.inputSchema.additionalProperties, tool.name).toBe(false);
    }
  });

  it("is refused by every tool, and changes nothing", async () => {
    const sara = await signUp("sara");
    const ali = await signUp("ali");
    const saraCompany = await companyOf(sara.userId);
    await seedSales(saraCompany);
    const aliToken = await connect(ali.cookie);
    const saraToken = await connect(sara.cookie);
    const ordersBefore = (await callTool(saraToken, "list_orders")).structuredContent.matching.orders;

    for (const [name, args] of Object.entries(VALID_ARGS)) {
      for (const field of ["orgId", "org_id", "companyId", "userId", "user_id"]) {
        const value = field.startsWith("user") ? sara.userId : saraCompany;
        const result = await callTool(aliToken, name, { ...args, [field]: value });
        expect(result.isError, `${name} with ${field}`).toBe(true);
      }
    }
    // None of those calls recorded an order in Sara's company.
    expect((await callTool(saraToken, "list_orders")).structuredContent.matching.orders).toBe(ordersBefore);
  });

  it("can't reach another company's customers through a filter or an order", async () => {
    const sara = await signUp("sara");
    const ali = await signUp("ali");
    await seedSales(await companyOf(sara.userId));
    const aliToken = await connect(ali.cookie);

    // "Shop A" is Sara's customer. In Ali's company it matches nothing.
    const filtered = await callTool(aliToken, "list_orders", { customer: "Shop A" });
    expect(filtered.structuredContent.orders).toEqual([]);
    expect(filtered.structuredContent.matching.orders).toBe(0);

    const order = await callTool(aliToken, "create_order", VALID_ARGS.create_order);
    expect(order.isError).toBe(true);
    // The same reply as for a customer that exists nowhere (book lesson 19.10).
    expect(order.content[0].text).toContain("No customer called 'Shop A' in your company");
  });
});
