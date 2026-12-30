// Events connected to tasks and widgets (step 15, instruction 5): an event's
// description and the event-response skill tell the model which tool to call,
// order.created leads to the orders-table widget, and sales.threshold_reached
// leads to a generate_sales_report task (whose task-status widget the host shows).
import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EVENTS_QUEUE, type EventQueueMessage } from "../src/event-outbox";
import worker from "../src/index";
import { seedSales } from "./fixture";
import { asTasksClient, callTool, companyOf, connect, mcp, signUp } from "./oauth";
import { asOwnerFor } from "./test-env";
import { withWillingEndpoint } from "./webhook-endpoint";

const secret = () => `whsec_${btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))}`;

async function newCompany(name: string, threshold?: number) {
  const user = await signUp(name);
  const orgId = await companyOf(user.userId);
  await seedSales(orgId);
  if (threshold !== undefined) {
    await asOwnerFor(orgId, (client) =>
      client.query(`insert into company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_by) values ($1, 'PKR', 7, $2, $3)`, [
        orgId,
        threshold,
        user.userId,
      ]),
    );
  }
  return { orgId, userId: user.userId, token: await connect(user.cookie) };
}

/** One MCP request; returns the JSON-RPC result or error. */
async function rpc(token: string, method: string, params: Record<string, unknown>, name?: string) {
  const response = await mcp(token, method, params, name);
  const text = await response.text();
  expect(response.status, text).toBe(200);
  // `any` because each method returns a different shape; the test checks the fields it needs.
  return JSON.parse(text).result as any;
}

/** Runs the events queue for the given messages (as the queue consumer would). */
async function deliver(bodies: unknown[]) {
  const batch = createMessageBatch(
    EVENTS_QUEUE,
    bodies.map((body, i) => ({ id: `msg-${i}-${crypto.randomUUID()}`, timestamp: new Date(), attempts: 1, body })),
  );
  const ctx = createExecutionContext();
  await worker.queue(batch as MessageBatch<never>, env);
  return getQueueResult(batch, ctx);
}

afterEach(() => vi.restoreAllMocks());

describe("events leading to tasks and widgets", () => {
  it("describes the suggested tool in each event and lists the event-response skill with the example flow", async () => {
    const company = await newCompany("event-flow-guide");

    const listed = await rpc(company.token, "events/list", {});
    const descriptions = Object.fromEntries(listed.events.map((e: { name: string; description: string }) => [e.name, e.description]));
    expect(descriptions["order.created"]).toContain("list_orders");
    expect(descriptions["order.created"]).toContain("orders-table");
    expect(descriptions["sales.threshold_reached"]).toContain("generate_sales_report");
    expect(descriptions["sales.threshold_reached"]).toContain("task-status");

    // The tools named by the events really show those widgets.
    const { tools } = await rpc(company.token, "tools/list", {});
    const uiOf = (name: string) => tools.find((t: { name: string }) => t.name === name)._meta.ui.resourceUri;
    expect(uiOf("list_orders")).toBe("ui://stockroom/orders-table.html");
    expect(uiOf("generate_sales_report")).toBe("ui://stockroom/task-status.html");
    expect(tools.find((t: { name: string }) => t.name === "list_orders").description).toContain("order.created");
    expect(tools.find((t: { name: string }) => t.name === "generate_sales_report").description).toContain("sales.threshold_reached");

    // The shared skill explains both flows and the end-to-end example, and is readable by a client.
    const skills = await rpc(company.token, "skills/list", {});
    const eventSkill = skills.skills.find((s: { uri: string }) => s.uri === "skill://event-response/SKILL.md");
    expect(eventSkill, "event-response skill is not listed").toBeDefined();
    expect(eventSkill.frontmatter.description).toContain("sales.threshold_reached");
    const read = await rpc(company.token, "resources/read", { uri: "skill://event-response/SKILL.md" }, "skill://event-response/SKILL.md");
    const text: string = read.contents[0].text;
    expect(text).toContain("Example flow: a monthly target crossed");
    expect(text).toContain("generate_sales_report");
    expect(text).toContain("list_orders");
    expect(text).toContain("orders-table");
    expect(text).toContain("task-status");
  });

  it("follows order.created to list_orders and the orders-table widget", async () => {
    const company = await newCompany("event-flow-order");
    vi.spyOn(env.EVENTS, "send").mockResolvedValue({ metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } } as never);

    // A poll client starts at "now", creates an order, then polls with its cursor.
    const start = await rpc(company.token, "events/poll", { name: "order.created", arguments: {}, cursor: null });
    const created = await callTool(company.token, "create_order", { customer: "Shop A", items: [{ product: "Cake", quantity: 1 }] });
    expect(created.isError).toBeFalsy();

    const polled = await rpc(company.token, "events/poll", { name: "order.created", arguments: {}, cursor: start.cursor });
    expect(polled.events).toHaveLength(1);
    const event = polled.events[0].data as { order_id: number; order_date: string; customer: string; total: number };
    expect(event).toMatchObject({ order_id: created.structuredContent.order_id, customer: "Shop A", total: 300 });

    // The model follows the event's description: list_orders for that date and customer.
    const shown = await callTool(company.token, "list_orders", {
      from: event.order_date,
      to: event.order_date,
      customer: event.customer,
      limit: 5,
    });
    expect(shown.isError).toBeFalsy();
    expect(shown.structuredContent.orders.map((o: { order_id: number }) => o.order_id)).toContain(event.order_id);
  });

  it("follows sales.threshold_reached to a report task in a Tasks client", async () => {
    const company = await newCompany("event-flow-report", 1000);
    const sent: EventQueueMessage[] = [];
    vi.spyOn(env.EVENTS, "send").mockImplementation(async (body) => {
      sent.push(body as EventQueueMessage);
      return { metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } } as never;
    });
    const webhookUrl = "https://hooks.example.com/threshold";
    const subscribed = await withWillingEndpoint(() =>
      rpc(company.token, "events/subscribe", {
        name: "sales.threshold_reached",
        arguments: {},
        delivery: { mode: "webhook", url: webhookUrl, secret: secret() },
        cursor: null,
      }),
    );
    expect(subscribed.resultType).toBe("complete");

    const delivered: { url: string; body: string }[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      delivered.push({ url: String(input), body: String(init?.body ?? "") });
      return new Response(null, { status: 200 });
    });

    // Two orders: 600, then 1200 crosses the 1000 threshold and emits the event.
    await callTool(company.token, "create_order", { customer: "Shop A", items: [{ product: "Cake", quantity: 2 }] });
    await callTool(company.token, "create_order", { customer: "Shop A", items: [{ product: "Cake", quantity: 2 }] });
    const queued = sent.flatMap((body, i) => ({ body, id: `msg-${i}-${crypto.randomUUID()}` }));
    const result = await deliver(queued.map((q) => q.body));
    expect(result.explicitAcks).toHaveLength(queued.length);

    const thresholdPost = delivered.find((d) => JSON.parse(d.body).name === "sales.threshold_reached");
    expect(thresholdPost, "no threshold webhook was delivered").toBeDefined();
    const occurrence = JSON.parse(thresholdPost!.body) as { eventId: string; data: { month: string; total: number; threshold: number } };
    expect(occurrence.data).toEqual({ month: expect.stringMatching(/^\d{4}-\d{2}$/), total: 1200, threshold: 1000 });

    // The model follows the event to generate_sales_report for that month. A Tasks
    // client gets a task handle; the host shows the task-status widget for it.
    const started = await asTasksClient(company.token, "tools/call", {
      name: "generate_sales_report",
      arguments: { from: occurrence.data.month, months: 1 },
    });
    expect(started.error).toBeUndefined();
    expect(started.result).toMatchObject({ resultType: "task", status: "working" });
    expect(started.result.taskId).toMatch(/^[0-9a-f-]{36}$/);

    const task = await asTasksClient(company.token, "tasks/get", { taskId: started.result.taskId });
    expect(task.error).toBeUndefined();
    expect(task.result.taskId).toBe(started.result.taskId);
    expect(["working", "completed", "input_required"]).toContain(task.result.status);
  });
});
