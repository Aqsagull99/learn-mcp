import { beforeAll, describe, expect, it } from "vitest";
import { seedSales } from "./fixture";
import { callTool, companyOf, connect, signUp } from "./oauth";

// The known sales in test/fixture.ts, newest first:
//   #3 2026-02-05 Shop A: Green Tea x1, Crisps x5  = 1200
//   #2 2026-01-20 Shop B: Black Tea x1              =  500
//   #1 2026-01-10 Shop A: Green Tea x2, Crisps x10 = 2300
let token = "";
let strangerToken = "";
beforeAll(async () => {
  const owner = await signUp("orders-owner");
  await seedSales(await companyOf(owner.userId));
  token = await connect(owner.cookie);
  // Another company with no sales of its own.
  strangerToken = await connect((await signUp("orders-stranger")).cookie);
});

const list = (args: Record<string, unknown> = {}, as = token) => callTool(as, "list_orders", args);
const ids = (result: { structuredContent?: { orders: { order_id: number }[] } }) =>
  result.structuredContent?.orders.map((o) => o.order_id);

describe("list_orders", () => {
  it("pages through every order, newest first, with a cursor", async () => {
    const first = await list({ limit: 2 });
    expect(ids(first)).toEqual([3, 2]);
    expect(first.structuredContent.matching).toEqual({ orders: 3, revenue: 4000 });
    expect(first.structuredContent.nextCursor).toEqual(expect.any(String));

    const second = await list({ limit: 2, cursor: first.structuredContent.nextCursor });
    expect(ids(second)).toEqual([1]);
    expect(second.structuredContent.nextCursor).toBeNull();
    expect(second.content[0].text).toContain("last page");
  });

  it("shows each order's products, quantities and total", async () => {
    const { structuredContent } = await list({ to: "2026-01-10" });
    expect(structuredContent.orders).toEqual([
      { order_id: 1, order_date: "2026-01-10", customer: "Shop A", city: "Lahore", items: "Green Tea x2, Crisps x10", total: 2300 },
    ]);
  });

  it("filters by date range, customer and product", async () => {
    expect(ids(await list({ from: "2026-01-01", to: "2026-01-31" }))).toEqual([2, 1]);

    const shopB = await list({ customer: "shop b" });
    expect(ids(shopB)).toEqual([2]);
    expect(shopB.structuredContent.matching).toEqual({ orders: 1, revenue: 500 });

    // Whole orders that contain Crisps, so their totals include the tea too.
    const crisps = await list({ product: "CRISP" });
    expect(ids(crisps)).toEqual([3, 1]);
    expect(crisps.structuredContent.matching).toEqual({ orders: 2, revenue: 3500 });
  });

  it("treats % and _ in a filter as plain characters, not wildcards", async () => {
    const result = await list({ customer: "%" });
    expect(ids(result)).toEqual([]);
    expect(result.structuredContent.matching).toEqual({ orders: 0, revenue: 0 });
  });

  it("refuses a made-up cursor, a page over 50 and swapped dates, with a way forward", async () => {
    const bad = await list({ cursor: "not-a-cursor" });
    expect(bad.isError).toBe(true);
    expect(bad.content[0].text).toContain("without a cursor");
    expect((await list({ limit: 500 })).isError).toBe(true);
    expect((await list({ from: "2026-03-01", to: "2026-01-01" })).isError).toBe(true);
  });

  it("shows another company none of these orders, even with a valid cursor", async () => {
    const first = await list({ limit: 1 });
    const theirs = await list({ cursor: first.structuredContent.nextCursor }, strangerToken);
    expect(ids(theirs)).toEqual([]);
    expect(theirs.structuredContent.matching).toEqual({ orders: 0, revenue: 0 });
  });
});

describe("get_sales_summary", () => {
  const summary = (args: Record<string, unknown>, as = token) => callTool(as, "get_sales_summary", args);

  it("totals by month, with the grand total", async () => {
    const { structuredContent } = await summary({ group_by: "month" });
    expect(structuredContent.rows).toEqual([
      { month: "2026-01", orders: 2, revenue: 2800 },
      { month: "2026-02", orders: 1, revenue: 1200 },
    ]);
    expect(structuredContent.total).toEqual({ orders: 3, revenue: 4000 });
    expect(structuredContent.moreGroups).toBe(false);
  });

  it("keeps the most recent months when there are more than the limit", async () => {
    const { structuredContent } = await summary({ group_by: "month", limit: 1 });
    expect(structuredContent.rows).toEqual([{ month: "2026-02", orders: 1, revenue: 1200 }]);
    expect(structuredContent.moreGroups).toBe(true);
    // The grand total still covers every order.
    expect(structuredContent.total).toEqual({ orders: 3, revenue: 4000 });
  });

  it("totals by product and by customer, biggest first", async () => {
    const products = await summary({ group_by: "product", limit: 1 });
    expect(products.structuredContent.rows).toEqual([{ product: "Green Tea", category: "Tea", units_sold: 3, revenue: 2000 }]);
    expect(products.structuredContent.moreGroups).toBe(true);

    const customers = await summary({ group_by: "customer", from: "2026-02-01" });
    expect(customers.structuredContent.rows).toEqual([{ customer: "Shop A", city: "Lahore", orders: 1, revenue: 1200 }]);
    expect(customers.structuredContent.total).toEqual({ orders: 1, revenue: 1200 });
  });

  it("gives another company only zeros", async () => {
    const { structuredContent } = await summary({ group_by: "customer" }, strangerToken);
    expect(structuredContent.rows).toEqual([]);
    expect(structuredContent.total).toEqual({ orders: 0, revenue: 0 });
  });

  it("refuses an unknown grouping and swapped dates", async () => {
    expect((await summary({ group_by: "city" })).isError).toBe(true);
    expect((await summary({ group_by: "month", from: "2026-03-01", to: "2026-01-01" })).isError).toBe(true);
  });
});
