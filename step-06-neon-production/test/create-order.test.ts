import { beforeAll, describe, expect, it } from "vitest";
import { withClient, withTransaction } from "../src/db";
import { seedSales } from "./fixture";
import { callTool, companyOf, connect, mcp, signUp } from "./oauth";
import { ownerUrl } from "./test-env";

// The fixture's catalog: Green Tea 700, Black Tea 500, Crisps 100, Cake 300;
// customers Shop A (a@shop.example) and Shop B (b@shop.example); orders 1 to 3.
let token = "";
let userId = "";
let company = "";
let strangerToken = "";
beforeAll(async () => {
  const owner = await signUp("order-writer");
  userId = owner.userId;
  company = await companyOf(owner.userId);
  await seedSales(company);
  token = await connect(owner.cookie);
  strangerToken = await connect((await signUp("order-stranger")).cookie);
});

const create = (args: Record<string, unknown>, as = token) => callTool(as, "create_order", args);

/** Reads as the owner, straight from the database, not through the tools. */
const query = <T>(sql: string, values: unknown[]) =>
  withClient(ownerUrl, async (client) => (await client.query(sql, values)).rows as T[]);
const orderCount = async () => (await query<{ n: number }>("select count(*)::int as n from orders where org_id = $1", [company]))[0].n;

describe("create_order", () => {
  it("records the order and its lines, priced at today's list price", async () => {
    const result = await create({ customer: "shop a", items: [{ product: "green tea", quantity: 2 }, { product: "Crisps", quantity: 3 }] });
    expect(result.isError).toBeFalsy();
    const order = result.structuredContent;
    expect(order).toMatchObject({
      customer: "Shop A",
      order_date: new Date().toISOString().slice(0, 10),
      items: [
        { line_no: 1, product: "Green Tea", quantity: 2, unit_price: 700, line_total: 1400 },
        { line_no: 2, product: "Crisps", quantity: 3, unit_price: 100, line_total: 300 },
      ],
      total: 1700,
    });

    // What is really in the database, including who recorded it.
    const [row] = await query<{ customer_id: number; created_by: string }>(
      "select customer_id, created_by from orders where org_id = $1 and order_id = $2",
      [company, order.order_id],
    );
    expect(row).toEqual({ customer_id: 1, created_by: userId });
    const lines = await query("select line_no, product_id, quantity, unit_price::float8 as unit_price from order_items where org_id = $1 and order_id = $2 order by line_no", [company, order.order_id]);
    expect(lines).toEqual([
      { line_no: 1, product_id: 1, quantity: 2, unit_price: 700 },
      { line_no: 2, product_id: 3, quantity: 3, unit_price: 100 },
    ]);

    // It is the newest order, and list_orders sees it.
    const listed = await callTool(token, "list_orders", { limit: 1 });
    expect(listed.structuredContent.orders[0]).toMatchObject({ order_id: order.order_id, total: 1700 });
  });

  it("keeps the price an order was sold at when the list price changes later", async () => {
    const { structuredContent: order } = await create({ customer: "b@shop.example", items: [{ product: "Cake", quantity: 1 }] });
    expect(order.items[0].unit_price).toBe(300);

    await query("update products set list_price = 350 where org_id = $1 and name = 'Cake'", [company]);
    const [line] = await query<{ unit_price: number }>("select unit_price::float8 as unit_price from order_items where org_id = $1 and order_id = $2", [company, order.order_id]);
    expect(line.unit_price).toBe(300);

    // A new order takes the new price.
    const later = await create({ customer: "Shop B", items: [{ product: "Cake", quantity: 1 }] });
    expect(later.structuredContent.items[0].unit_price).toBe(350);
  });

  it("refuses an unknown customer or product, says what to do, and saves nothing", async () => {
    const before = await orderCount();

    const noCustomer = await create({ customer: "Shop Z", items: [{ product: "Cake", quantity: 1 }] });
    expect(noCustomer.isError).toBe(true);
    expect(noCustomer.content[0].text).toContain("No customer called 'Shop Z'");

    const noProduct = await create({ customer: "Shop A", items: [{ product: "Cake", quantity: 1 }, { product: "Caviar", quantity: 1 }] });
    expect(noProduct.isError).toBe(true);
    expect(noProduct.content[0].text).toContain("No product called 'Caviar'");
    expect(noProduct.content[0].text).toContain("no order was recorded");

    expect(await orderCount()).toBe(before);
  });

  it("answers another company's customer exactly like a missing one", async () => {
    // Shop A exists, but in the first company. To a stranger it simply isn't there.
    const theirs = await create({ customer: "Shop A", items: [{ product: "Cake", quantity: 1 }] }, strangerToken);
    const missing = await create({ customer: "Shop Q", items: [{ product: "Cake", quantity: 1 }] }, strangerToken);
    expect(theirs.isError).toBe(true);
    expect(theirs.content[0].text.replace("Shop A", "X")).toBe(missing.content[0].text.replace("Shop Q", "X"));
  });

  it("checks every input before touching the database", async () => {
    const before = await orderCount();
    const bad: Record<string, unknown>[] = [
      { customer: "Shop A", items: [] },
      { customer: "Shop A", items: [{ product: "Cake", quantity: 0 }] },
      { customer: "Shop A", items: [{ product: "Cake", quantity: 1.5 }] },
      { customer: "Shop A", items: [{ product: "Cake", quantity: 1001 }] },
      { customer: "Shop A", items: [{ product: "Cake", quantity: 1 }, { product: "cake", quantity: 2 }] },
      { customer: "Shop A", items: Array.from({ length: 21 }, (_, i) => ({ product: `P${i}`, quantity: 1 })) },
      { customer: "", items: [{ product: "Cake", quantity: 1 }] },
      // The price is never the model's to choose, and the company never comes from input.
      { customer: "Shop A", items: [{ product: "Cake", quantity: 1, unit_price: 1 }] },
      { customer: "Shop A", items: [{ product: "Cake", quantity: 1 }], orgId: company },
    ];
    for (const args of bad) {
      const result = await create(args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
    // A message the model can act on, not just "invalid".
    const duplicate = await create(bad[4]);
    expect(duplicate.content[0].text).toContain("add its quantities together");
    expect(await orderCount()).toBe(before);
  });

  it("is marked as a write that adds, not a read and not destructive", async () => {
    const response = await mcp(token, "tools/list", {});
    const { result } = (await response.json()) as { result: { tools: { name: string; annotations?: Record<string, boolean> }[] } };
    const tool = result.tools.find((t) => t.name === "create_order");
    expect(tool?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
  });
});

describe("withTransaction", () => {
  it("rolls back the order if a later statement fails", async () => {
    const before = await orderCount();
    const outcome = await withTransaction(ownerUrl, async (client) => {
      await client.query("insert into orders (org_id, customer_id, order_date) values ($1, 1, '2026-03-01')", [company]);
      // A line for a product that doesn't exist breaks the foreign key.
      await client.query(
        "insert into order_items (org_id, order_id, line_no, product_id, quantity, unit_price) values ($1, 999999, 1, 999, 1, 1)",
        [company],
      );
    }).then(() => "committed", (error: Error) => error.message);
    expect(outcome).toContain("foreign key");
    expect(await orderCount()).toBe(before);
  });
});
