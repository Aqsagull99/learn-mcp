import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import type { TenantContext } from "../src/tenant";
import { ownerOf, userStateFor, WRITE_WINDOW_MS } from "../src/user-state";
import { seedSales } from "./fixture";
import { callTool, companyOf, connect, mcp, signUp } from "./oauth";
import { asOwnerFor } from "./test-env";

// The limit the tests run with. cloudflare.config.ts sets 20; vitest.config.ts
// raises it for every test file (one test user makes dozens of writes in a few
// seconds), so these tests fill the window to whatever the value is.
const LIMIT = Number(env.WRITE_CALLS_PER_MINUTE);

const ctx = (orgId: string, userId: string): TenantContext =>
  Object.freeze({ orgId, userId, role: "admin", tier: "shared", requestId: "req_rate" });

describe("the write limit in UserState (a sliding window)", () => {
  // A made-up person, reached straight through the Durable Object, with a clock the test controls.
  const person = ctx("org_rate_unit", `user_${crypto.randomUUID()}`);
  const take = (now: number) => userStateFor(person).takeWriteSlot(ownerOf(person), now);
  const start = Date.UTC(2026, 11, 16, 10, 0, 0);

  it("runs with the limit from the config", () => {
    expect(Number.isInteger(LIMIT) && LIMIT > 0).toBe(true);
  });

  it("allows the limit, refuses the next call with the wait, and doesn't count the refusal", async () => {
    for (let i = 0; i < LIMIT; i++) {
      const slot = await take(start + i);
      expect(slot).toMatchObject({ ok: true, remaining: LIMIT - i - 1 });
    }
    // The oldest call (at `start`) leaves the window 60 seconds after it was made.
    expect(await take(start + 1000)).toEqual({
      ok: false,
      limit: LIMIT,
      retryAfterSeconds: 59,
      retryAt: new Date(start + WRITE_WINDOW_MS).toISOString(),
    });
    // Retrying early is refused again, with a shorter wait, and still isn't counted.
    expect(await take(start + 30_000)).toMatchObject({ ok: false, retryAfterSeconds: 30 });
  });

  it("slides: each old call that leaves the window frees one slot", async () => {
    // At start + 60 s the first call (at start) has left; the second (start + 1 ms) hasn't.
    expect(await take(start + WRITE_WINDOW_MS)).toMatchObject({ ok: true, remaining: 0 });
    expect(await take(start + WRITE_WINDOW_MS)).toMatchObject({ ok: false, retryAfterSeconds: 1 });
    // A minute after that, every earlier call has left: the whole allowance is back.
    expect(await take(start + 2 * WRITE_WINDOW_MS)).toMatchObject({ ok: true, remaining: LIMIT - 1 });
  });

  it("is per person: the same user in another company, or another user, has a full allowance", async () => {
    const sameUserOtherCompany = ctx("org_rate_other", person.userId);
    const otherUser = ctx("org_rate_unit", `user_${crypto.randomUUID()}`);
    for (const someone of [sameUserOtherCompany, otherUser]) {
      expect(await userStateFor(someone).takeWriteSlot(ownerOf(someone), start)).toMatchObject({ ok: true, remaining: LIMIT - 1 });
    }
  });
});

// Valid arguments for every write tool, so a refusal can only come from the limit
// (a call with bad arguments is refused by its schema before the tool runs).
const WRITE_CALLS: Record<string, Record<string, unknown>> = {
  create_order: { customer: "Shop A", items: [{ product: "Green Tea", quantity: 1 }] },
  update_company_settings: { currency: "PKR", fiscal_year_start_month: 7, sales_threshold: 1000 },
  update_company_playbook: { monthly_sales_target: 100000, product_terms: "Payment within 30 days.", signoff_steps: ["Sales lead checks the figures."] },
  invite_member: { email: "rate-limit-invitee@example.com" },
  remove_member: { email: "rate-limit-nobody@example.com" },
  add_policy_document: { document_id: "discounts", text: ["# Discounts", "", "1. Up to 5% off without approval."].join("\n") },
  add_to_draft: { customer: "Shop A", items: [{ product: "Green Tea", quantity: 1 }] },
  clear_draft: {},
  submit_draft: {},
  bulk_import_orders: { csv: "order_ref,order_date,customer,product,quantity,unit_price\nA-1,2026-01-05,Shop A,Green Tea,1," },
  start_sales_report: { year: 2026 },
  // Step 14: the same report as a task tool, through the same startReport(), so the same limit.
  generate_sales_report: { year: 2026 },
  approve_report: { report_id: "1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed", decision: "approve" },
};

describe("the write limit through MCP", () => {
  let token = "";
  let company = "";
  let userId = "";
  beforeAll(async () => {
    const user = await signUp("rate-limited");
    userId = user.userId;
    company = await companyOf(userId);
    await seedSales(company);
    token = await connect(user.cookie);
  });

  const orderCount = () =>
    asOwnerFor(company, async (client) => (await client.query<{ n: number }>("select count(*)::int as n from orders where org_id = $1", [company])).rows[0].n);

  /** Uses up the person's allowance now, straight through their own Durable Object. */
  const fillWindow = async () => {
    const person = ctx(company, userId);
    for (let i = 0; i < LIMIT; i++) await userStateFor(person).takeWriteSlot(ownerOf(person));
  };

  it("refuses every write tool once the limit is reached, says when to retry, and changes nothing", async () => {
    // Every tool the server lists as not read-only is checked: a new write tool must be added here.
    const listed = (await (await mcp(token, "tools/list", {})).json()) as {
      result: { tools: { name: string; annotations?: { readOnlyHint?: boolean } }[] };
    };
    const writeTools = listed.result.tools.filter((t) => t.annotations?.readOnlyHint !== true).map((t) => t.name);
    expect(writeTools.sort()).toEqual(Object.keys(WRITE_CALLS).sort());

    const ordersBefore = await orderCount();
    await fillWindow();
    for (const [tool, args] of Object.entries(WRITE_CALLS)) {
      const result = await callTool(token, tool, args);
      expect(result.isError, tool).toBe(true);
      expect(result.content[0].text, tool).toMatch(/^Rate limit reached: each person can make at most \d+ changes a minute/);
      expect(result.content[0].text, tool).toMatch(/Try again in \d+ seconds \(after \d{4}-\d\d-\d\dT/);
    }
    // Nothing was written: no order, no draft.
    expect(await orderCount()).toBe(ordersBefore);
    expect((await callTool(token, "view_draft")).structuredContent.items).toEqual([]);
  });

  it("still answers read-only tools while writes are limited", async () => {
    await fillWindow();
    for (const tool of ["who_am_i", "list_orders", "view_draft", "get_company_settings"]) {
      expect((await callTool(token, tool)).isError, tool).toBeFalsy();
    }
  });

  it("doesn't limit another person", async () => {
    await fillWindow();
    const other = await connect((await signUp("rate-free")).cookie);
    const result = await callTool(other, "add_to_draft", WRITE_CALLS.add_to_draft);
    expect(result.isError, result.content[0].text).toBeFalsy();
  });
});
