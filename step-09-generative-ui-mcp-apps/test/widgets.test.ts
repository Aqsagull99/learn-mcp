// The widget build reaches the client: every built widget is listed and read
// through /mcp as an MCP Apps UI resource, self-contained, and with no
// company data in it (the HTML is the same for everyone; data comes only in
// tool results).
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { beforeAll, describe, expect, it } from "vitest";
import { WIDGET_HTML } from "../dist/widgets/index";
import { listOrdersResult, RESULT_BUDGET } from "../src/order-tools";
import type { Order } from "../src/order-shapes";
import { widgetUri } from "../src/widgets";
import { companyOf, connect, mcp, signUp } from "./oauth";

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

  it("only list_orders shows a widget so far", async () => {
    const { tools } = await rpc("tools/list", {});
    const withWidget = tools.filter((t: { _meta?: { ui?: unknown } }) => t._meta?.ui).map((t: { name: string }) => t.name);
    expect(withWidget).toEqual(["list_orders"]);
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
