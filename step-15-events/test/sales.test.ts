import { beforeAll, describe, expect, it } from "vitest";
import { seedSales } from "./fixture";
import { callTool, companyOf, connect, signUp } from "./oauth";

// One signed-in user whose company has the small known sales in test/fixture.ts.
let token = "";
beforeAll(async () => {
  const owner = await signUp("sales-owner");
  await seedSales(await companyOf(owner.userId));
  token = await connect(owner.cookie);
});

const ask = (question: string, args: Record<string, unknown> = {}) =>
  callTool(token, "answer_business_question", { question, ...args });

describe("answer_business_question: every answer matches a hand count", () => {
  it("monthly_revenue", async () => {
    const { structuredContent } = await ask("monthly_revenue");
    expect(structuredContent.rows).toEqual([
      { month: "2026-01", orders: 2, revenue: 2800 },
      { month: "2026-02", orders: 1, revenue: 1200 },
    ]);
  });

  it("monthly_revenue for a date range", async () => {
    const { structuredContent } = await ask("monthly_revenue", { from: "2026-02-01", to: "2026-02-28" });
    expect(structuredContent.rows).toEqual([{ month: "2026-02", orders: 1, revenue: 1200 }]);
  });

  it("top_products, with a limit", async () => {
    const { structuredContent } = await ask("top_products", { limit: 2 });
    expect(structuredContent.rows).toEqual([
      { product: "Green Tea", category: "Tea", units_sold: 3, revenue: 2000 },
      { product: "Crisps", category: "Snacks", units_sold: 15, revenue: 1500 },
    ]);
  });

  it("best_customers", async () => {
    const { structuredContent } = await ask("best_customers");
    expect(structuredContent.rows).toEqual([
      { customer: "Shop A", city: "Lahore", orders: 2, revenue: 3500 },
      { customer: "Shop B", city: "Karachi", orders: 1, revenue: 500 },
    ]);
  });

  it("revenue_by_category", async () => {
    const { structuredContent } = await ask("revenue_by_category");
    expect(structuredContent.rows).toEqual([
      { category: "Tea", units_sold: 4, revenue: 2500 },
      { category: "Snacks", units_sold: 15, revenue: 1500 },
    ]);
  });

  it("revenue_by_city", async () => {
    const { structuredContent } = await ask("revenue_by_city");
    expect(structuredContent.rows).toEqual([
      { city: "Lahore", customers: 1, revenue: 3500 },
      { city: "Karachi", customers: 1, revenue: 500 },
    ]);
  });

  it("average_order_value", async () => {
    const { structuredContent } = await ask("average_order_value");
    expect(structuredContent.rows).toEqual([{ orders: 3, revenue: 4000, average_order_value: 1333.33 }]);
  });

  it("largest_orders", async () => {
    const { structuredContent } = await ask("largest_orders");
    expect(structuredContent.rows.map((r: { order_id: number; total: number }) => [r.order_id, r.total])).toEqual([
      [1, 2300],
      [3, 1200],
      [2, 500],
    ]);
  });

  it("inactive_customers, measured from the 'to' date", async () => {
    // Shop B last ordered on 20 January: 100 days before 30 April. Shop A on 5 February: 84 days.
    const { structuredContent } = await ask("inactive_customers", { to: "2026-04-30" });
    expect(structuredContent.rows).toEqual([{ customer: "Shop B", city: "Karachi", last_order: "2026-01-20", days_since: 100 }]);
  });

  it("price_changes shows the price kept on each order line", async () => {
    const { structuredContent } = await ask("price_changes");
    expect(structuredContent.rows).toEqual([
      { product: "Green Tea", lowest_price_paid: 650, highest_price_paid: 700, list_price_today: 700 },
    ]);
  });

  it("products_never_sold", async () => {
    const { structuredContent } = await ask("products_never_sold");
    expect(structuredContent.rows).toEqual([{ product: "Cake", category: "Snacks", list_price: 300 }]);
  });
});

describe("answer_business_question: input is checked before any SQL runs", () => {
  it("refuses a question that isn't on the list", async () => {
    const result = await ask("drop_table_orders");
    expect(result.isError).toBe(true);
  });

  it("refuses SQL sent as an argument", async () => {
    const result = await ask("top_products", { sql: "select * from customers" });
    expect(result.isError).toBe(true);
  });

  it("refuses a bad date and a 'from' after 'to'", async () => {
    expect((await ask("monthly_revenue", { from: "January" })).isError).toBe(true);
    const swapped = await ask("monthly_revenue", { from: "2026-03-01", to: "2026-01-01" });
    expect(swapped.isError).toBe(true);
    expect(swapped.content[0].text).toContain("Swap");
  });

  it("refuses a limit above 20", async () => {
    expect((await ask("top_products", { limit: 500 })).isError).toBe(true);
  });
});

describe("compare_designs", () => {
  it("total_revenue: the flat table loses the rows with lists", async () => {
    const { structuredContent } = await callTool(token, "compare_designs", { comparison: "total_revenue" });
    expect(structuredContent.flat).toEqual([{ rows_skipped: 1, revenue: 2800 }]);
    expect(structuredContent.normalized).toEqual([{ revenue: 4000 }]);
    expect(structuredContent.differences[0]).toContain("1200.00 is missing");
  });

  it("units_by_product: names hidden in lists are missed", async () => {
    const { structuredContent } = await callTool(token, "compare_designs", { comparison: "units_by_product" });
    expect(structuredContent.differences).toEqual([
      "Crisps: 10 units in the flat table, 15 in the normalized tables.",
      "Green Tea: 2 units in the flat table, 3 in the normalized tables.",
    ]);
  });

  it("customer_cities: one customer, two cities, only in the flat table", async () => {
    const { structuredContent } = await callTool(token, "compare_designs", { comparison: "customer_cities" });
    expect(structuredContent.differences).toEqual([
      "Shop A has 2 cities in the flat table (Islamabad, Lahore); the customers table stores one: Lahore.",
    ]);
  });
});

describe("describe_schema", () => {
  it("lists the five tables with their keys, and the caller's row counts", async () => {
    const { structuredContent, isError } = await callTool(token, "describe_schema");
    expect(isError).toBeFalsy();
    const byName = Object.fromEntries(
      structuredContent.tables.map((t: { table: string }) => [t.table, t]),
    ) as Record<string, { columns: string[]; constraints: string[]; rowsInMyCompany: number }>;

    expect(Object.keys(byName)).toEqual(["customers", "categories", "products", "orders", "order_items"]);
    expect(byName.orders.constraints).toContain("PRIMARY KEY (org_id, order_id)");
    expect(byName.orders.constraints).toContain(
      "FOREIGN KEY (org_id, customer_id) REFERENCES customers(org_id, customer_id)",
    );
    expect(byName.order_items.columns).toContain("unit_price numeric not null");
    expect(byName.order_items.rowsInMyCompany).toBe(5);
    expect(byName.products.rowsInMyCompany).toBe(4);
  });
});
