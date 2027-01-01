import { createMessageBatch } from "cloudflare:test";
import { env, tracing } from "cloudflare:workers";
import { Client } from "pg";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { IMPORT_QUEUE } from "../src/import-consumer";
import worker from "../src/index";
import { seedSales } from "./fixture";
import { callOnce, callTool, companyOf, signToken, signUp } from "./oauth";

// Logs and spans (step 17, OBSERVABILITY.md). The runtime records nothing in
// tests, so a stand-in span keeps what the code would have sent.

let admin = "";
let orgId = "";

beforeAll(async () => {
  const { userId } = await signUp("observability");
  orgId = await companyOf(userId);
  await seedSales(orgId);
  admin = await signToken({ sub: userId, org_id: orgId });
});
afterEach(() => vi.restoreAllMocks());

interface Kept {
  name: string;
  attributes: Record<string, unknown>;
  status?: string;
}

/** Runs the work and returns its spans and its audit lines. */
async function watch(work: () => Promise<unknown>) {
  const spans: Kept[] = [];
  vi.spyOn(tracing, "enterSpan").mockImplementation(((name: string, run: (span: unknown) => unknown) => {
    const kept: Kept = { name, attributes: {} };
    spans.push(kept);
    const span = {
      setAttribute: (key: string, value: unknown) => ((kept.attributes[key] = value), span),
      setAttributes: (more: object) => (Object.assign(kept.attributes, more), span),
      setStatus: ({ code }: { code: string }) => ((kept.status = code), span),
    };
    return run(span);
  }) as never);
  const written = (["log", "warn", "error"] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}));
  await work();
  const text = written.flatMap((spy) => spy.mock.calls).map(([line]) => String(line));
  const audit = text.filter((line) => line.startsWith("{")).map((line) => JSON.parse(line) as Record<string, unknown>).filter((line) => line.event === "audit");
  return { spans, audit, everything: JSON.stringify(spans) + text.join("\n"), named: (name: string) => spans.filter((span) => span.name === name) };
}

describe("spans", () => {
  it("show a tool call, its database work and the same request id as the log", async () => {
    const seen = await watch(() => callOnce(admin, "list_orders", { customer: "Shop A" }));
    expect(seen.named("mcp.request")).toMatchObject([{ attributes: { "mcp.action": "list_orders", "app.org_id": orgId, "app.request_id": seen.audit[0].requestId, "app.result": "ok" } }]);
    expect(seen.named("db.transaction")[0]).toMatchObject({ attributes: { "app.org_id": orgId, "db.read_only": true } });
    expect(seen.named("db.connect").length).toBeGreaterThan(0);
    expect(seen.everything).not.toContain("Shop A");
  });

  it("show each queue message and how often it was tried", async () => {
    const batch = createMessageBatch(IMPORT_QUEUE, [{ id: "m-1", timestamp: new Date(), attempts: 2, body: { not: "ours" } }]);
    const seen = await watch(() => worker.queue(batch as MessageBatch<never>, env));
    expect(seen.named("queue.process")).toMatchObject([{ attributes: { "messaging.destination.name": IMPORT_QUEUE, "messaging.message.id": "m-1", "app.attempts": 2 } }]);
  });

  it("are made only in src/trace.ts", () => {
    const sources = import.meta.glob<string>("../src/**/*.ts", { query: "?raw", import: "default", eager: true });
    for (const [file, source] of Object.entries(sources)) {
      if (file !== "../src/trace.ts") expect(source, file).not.toMatch(/\btracing\b|\b(enterSpan|startSpan|startActiveSpan)\(/);
    }
  });
});

describe("a failure of our own", () => {
  const broken = () => Object.assign(new Error("password hunter2 for Shop A"), { code: "57P01" });

  it("is 'failed' with its error type, never 'refused', and keeps the error's text out", async () => {
    vi.spyOn(Client.prototype, "connect").mockImplementation((async () => Promise.reject(broken())) as never);
    const seen = await watch(() => callOnce(admin, "list_orders", {}));
    expect(seen.audit).toMatchObject([{ action: "list_orders", result: "failed", errorType: "57P01" }]);
    expect(seen.named("db.connect")[0]).toMatchObject({ status: "error", attributes: { "error.type": "57P01" } });
    expect(seen.everything).not.toMatch(/hunter2|Shop A/);
  });

  it("shows which service broke: the queue, or the Workflow", async () => {
    vi.spyOn(env.ORDER_IMPORTS, "sendBatch").mockRejectedValue(broken());
    const csv = "order_ref,order_date,customer,product,quantity,unit_price\nOB-1,2026-03-01,Shop A,Green Tea,1,";
    const queue = await watch(() => callTool(admin, "bulk_import_orders", { csv }));
    expect(queue.named("queue.send")).toMatchObject([{ status: "error" }]);
    expect(queue.audit.at(-1)).toMatchObject({ action: "bulk_import_orders", result: "failed", errorType: "57P01" });
    vi.restoreAllMocks();

    vi.spyOn(env.SALES_REPORTS, "create").mockRejectedValue(broken());
    const flow = await watch(() => callOnce(admin, "start_sales_report", { year: 2026 }));
    expect(flow.named("workflow.create")).toMatchObject([{ status: "error" }]);
    expect(flow.audit).toMatchObject([{ action: "start_sales_report", result: "failed", errorType: "57P01" }]);
  });

  it("leaves a normal refusal alone", async () => {
    const seen = await watch(() => callOnce(admin, "create_order", { customer: "Nobody Here", items: [{ product: "Cake", quantity: 1 }] }));
    expect(seen.audit).toMatchObject([{ result: "refused" }]);
    expect(seen.audit[0]).not.toHaveProperty("errorType");
  });
});
