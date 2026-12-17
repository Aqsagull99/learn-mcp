// bulk_import_orders (step 12, instruction 4): reading the CSV, the limits,
// who may import, what is recorded in Neon, and what is sent to the queue.
// The consumer that writes the orders is tested in test/import-consumer.test.ts.
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { CsvError, parseCsv } from "../src/csv";
import { type ImportMessage, importMessageSchema, MAX_IMPORT_ROWS, planImport, ROWS_PER_MESSAGE, sendGroups, toMessages } from "../src/import-shapes";
import { callTool, companyOf, connect, signUp } from "./oauth";
import { asOwnerFor } from "./test-env";

const HEADER = "order_ref,order_date,customer,product,quantity,unit_price";
const csv = (...rows: string[]) => [HEADER, ...rows].join("\n");
const TENANT = { orgId: "org_unit", userId: "user_unit", requestId: "req_unit" };

describe("parseCsv", () => {
  it("reads quoted fields with commas, quotes and new lines, CRLF endings and a byte order mark", () => {
    const records = parseCsv('﻿a,b\r\n"x, y","say ""hi"""\r\n"two\nlines",z\r\n');
    expect(records).toEqual([
      { row: 1, fields: ["a", "b"] },
      { row: 2, fields: ["x, y", 'say "hi"'] },
      { row: 3, fields: ["two\nlines", "z"] },
    ]);
  });

  it("skips blank lines but keeps counting rows, so errors point at the row Excel shows", () => {
    expect(parseCsv("a\n\n , \nb").map((r) => r.row)).toEqual([1, 4]);
  });

  it("refuses a quote that is never closed", () => {
    expect(() => parseCsv('a\n"open,b')).toThrow(CsvError);
  });
});

describe("planImport", () => {
  it("groups rows into orders by order_ref and keeps the CSV price or null for the list price", () => {
    const plan = planImport(
      csv(
        "A-1,2026-01-05,Shop A,Green Tea,2,450.50",
        "A-2,2026-01-06,Shop B,Black Tea,1,",
        "A-1,2026-01-05,shop a,Sugar 1kg,3,120",
      ),
    );
    expect(plan.rejected).toEqual([]);
    expect(plan.totalRows).toBe(3);
    expect(plan.orders).toEqual([
      {
        orderRef: "A-1",
        orderDate: "2026-01-05",
        customer: "Shop A",
        lines: [
          { rowNo: 2, product: "Green Tea", quantity: 2, unitPrice: 450.5 },
          { rowNo: 4, product: "Sugar 1kg", quantity: 3, unitPrice: 120 },
        ],
      },
      { orderRef: "A-2", orderDate: "2026-01-06", customer: "Shop B", lines: [{ rowNo: 3, product: "Black Tea", quantity: 1, unitPrice: null }] },
    ]);
  });

  it("rejects bad rows with a reason, and the whole order a bad row belongs to", () => {
    const future = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);
    const plan = planImport(
      csv(
        "B-1,2026-02-01,Shop A,Green Tea,2,",
        "B-1,2026-02-01,Shop A,Black Tea,two,", // bad quantity: B-1 is rejected whole
        "B-2,2026-02-30,Shop A,Green Tea,1,", // not a real date
        `B-3,${future},Shop A,Green Tea,1,`, // in the future
        "B-4,2026-02-01,Shop A,Green Tea,1,0", // price must be above 0
        "B-5,2026-02-01,Shop A,Green Tea,1,", // fine
        "B-6,2026-02-01,Shop A,Green Tea,1,",
        "B-6,2026-02-02,Shop A,Black Tea,1,", // another date in the same order
        ",2026-02-01,Shop A,Green Tea,1,", // no order_ref
        "B-7,2026-02-01,Shop A", // too few columns
      ),
    );
    expect(plan.orders.map((o) => o.orderRef)).toEqual(["B-5"]);
    const reasons = Object.fromEntries(plan.rejected.map((r) => [r.row, r.reason]));
    expect(Object.keys(reasons).map(Number)).toEqual([2, 3, 4, 5, 6, 8, 9, 10, 11]);
    expect(reasons[3]).toContain("quantity 'two' is not a whole number");
    expect(reasons[2]).toContain("because row 3 of the same order (B-1) has a problem");
    expect(reasons[4]).toContain("not a real date");
    expect(reasons[5]).toContain("in the future");
    expect(reasons[6]).toContain("unit_price must be above 0");
    expect(reasons[8]).toContain("same order_date and customer");
    expect(reasons[9]).toContain("same order_date and customer");
    expect(reasons[10]).toContain("order_ref is empty");
    expect(reasons[11]).toContain("has 3 columns instead of 6");
  });

  it("refuses the whole file for a wrong header, no rows or too many rows", () => {
    expect(() => planImport("ref,date,customer\nA,2026-01-01,Shop")).toThrow(/must be exactly this header/);
    expect(() => planImport(HEADER)).toThrow(/no rows/);
    const tooMany = Array.from({ length: MAX_IMPORT_ROWS + 1 }, (_, i) => `R-${i},2026-01-01,Shop A,Green Tea,1,`);
    expect(() => planImport(csv(...tooMany))).toThrow(/at most 1000/);
  });
});

describe("toMessages and sendGroups", () => {
  it("packs whole orders into messages of at most 50 rows, each with the tenant envelope", () => {
    // 30 orders of 3 lines: 16 orders (48 rows) fit in a message, never a part of one.
    const rows = Array.from({ length: 30 }, (_, o) => ["Green Tea", "Black Tea", "Sugar 1kg"].map((p) => `C-${o},2026-01-01,Shop A,${p},1,`)).flat();
    const plan = planImport(csv(...rows));
    const messages = toMessages(plan.orders, crypto.randomUUID(), TENANT);
    expect(messages.map((m) => m.orders.reduce((n, o) => n + o.lines.length, 0))).toEqual([48, 42]);
    for (const message of messages) {
      expect(importMessageSchema.safeParse(message).success).toBe(true);
      expect(message.tenant).toEqual(TENANT);
    }
    expect(messages.flatMap((m) => m.orders.map((o) => o.orderRef))).toEqual(plan.orders.map((o) => o.orderRef));
  });

  it("keeps each sendBatch call under 100 messages and about 200 KB", () => {
    const order = { orderRef: "X", orderDate: "2026-01-01", customer: "Shop A", lines: [{ rowNo: 2, product: "P".repeat(100), quantity: 1, unitPrice: null }] };
    const many: ImportMessage[] = Array.from({ length: 250 }, () => ({ v: 1, kind: "order-import", tenant: TENANT, importId: crypto.randomUUID(), orders: [order] }));
    const groups = sendGroups(many);
    expect(groups.flat()).toHaveLength(250);
    for (const group of groups) {
      expect(group.length).toBeLessThanOrEqual(100);
      expect(new TextEncoder().encode(JSON.stringify(group)).length).toBeLessThan(256_000);
    }
  });
});

describe("bulk_import_orders through MCP", () => {
  let token = "";
  let company = "";
  let userId = "";
  let memberToken = "";
  beforeAll(async () => {
    const admin = await signUp("importer");
    userId = admin.userId;
    company = await companyOf(admin.userId);
    token = await connect(admin.cookie);
    const member = await signUp("import-member");
    await env.DB.prepare(`update "member" set "role" = 'member' where "userId" = ?`).bind(member.userId).run();
    memberToken = await connect(member.cookie);
  });

  afterEach(() => vi.restoreAllMocks());

  // Filtered by company too: the test owner role has BYPASSRLS on Neon, so the policies alone would not narrow it.
  const importsOf = (orgId: string) =>
    asOwnerFor(orgId, async (client) => ({
      imports: (await client.query("select import_id::text, created_by, total_rows, total_orders, status from imports where org_id = $1 order by created_at", [orgId])).rows,
      rows: (await client.query("select import_id::text, row_no, order_ref, outcome, reason from import_rows where org_id = $1 order by row_no", [orgId])).rows,
    }));

  it("records the import and its rejected rows, sends whole orders with the envelope, and answers with the import id", async () => {
    const sent: ImportMessage[] = [];
    vi.spyOn(env.ORDER_IMPORTS, "sendBatch").mockImplementation(async (batch) => {
      for (const m of batch) sent.push(m.body as ImportMessage);
      return { metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } } as never;
    });

    const result = await callTool(token, "bulk_import_orders", {
      csv: csv("D-1,2026-03-01,Shop A,Green Tea,2,450", "D-1,2026-03-01,Shop A,Black Tea,1,", "D-2,2026-03-02,Shop B,Green Tea,1,", "D-3,2026-03-02,Shop B,Green Tea,0,"),
    });
    expect(result.isError).toBeFalsy();
    const out = result.structuredContent;
    expect(out).toMatchObject({ rows: 4, orders_queued: 2, rows_queued: 3, rows_rejected: 1, messages: 1 });
    expect(out.rejected[0]).toMatchObject({ row: 5 });
    expect(result.content[0].text).toContain(`get_import_status with import_id ${out.import_id}`);

    // One message, with this request's company and user, and both orders whole.
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ v: 1, kind: "order-import", importId: out.import_id, tenant: { orgId: company, userId } });
    expect(sent[0].tenant.requestId).toBeTruthy();
    expect(sent[0].orders.map((o) => [o.orderRef, o.lines.length])).toEqual([["D-1", 2], ["D-2", 1]]);

    const saved = await importsOf(company);
    expect(saved.imports.find((i) => i.import_id === out.import_id)).toEqual({ import_id: out.import_id, created_by: userId, total_rows: 4, total_orders: 2, status: "queued" });
    expect(saved.rows.filter((r) => r.import_id === out.import_id)).toEqual([
      { import_id: out.import_id, row_no: 5, order_ref: "D-3", outcome: "failed", reason: expect.stringContaining("quantity must be from 1") },
    ]);
  });

  it("refuses a member: only admins import, and nothing is recorded or sent", async () => {
    const send = vi.spyOn(env.ORDER_IMPORTS, "sendBatch");
    const result = await callTool(memberToken, "bulk_import_orders", { csv: csv("E-1,2026-03-01,Shop A,Green Tea,1,") });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("only company admins can import orders in bulk");
    expect(send).not.toHaveBeenCalled();
  });

  it("refuses a wrong header or an over-long CSV with nothing recorded or sent", async () => {
    const send = vi.spyOn(env.ORDER_IMPORTS, "sendBatch");
    const before = (await importsOf(company)).imports.length;
    const header = await callTool(token, "bulk_import_orders", { csv: "ref,date,customer,product,qty,price\nA,2026-01-01,Shop A,Tea,1," });
    expect(header.isError).toBe(true);
    expect(header.content[0].text).toContain("Nothing was imported: The first row must be exactly this header");
    // Over 100,000 characters is refused by the input schema, before the tool runs.
    const long = await callTool(token, "bulk_import_orders", { csv: csv(...Array.from({ length: 900 }, (_, i) => `L-${i},2026-01-01,${"Shop ".repeat(20)},Green Tea,1,`)) });
    expect(long.isError).toBe(true);
    expect(send).not.toHaveBeenCalled();
    expect((await importsOf(company)).imports.length).toBe(before);
  });

  it("queues nothing when no row can be imported, but records the rows so the import is finished", async () => {
    const send = vi.spyOn(env.ORDER_IMPORTS, "sendBatch");
    const result = await callTool(token, "bulk_import_orders", { csv: csv("F-1,2026-13-01,Shop A,Green Tea,1,") });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ orders_queued: 0, rows_rejected: 1, messages: 0 });
    expect(send).not.toHaveBeenCalled();
  });

  it("stops the import when the queue doesn't answer, so nothing is imported later", async () => {
    vi.spyOn(env.ORDER_IMPORTS, "sendBatch").mockRejectedValue(new Error("queue unavailable"));
    const result = await callTool(token, "bulk_import_orders", { csv: csv("G-1,2026-03-01,Shop A,Green Tea,1,") });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("the background queue didn't answer");
    const last = (await importsOf(company)).imports.at(-1);
    expect(last.status).toBe("refused");
  });

  it("is a write tool that is neither destructive nor idempotent", async () => {
    const { mcp } = await import("./oauth");
    const listed = (await (await mcp(token, "tools/list", {})).json()) as { result: { tools: { name: string; annotations: Record<string, boolean> }[] } };
    const tool = listed.result.tools.find((t) => t.name === "bulk_import_orders");
    expect(tool?.annotations).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
  });

  it("sends at most 50 rows per message for a big import", () => {
    const rows = Array.from({ length: 120 }, (_, i) => `H-${i},2026-01-01,Shop A,Green Tea,1,`);
    const messages = toMessages(planImport(csv(...rows)).orders, crypto.randomUUID(), TENANT);
    expect(messages.every((m) => m.orders.length <= ROWS_PER_MESSAGE)).toBe(true);
    expect(messages).toHaveLength(3);
  });
});
