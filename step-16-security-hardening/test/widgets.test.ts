/// <reference types="vite/client" />
// The widget build reaches the client: every built widget is listed and read
// through /mcp as an MCP Apps UI resource, self-contained, and with no
// company data in it (the HTML is the same for everyone; data comes only in
// tool results), the tools that show them, and the OrderForm round trip.
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { beforeAll, describe, expect, it } from "vitest";
import { WIDGET_HTML } from "../dist/widgets/index";
import { listOrdersResult, RESULT_BUDGET } from "../src/order-tools";
import type { CreatedOrder, CreateOrderArgs, Order, OrderFormData } from "../src/order-shapes";
import { widgetUri } from "../src/widgets";
import { seedSales } from "./fixture";
import { callTool, companyOf, connect, mcp, signUp } from "./oauth";

let token = "";
let orgId = "";

beforeAll(async () => {
  const user = await signUp("widgets");
  orgId = await companyOf(user.userId);
  token = await connect(user.cookie);
});

async function rpc(method: string, params: Record<string, unknown>, name?: string) {
  const response = await mcp(token, method, params, name);
  const text = await response.text();
  expect(response.status, text).toBe(200);
  // `any` because resources/list and resources/read return different shapes.
  return JSON.parse(text).result as any;
}

describe("stored text in widgets", () => {
  it("is only ever drawn by React, which escapes it: no widget writes raw HTML or builds a link", () => {
    const sources = import.meta.glob<string>("../widgets/**/*.{ts,tsx}", { query: "?raw", import: "default", eager: true });
    expect(Object.keys(sources).length).toBeGreaterThan(5);
    for (const [file, source] of Object.entries(sources)) {
      expect(source, file).not.toMatch(/dangerouslySetInnerHTML|innerHTML|outerHTML|insertAdjacentHTML|document\.write|srcDoc|href=|openLink/);
    }
  });
});

describe("widgets as ui:// resources", () => {
  const names = Object.keys(WIDGET_HTML) as (keyof typeof WIDGET_HTML)[];

  it("the build made at least the orders table", () => {
    expect(names).toContain("orders-table");
  });

  it("lists every widget with the MCP Apps MIME type", async () => {
    const { resources } = await rpc("resources/list", {});
    for (const name of names) {
      const listed = resources.find((r: { uri: string }) => r.uri === widgetUri(name));
      expect(listed, `${name} is not listed`).toBeDefined();
      expect(listed.mimeType).toBe(RESOURCE_MIME_TYPE);
    }
  });

  it.each(names)("reads %s as one self-contained HTML file with no company data", async (name) => {
    const uri = widgetUri(name);
    const { contents } = await rpc("resources/read", { uri }, uri);
    expect(contents).toHaveLength(1);
    expect(contents[0].mimeType).toBe(RESOURCE_MIME_TYPE);
    const html: string = contents[0].text;
    expect(html.startsWith("<!doctype html>")).toBe(true);
    // The script is inline: the iframe's CSP would block a script or stylesheet from elsewhere.
    expect(html).toContain("<script type=\"module\"");
    expect(html).not.toMatch(/<script[^>]+\bsrc=/);
    expect(html).not.toMatch(/<link[^>]+rel="stylesheet"/);
    // The same HTML for every company: nothing about the caller is in it.
    expect(html).not.toContain(orgId);
    expect(html).toBe(WIDGET_HTML[name]);
  });
});

describe("list_orders shows the OrdersTable widget", () => {
  it("names the orders-table resource in the tool's _meta, the standard way and the legacy way", async () => {
    const { tools } = await rpc("tools/list", {});
    const tool = tools.find((t: { name: string }) => t.name === "list_orders");
    expect(tool._meta.ui.resourceUri).toBe(widgetUri("orders-table"));
    // registerAppTool also fills the older key, for hosts that still read it.
    expect(tool._meta["ui/resourceUri"]).toBe(widgetUri("orders-table"));
    // Everything else about the tool is unchanged.
    expect(tool.annotations.readOnlyHint).toBe(true);
    expect(tool.outputSchema.properties).toHaveProperty("orders");
    expect(tool.description).toContain("orders table");
  });

  it("exactly six tools show a widget: three for orders and sales, three for the sales report", async () => {
    const { tools } = await rpc("tools/list", {});
    const shown = Object.fromEntries(
      tools.filter((t: { _meta?: { ui?: unknown } }) => t._meta?.ui).map((t: { name: string; _meta: { ui: { resourceUri: string } } }) => [t.name, t._meta.ui.resourceUri]),
    );
    expect(shown).toEqual({
      list_orders: widgetUri("orders-table"),
      get_sales_summary: widgetUri("sales-chart"),
      open_order_form: widgetUri("order-form"),
      // Step 14: the TaskStatus widget, for every way of starting or following a report.
      start_sales_report: widgetUri("task-status"),
      generate_sales_report: widgetUri("task-status"),
      get_report_status: widgetUri("task-status"),
    });
    // create_order has no widget of its own: the form calls it.
    const create = tools.find((t: { name: string }) => t.name === "create_order");
    expect(create._meta?.ui).toBeUndefined();
    expect(create.annotations.readOnlyHint).toBe(false);
    // open_order_form only reads: the order is recorded by create_order.
    expect(tools.find((t: { name: string }) => t.name === "open_order_form").annotations.readOnlyHint).toBe(true);
  });
});

describe("descriptions that let the model pick the right widget", () => {
  // The model chooses a tool from its description alone. Each widget tool must
  // open with what it shows and send the other two kinds of request elsewhere.
  const WIDGET_TOOLS = {
    list_orders: { shows: "Shows an interactive orders table", elsewhere: ["get_sales_summary", "open_order_form"] },
    get_sales_summary: { shows: "Shows a bar chart", elsewhere: ["list_orders", "open_order_form"] },
    open_order_form: { shows: "Shows a new-order form", elsewhere: ["list_orders", "get_sales_summary", "create_order"] },
  } as const;

  it.each(Object.entries(WIDGET_TOOLS))("%s says what it shows first and names the other tools", async (name, { shows, elsewhere }) => {
    const { tools } = await rpc("tools/list", {});
    const description: string = tools.find((t: { name: string }) => t.name === name).description;
    expect(description.startsWith(shows)).toBe(true);
    for (const other of elsewhere) expect(description).toContain(other);
  });

  it("sends the charted questions from answer_business_question to get_sales_summary, and orders to list_orders", async () => {
    const { tools } = await rpc("tools/list", {});
    const description: string = tools.find((t: { name: string }) => t.name === "answer_business_question").description;
    expect(description).toContain("prefer get_sales_summary");
    expect(description).toContain("list_orders");
  });

  it("tells the model not to record an order twice after the form", async () => {
    const { tools } = await rpc("tools/list", {});
    const describe = (n: string): string => tools.find((t: { name: string }) => t.name === n).description;
    expect(describe("open_order_form")).toContain("don't call create_order after it");
    expect(describe("create_order")).toContain("never call it again for an order the form recorded");
  });
});

describe("OrderForm: open_order_form, then create_order called back through the host", () => {
  // A fresh company with the fixture's catalog (Shop A, Shop B; Green Tea 700, Black Tea 500, Crisps 100, Cake 300).
  let formToken = "";
  let formOrg = "";
  let strangerToken = "";

  beforeAll(async () => {
    const owner = await signUp("form-owner");
    formOrg = await companyOf(owner.userId);
    await seedSales(formOrg);
    formToken = await connect(owner.cookie);
    strangerToken = await connect((await signUp("form-stranger")).cookie);
  });

  it("lists the company's own customers and products, by name, sorted", async () => {
    const result = await callTool(formToken, "open_order_form");
    expect(result.isError).toBeFalsy();
    const form = result.structuredContent as OrderFormData;
    expect(form.customers.map((c) => c.name)).toEqual(["Shop A", "Shop B"]);
    expect(form.customers[0]).toEqual({ name: "Shop A", email: null, city: expect.any(String) });
    expect(form.products.map((p) => [p.name, p.list_price])).toEqual([
      ["Black Tea", 500],
      ["Cake", 300],
      ["Crisps", 100],
      ["Green Tea", 700],
    ]);
    expect(form.moreCustomers).toBe(false);
    // Neither the text nor the data holds an email: every name here is enough on its own.
    expect(result.content[0].text).toContain("Shop A");
    expect(JSON.stringify(result)).not.toContain("@shop.example");
  });

  it("records the order the widget sends: the same tools/call the host makes for app.callServerTool", async () => {
    // Exactly the arguments OrderForm builds when a name isn't enough: the customer by email, one line per product.
    const args: CreateOrderArgs = { customer: "a@shop.example", items: [{ product: "Green Tea", quantity: 2 }, { product: "Crisps", quantity: 3 }] };
    const result = await callTool(formToken, "create_order", args);
    expect(result.isError).toBeFalsy();
    const order = result.structuredContent as CreatedOrder;
    expect(order.customer).toBe("Shop A");
    expect(order.total).toBe(2 * 700 + 3 * 100);
    const listed = await callTool(formToken, "list_orders", { limit: 1 });
    expect(listed.structuredContent.orders[0].order_id).toBe(order.order_id);
  });

  it("refuses the same call from another company: the form's email means nothing there", async () => {
    const result = await callTool(strangerToken, "create_order", { customer: "a@shop.example", items: [{ product: "Green Tea", quantity: 1 }] });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/^No customer called/);
    // And its own form shows none of the first company's customers.
    const form = (await callTool(strangerToken, "open_order_form")).structuredContent as OrderFormData;
    expect(form.customers).toEqual([]);
  });
});

describe("list_orders keeps its result under the hosts' size cap", () => {
  const order = (id: number, items: string): Order => ({ order_id: id, order_date: "2026-03-01", customer: "Khyber Wholesale", city: "Peshawar", items, total: 10 });
  const matching = { orders: 1000, revenue: 10_000 };

  it("a normal page is returned whole", () => {
    const rows = Array.from({ length: 51 }, (_, i) => order(1000 - i, "Green Tea x2, Crisps x10"));
    const result = listOrdersResult(rows, 50, matching, false);
    expect(result.structuredContent.orders).toHaveLength(50);
    expect(result.structuredContent.nextCursor).not.toBeNull();
  });

  it("a page too big for the cap gets shorter, and its cursor continues right after the last order kept", () => {
    // 20 products with 100-character names per order: 50 of these are far over the cap.
    const items = Array.from({ length: 20 }, (_, i) => `${"P".repeat(95)}${String(i).padStart(2, "0")} x9`).join(", ");
    const rows = Array.from({ length: 51 }, (_, i) => order(1000 - i, items));
    const result = listOrdersResult(rows, 50, matching, false);

    expect(JSON.stringify(result).length).toBeLessThanOrEqual(RESULT_BUDGET);
    const kept = result.structuredContent.orders;
    expect(kept.length).toBeGreaterThan(0);
    expect(kept.length).toBeLessThan(50);
    // Orders are kept whole, never cut.
    expect(kept.every((o) => o.items === items)).toBe(true);
    const cursor = JSON.parse(atob(result.structuredContent.nextCursor!.replaceAll("-", "+").replaceAll("_", "/")));
    expect(cursor).toEqual({ d: "2026-03-01", id: kept.at(-1)!.order_id });
    expect(result.content[0].text).toContain(`Showing ${kept.length}`);
  });
});

// Step 14, instruction 5: the TaskStatus widget shows a report's progress, then the report.
describe("the TaskStatus widget", () => {
  it("is built and asks the server only through get_report_status, with no domain of its own", () => {
    const html = WIDGET_HTML["task-status"];
    expect(html).toBeDefined();
    // The one tool it calls while a report is built, through the host with the user's token.
    expect(html).toContain("get_report_status");
    // No other tool, and no address outside the host: the iframe's CSP would block it anyway.
    for (const other of ["approve_report", "start_sales_report", "generate_sales_report"]) expect(html).not.toContain(`"${other}"`);
    // React's error messages link to github.com; the widget itself names no server of ours or Neon's.
    expect(html).not.toMatch(/https?:\/\/[a-z0-9.-]+\.(workers\.dev|neon\.tech)\b/i);
  });

  it("the report tools keep their output schemas, so the widget can rely on the same shape", async () => {
    const { tools } = await rpc("tools/list", {});
    const status = tools.find((t: { name: string }) => t.name === "get_report_status");
    expect(status.description.startsWith("Shows a sales report card")).toBe(true);
    expect(Object.keys(status.outputSchema.properties)).toEqual(
      expect.arrayContaining(["status", "months_read", "months_total", "current_step", "period", "summary", "next_step"]),
    );
    const start = tools.find((t: { name: string }) => t.name === "start_sales_report");
    expect(Object.keys(start.outputSchema.properties)).toEqual(expect.arrayContaining(["report_id", "status", "months", "period"]));
    // generate_sales_report has no outputSchema (a task or a started report), so the widget reads either shape.
    expect(tools.find((t: { name: string }) => t.name === "generate_sales_report").outputSchema).toBeUndefined();
  });

  it("gets the same answer the widget asks for every few seconds: the caller's own report, by id", async () => {
    await seedSales(orgId);
    const started = await callTool(token, "start_sales_report", { year: 2026 });
    expect(started.structuredContent).toMatchObject({ status: "running", period: "2026", months: 12 });
    // This is the call the widget makes with app.callServerTool while the report is built.
    const polled = await callTool(token, "get_report_status", { report_id: started.structuredContent.report_id });
    expect(polled.isError).toBeFalsy();
    expect(polled.structuredContent).toMatchObject({ report_id: started.structuredContent.report_id, months_total: 12 });
    expect(["running", "awaiting_approval"]).toContain(polled.structuredContent.status);

    // Another company's user polling the same id gets "no report", never the report.
    const outsider = await connect((await signUp("widgets-outsider")).cookie);
    const theirs = await callTool(outsider, "get_report_status", { report_id: started.structuredContent.report_id });
    expect(theirs.isError).toBe(true);
    expect(JSON.stringify(theirs)).not.toContain(orgId);
  });
});
