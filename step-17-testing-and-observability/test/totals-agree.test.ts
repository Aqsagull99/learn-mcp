// Three tools can answer "what did we sell in 2025?": get_sales_summary,
// answer_business_question and the yearly sales report. Each has its own SQL and
// its own tests, so one could drift while every other test still passes. This
// test asks all three the same question, over MCP, and compares the answers with
// a hand count as well as with each other: three tools can agree and be wrong.
import { introspectWorkflow } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { seedSales } from "./fixture";
import { callTool, companyOf, connect, signUp } from "./oauth";
import { asOwnerFor } from "./test-env";

let token = "";

/** Adds one-line orders on top of test/fixture.ts, whose own sales are all in 2026. */
async function addOrders(orgId: string, orders: [id: number, date: string, customer: number, product: number, quantity: number, price: string][]) {
  await asOwnerFor(orgId, async (client) => {
    for (const [id, date, customer, product, quantity, price] of orders) {
      await client.query(`insert into orders (org_id, order_id, customer_id, order_date) values ($1, $2, $3, $4)`, [orgId, id, customer, date]);
      await client.query(`insert into order_items (org_id, order_id, line_no, product_id, quantity, unit_price) values ($1, $2, 1, $3, $4, $5)`, [
        orgId, id, product, quantity, price,
      ]);
    }
  });
}

// 2025, worked out by hand:
//   1 January    3 x  33.33 =  99.99
//   15 June      1 x 100.10 = 100.10
//   31 December  1 x 500.01 = 500.01     → 700.10 from 3 orders
// The days just outside the year (31 December 2024, 1 January 2026) must not count.
const YEAR_2025 = { orders: 3, revenue: 700.1 };

beforeAll(async () => {
  const owner = await signUp("totals-owner");
  const orgId = await companyOf(owner.userId);
  await seedSales(orgId);
  await addOrders(orgId, [
    [101, "2024-12-31", 1, 1, 1, "900.00"],
    [102, "2025-01-01", 1, 3, 3, "33.33"],
    [103, "2025-06-15", 2, 3, 1, "100.10"],
    [104, "2025-12-31", 2, 2, 1, "500.01"],
    [105, "2026-01-01", 1, 1, 1, "800.00"],
  ]);
  token = await connect(owner.cookie);

  // Another company with a sale in the same year, which must reach none of the three.
  const stranger = await companyOf((await signUp("totals-stranger")).userId);
  await seedSales(stranger);
  await addOrders(stranger, [[101, "2025-07-01", 1, 1, 1, "7777.00"]]);
});

describe("the same year gives the same total", () => {
  // A whole report run (12 months): longer than the 30-second default under load.
  it("in the summary, the business question and the yearly report", { timeout: 90_000 }, async () => {
    const range = { from: "2025-01-01", to: "2025-12-31" };

    const summary = await callTool(token, "get_sales_summary", { group_by: "month", ...range });
    const question = await callTool(token, "answer_business_question", { question: "monthly_revenue", ...range });

    const watcher = await introspectWorkflow(env.SALES_REPORTS);
    try {
      const started = await callTool(token, "start_sales_report", { year: 2025 });
      const [run] = await watcher.get();
      await run.waitForStepResult({ name: "save report" });
      const report = await callTool(token, "get_report_status", { report_id: started.structuredContent.report_id });

      const months = question.structuredContent.rows as { orders: number; revenue: number }[];
      const totals = {
        summary: summary.structuredContent.total,
        question: {
          orders: months.reduce((sum, m) => sum + m.orders, 0),
          // In cents, so adding the months can't make a rounding error of its own.
          revenue: months.reduce((sum, m) => sum + Math.round(m.revenue * 100), 0) / 100,
        },
        report: { orders: report.structuredContent.summary.orders, revenue: report.structuredContent.summary.revenue },
      };
      // One comparison, so a failure shows all three numbers side by side.
      expect(totals).toEqual({ summary: YEAR_2025, question: YEAR_2025, report: YEAR_2025 });

      // End the run that is waiting for an admin, so nothing is left behind.
      await callTool(token, "approve_report", { report_id: started.structuredContent.report_id, decision: "reject" });
      await run.waitForStatus("complete");
    } finally {
      await watcher.dispose();
    }
  });
});
