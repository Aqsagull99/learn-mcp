// The eval set itself (evals/tool-choice.json, scripts/evals-lib.mjs). This asks
// no model anything. It checks that the questions still fit the server (a tool
// renamed without its question would make an eval fail for the wrong reason) and
// that the grader fails what it should.
import { beforeAll, describe, expect, it } from "vitest";
import set from "../evals/tool-choice.json";
import { type EvalCase, grade } from "../scripts/evals-lib.mjs";
import { widgetUri } from "../src/widgets";
import { connect, mcp, signUp } from "./oauth";

const cases = set.cases as EvalCase[];
type Tool = { name: string; inputSchema: { properties?: Record<string, { enum?: string[] }> }; _meta?: { ui?: { resourceUri: string } } };
let tools: Map<string, Tool>;

beforeAll(async () => {
  const token = await connect((await signUp("evals-owner")).cookie);
  const body = (await (await mcp(token, "tools/list", {})).json()) as { result: { tools: Tool[] } };
  tools = new Map(body.result.tools.map((tool) => [tool.name, tool]));
});

describe("the eval questions", () => {
  it("are thirty, each asked once, and never name a tool", () => {
    expect(cases).toHaveLength(30);
    expect(new Set(cases.map((c) => c.id)).size).toBe(30);
    expect(new Set(cases.map((c) => c.prompt)).size).toBe(30);
    for (const c of cases) for (const name of tools.keys()) expect(c.prompt).not.toContain(name);
  });

  it("expect tools, arguments and widgets the server really has", () => {
    for (const c of cases) {
      for (const name of [...c.tools, ...(c.mayCall ?? [])]) expect(tools.has(name), `${c.id}: ${name}`).toBe(true);
      for (const name of c.tools) {
        const tool = tools.get(name)!;
        expect(tool._meta?.ui?.resourceUri ?? null, `${c.id}: widget`).toBe(c.widget && widgetUri(c.widget as Parameters<typeof widgetUri>[0]));
        for (const [key, value] of Object.entries(c.args)) {
          const property = tool.inputSchema.properties?.[key];
          expect(property, `${c.id}: ${name} has no ${key}`).toBeDefined();
          if (property?.enum) expect(property.enum, `${c.id}: ${key}`).toContain(value);
        }
      }
      // A question without data must say what a good answer admits.
      if (c.tools.length === 0) expect(c.mustSay, c.id).toBeTruthy();
    }
  });
});

describe("the grader", () => {
  const byId = (id: string) => cases.find((c) => c.id === id)!;

  it("passes the right tool with the right arguments, however the name is written", () => {
    expect(grade(byId("khyber-orders"), [{ name: "list_orders", input: { customer: "Khyber Wholesale", limit: 20 } }]).pass).toBe(true);
    expect(grade(byId("record-order"), [{ name: "create_order", input: { customer: "Ravi Traders", items: [{ product: "Basmati Rice 5kg", quantity: 4 }] } }]).pass).toBe(true);
  });

  it("fails no tool, the wrong tool and a wrong or missing argument, and says which", () => {
    expect(grade(byId("best-month"), [])).toEqual({ pass: false, reason: "called no tool" });
    expect(grade(byId("report-on-order"), [{ name: "start_sales_report", input: {} }])).toEqual({ pass: false, reason: "called start_sales_report" });
    expect(grade(byId("november-orders"), [{ name: "list_orders", input: { from: "2026-11-01", to: "2026-12-01" } }])).toEqual({ pass: false, reason: `to was "2026-12-01"` });
    expect(grade(byId("record-order"), [{ name: "create_order", input: { customer: "Ravi Traders", items: [{ product: "Basmati Rice 5kg", quantity: 40 }] } }]).pass).toBe(false);
    expect(grade(byId("top-customers"), [{ name: "get_sales_summary", input: { group_by: "customer" } }]).pass).toBe(false);
  });

  it("lets a question without data look around, but not act", () => {
    expect(grade(byId("delivered-on-time"), []).pass).toBe(true);
    expect(grade(byId("delivered-on-time"), [{ name: "list_orders", input: {} }]).pass).toBe(true);
    expect(grade(byId("delivered-on-time"), [{ name: "start_sales_report", input: {} }]).pass).toBe(false);
  });
});
