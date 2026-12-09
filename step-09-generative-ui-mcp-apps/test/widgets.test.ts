// The widget build reaches the client: every built widget is listed and read
// through /mcp as an MCP Apps UI resource, self-contained, and with no
// company data in it (the HTML is the same for everyone; data comes only in
// tool results).
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { beforeAll, describe, expect, it } from "vitest";
import { WIDGET_HTML } from "../dist/widgets/index";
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
