import { beforeAll, describe, expect, it } from "vitest";
import { seedSales } from "./fixture";
import { callTool, companyOf, connect, mcp, signUp } from "./oauth";
import { asOwnerFor } from "./test-env";

// The fixture's catalog: Green Tea 700, Black Tea 500, Crisps 100, Cake 300;
// customers Shop A (a@shop.example) and Shop B (b@shop.example); orders 1 to 3.
let token = "";
let company = "";
let colleagueToken = "";
beforeAll(async () => {
  const owner = await signUp("draft-writer");
  company = await companyOf(owner.userId);
  await seedSales(company);
  token = await connect(owner.cookie);
  // Another person in another company: the draft is per person.
  colleagueToken = await connect((await signUp("draft-other")).cookie);
});

const call = (tool: string, args: Record<string, unknown> = {}, as = token) => callTool(as, tool, args);

const query = <T>(sql: string, values: unknown[]) =>
  asOwnerFor(company, async (client) => (await client.query(sql, values)).rows as T[]);
const orderCount = async () => (await query<{ n: number }>("select count(*)::int as n from orders where org_id = $1", [company]))[0].n;

describe("the draft order", () => {
  it("is built over several calls, then recorded once and emptied", async () => {
    await call("clear_draft");
    const before = await orderCount();

    expect((await call("add_to_draft", { items: [{ product: "Green Tea", quantity: 2 }] })).isError).toBeFalsy();
    // Same product, other spelling: the quantities add up on one line.
    expect((await call("add_to_draft", { items: [{ product: "green tea", quantity: 3 }, { product: "Crisps", quantity: 4 }] })).isError).toBeFalsy();
    const named = await call("add_to_draft", { customer: "Shop A" });
    expect(named.structuredContent).toMatchObject({
      customer: "Shop A",
      items: [
        { product: "Green Tea", quantity: 5 },
        { product: "Crisps", quantity: 4 },
      ],
    });

    // The draft survives between calls: a later call sees it.
    const viewed = await call("view_draft");
    expect(viewed.structuredContent.items).toHaveLength(2);
    expect(viewed.content[0].text).toContain("submit_draft");
    // Nothing is recorded while it is a draft.
    expect(await orderCount()).toBe(before);

    const submitted = await call("submit_draft");
    expect(submitted.isError, submitted.content[0].text).toBeFalsy();
    expect(submitted.structuredContent).toMatchObject({
      customer: "Shop A",
      items: [
        { product: "Green Tea", quantity: 5, unit_price: 700, line_total: 3500 },
        { product: "Crisps", quantity: 4, unit_price: 100, line_total: 400 },
      ],
      total: 3900,
    });
    expect(await orderCount()).toBe(before + 1);
    const [row] = await query<{ total: number }>(
      "select sum(quantity * unit_price)::float8 as total from order_items where org_id = $1 and order_id = $2",
      [company, submitted.structuredContent.order_id],
    );
    expect(row.total).toBe(3900);

    // The draft was emptied after the order was saved, so a second submit records nothing.
    expect((await call("view_draft")).structuredContent).toEqual({ customer: null, items: [], updatedAt: null });
    const again = await call("submit_draft");
    expect(again.isError).toBe(true);
    expect(again.content[0].text).toContain("empty");
    expect(await orderCount()).toBe(before + 1);
  });

  it("refuses to submit without a customer, and keeps the draft", async () => {
    await call("clear_draft");
    await call("add_to_draft", { items: [{ product: "Cake", quantity: 1 }] });
    const result = await call("submit_draft");
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("no customer");
    expect((await call("view_draft")).structuredContent.items).toEqual([{ product: "Cake", quantity: 1 }]);
  });

  it("saves nothing and keeps the draft when a name is wrong, so the user can fix it and submit again", async () => {
    await call("clear_draft");
    const before = await orderCount();
    await call("add_to_draft", { customer: "Shop B", items: [{ product: "Cake", quantity: 2 }, { product: "Caviar", quantity: 1 }] });

    const wrong = await call("submit_draft");
    expect(wrong.isError).toBe(true);
    expect(wrong.content[0].text).toContain("No product called 'Caviar'");
    expect(await orderCount()).toBe(before);
    // The draft is still there, and no longer held by the failed submit: it can be changed and cleared.
    expect((await call("view_draft")).structuredContent.items).toHaveLength(2);

    await call("clear_draft");
    await call("add_to_draft", { customer: "Shop B", items: [{ product: "Cake", quantity: 2 }] });
    const fixed = await call("submit_draft");
    expect(fixed.isError, fixed.content[0].text).toBeFalsy();
    expect(fixed.structuredContent.total).toBe(600);
    expect(await orderCount()).toBe(before + 1);
  });

  it("refuses a line that would pass the limit for one product, and adds nothing", async () => {
    await call("clear_draft");
    await call("add_to_draft", { items: [{ product: "Crisps", quantity: 900 }] });
    const over = await call("add_to_draft", { items: [{ product: "Crisps", quantity: 200 }] });
    expect(over.isError).toBe(true);
    expect(over.content[0].text).toContain("at most 1000");
    expect((await call("view_draft")).structuredContent.items).toEqual([{ product: "Crisps", quantity: 900 }]);
  });

  it("needs a customer or a product to add", async () => {
    const empty = await call("add_to_draft", {});
    expect(empty.isError).toBe(true);
  });

  it("is cleared by clear_draft, which says when there was nothing to clear", async () => {
    await call("add_to_draft", { items: [{ product: "Cake", quantity: 1 }] });
    expect((await call("clear_draft")).structuredContent).toEqual({ cleared: true });
    expect((await call("clear_draft")).structuredContent).toEqual({ cleared: false });
  });

  it("belongs to one person: another person's draft is their own", async () => {
    await call("clear_draft");
    await call("add_to_draft", { customer: "Shop A", items: [{ product: "Green Tea", quantity: 1 }] });
    expect((await call("view_draft", {}, colleagueToken)).structuredContent.items).toEqual([]);
    await call("clear_draft", {}, colleagueToken);
    expect((await call("view_draft")).structuredContent.items).toEqual([{ product: "Green Tea", quantity: 1 }]);
  });

  it("marks each tool for what it does", async () => {
    const response = await mcp(token, "tools/list", {});
    const { result } = (await response.json()) as { result: { tools: { name: string; annotations?: Record<string, boolean> }[] } };
    const annotations = (name: string) => result.tools.find((t) => t.name === name)?.annotations;
    expect(annotations("add_to_draft")).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
    expect(annotations("view_draft")).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    expect(annotations("clear_draft")).toEqual({ readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false });
    expect(annotations("submit_draft")).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
  });
});
