// The queue consumers for bulk order imports (step 12, instruction 5): writing
// orders through the tenant router, never twice, failed rows with reasons,
// authority re-checked at run time, retries, and the dead-letter queue.
//
// Most tests hand a batch straight to the Worker's queue() handler, made with
// createMessageBatch, and read which messages were acknowledged or retried
// with getQueueResult. The last one goes through the real local queue.
import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { GAVE_UP_REASON, IMPORT_DEAD_LETTER_QUEUE, IMPORT_QUEUE, retryDelay } from "../src/import-consumer";
import { type ImportMessage, planImport, toMessages } from "../src/import-shapes";
import worker from "../src/index";
import { seedSales } from "./fixture";
import { callTool, companyOf, connect, signUp } from "./oauth";
import { asDedicatedOwnerFor, asOwnerFor } from "./test-env";

const HEADER = "order_ref,order_date,customer,product,quantity,unit_price";
const csv = (...rows: string[]) => [HEADER, ...rows].join("\n");
type Owner = typeof asOwnerFor;

interface Company {
  orgId: string;
  userId: string;
  cookie: string;
  owner: Owner;
}

async function newCompany(name: string, where: "shared" | "dedicated" = "shared"): Promise<Company> {
  const user = await signUp(name);
  const orgId = await companyOf(user.userId);
  if (where === "dedicated") {
    await env.DB.prepare(`insert into "tenants" ("org_id", "tier", "database_binding") values (?, 'enterprise', 'HYPERDRIVE_ACME')`).bind(orgId).run();
  }
  await seedSales(orgId, where);
  return { orgId, userId: user.userId, cookie: user.cookie, owner: where === "shared" ? asOwnerFor : asDedicatedOwnerFor };
}

/** Records an import as bulk_import_orders would, and returns its queue messages. */
async function startImport(company: Company, ...rows: string[]): Promise<{ importId: string; messages: ImportMessage[] }> {
  const plan = planImport(csv(...rows));
  const importId = crypto.randomUUID();
  await company.owner(company.orgId, async (client) => {
    await client.query(`insert into imports (org_id, import_id, created_by, total_rows, total_orders) values ($1, $2, $3, $4, $5)`, [
      company.orgId, importId, company.userId, plan.totalRows, plan.orders.length,
    ]);
  });
  const tenant = { orgId: company.orgId, userId: company.userId, requestId: `req_${importId}` };
  return { importId, messages: toMessages(plan.orders, importId, tenant) };
}

/** Runs the Worker's queue() handler on one batch and returns which messages were acknowledged or retried. */
async function deliver(queue: string, bodies: unknown[], attempts = 1, environment = env) {
  const batch = createMessageBatch(
    queue,
    bodies.map((body, i) => ({ id: `msg-${i}-${crypto.randomUUID()}`, timestamp: new Date(), attempts, body })),
  );
  const ctx = createExecutionContext();
  await worker.queue(batch as MessageBatch<never>, environment);
  const result = await getQueueResult(batch, ctx);
  return { ids: batch.messages.map((m) => m.id), ...result };
}

async function ledger(company: Company, importId: string) {
  let rows: { row_no: number; outcome: string; order_id: number | null; reason: string | null }[] = [];
  await company.owner(company.orgId, async (client) => {
    rows = (await client.query("select row_no, outcome, order_id, reason from import_rows where import_id = $1 order by row_no", [importId])).rows;
  });
  return rows;
}

async function importOf(company: Company, importId: string) {
  let row: { status: string; refused_reason: string | null } | undefined;
  await company.owner(company.orgId, async (client) => {
    row = (await client.query("select status, refused_reason from imports where import_id = $1", [importId])).rows[0];
  });
  return row!;
}

/** The orders an import made, with their lines, as the company sees them. */
async function ordersOf(company: Company, importId: string) {
  let rows: { order_id: number; order_date: string; customer: string; product: string; quantity: number; unit_price: number; created_by: string }[] = [];
  await company.owner(company.orgId, async (client) => {
    rows = (
      await client.query(
        `select o.order_id, o.order_date::text as order_date, c.name as customer, p.name as product, i.quantity,
                i.unit_price::float8 as unit_price, o.created_by
         from orders o
         join customers c on c.org_id = o.org_id and c.customer_id = o.customer_id
         join order_items i on i.org_id = o.org_id and i.order_id = o.order_id
         join products p on p.org_id = i.org_id and p.product_id = i.product_id
         where o.order_id in (select order_id from import_rows where import_id = $1)
         order by o.order_id, i.line_no`,
        [importId],
      )
    ).rows;
  });
  return rows;
}

/**
 * An import of four one-line orders, sent as two batches of two orders, as a
 * bigger import would be (fewer rows keep the test fast against Neon).
 */
async function twoBatches(company: Company, prefix: string) {
  const { importId, messages } = await startImport(company, ...[0, 1, 2, 3].map((i) => `${prefix}-${i},2025-07-01,Shop A,Green Tea,1,`));
  const [all] = messages;
  return { importId, messages: [{ ...all, orders: all.orders.slice(0, 2) }, { ...all, orders: all.orders.slice(2) }] };
}

const countOrders = async (company: Company) => {
  let n = 0;
  await company.owner(company.orgId, async (client) => {
    // Filtered by company too: the test owner role has BYPASSRLS on Neon, so policies alone would not narrow it.
    n = (await client.query<{ n: number }>("select count(*)::int as n from orders where org_id = $1", [company.orgId])).rows[0].n;
  });
  return n;
};

let shop: Company;
beforeAll(async () => {
  shop = await newCompany("consumer-admin");
});

describe("the import consumer", () => {
  it("writes each order with the CSV's date and price (or today's list price), records the ledger, and acknowledges", async () => {
    const { importId, messages } = await startImport(
      shop,
      "I-1,2025-11-03,Shop A,Green Tea,2,650",
      "I-1,2025-11-03,Shop A,Crisps,3,",
      "I-2,2025-11-04,b@shop.example,Black Tea,1,480.50",
    );
    const result = await deliver(IMPORT_QUEUE, messages);
    expect(result.explicitAcks).toEqual(result.ids);
    expect(result.retryMessages).toEqual([]);

    expect(await ordersOf(shop, importId)).toEqual([
      expect.objectContaining({ order_date: "2025-11-03", customer: "Shop A", product: "Green Tea", quantity: 2, unit_price: 650, created_by: shop.userId }),
      // Empty price: Crisps' list price (100).
      expect.objectContaining({ order_date: "2025-11-03", customer: "Shop A", product: "Crisps", quantity: 3, unit_price: 100 }),
      expect.objectContaining({ order_date: "2025-11-04", customer: "Shop B", product: "Black Tea", quantity: 1, unit_price: 480.5 }),
    ]);
    const rows = await ledger(shop, importId);
    expect(rows.map((r) => [r.row_no, r.outcome])).toEqual([[2, "imported"], [3, "imported"], [4, "imported"]]);
    // Both rows of I-1 point at the same order.
    expect(rows[0].order_id).toBe(rows[1].order_id);
  });

  it("never makes a second order when a message is delivered again, one after the other or at the same time", async () => {
    const { importId, messages } = await startImport(shop, "J-1,2025-10-01,Shop A,Green Tea,1,", "J-2,2025-10-01,Shop B,Cake,1,");
    const before = await countOrders(shop);
    await deliver(IMPORT_QUEUE, messages);
    await deliver(IMPORT_QUEUE, messages, 2);
    // Two deliveries at once: both pass the first check, and the ledger's key stops the second.
    await Promise.all([deliver(IMPORT_QUEUE, messages, 3), deliver(IMPORT_QUEUE, messages, 3)]);
    expect(await countOrders(shop)).toBe(before + 2);
    expect((await ledger(shop, importId)).map((r) => r.outcome)).toEqual(["imported", "imported"]);

    // The same, for two fresh deliveries racing from the start.
    const second = await startImport(shop, "K-1,2025-10-02,Shop A,Green Tea,1,");
    const mid = await countOrders(shop);
    await Promise.all([deliver(IMPORT_QUEUE, second.messages), deliver(IMPORT_QUEUE, second.messages)]);
    expect(await countOrders(shop)).toBe(mid + 1);
  });

  it("records unknown customers and products as failed rows with a reason, writes no order, and doesn't retry", async () => {
    const before = await countOrders(shop);
    const { importId, messages } = await startImport(
      shop,
      "L-1,2025-09-01,Nobody Ltd,Green Tea,1,",
      "L-2,2025-09-01,Shop A,Green Tea,1,",
      "L-2,2025-09-01,Shop A,Moon Rock,1,",
      "L-3,2025-09-01,Shop B,Black Tea,1,",
    );
    const result = await deliver(IMPORT_QUEUE, messages);
    expect(result.explicitAcks).toEqual(result.ids);
    const rows = await ledger(shop, importId);
    expect(rows.map((r) => [r.row_no, r.outcome])).toEqual([[2, "failed"], [3, "failed"], [4, "failed"], [5, "imported"]]);
    expect(rows[0].reason).toContain("no customer called 'Nobody Ltd' in your company");
    expect(rows[1].reason).toContain("no product called 'Moon Rock'");
    expect(rows[2].reason).toContain("no product called 'Moon Rock'");
    expect(await countOrders(shop)).toBe(before + 1);
  });

  it("drops a message that doesn't match the schema, without retrying", async () => {
    const result = await deliver(IMPORT_QUEUE, [{ v: 1, kind: "order-import", orders: "not a list" }, "plain text"]);
    expect(result.explicitAcks).toEqual(result.ids);
    expect(result.retryMessages).toEqual([]);
  });

  it("works on an enterprise company's own database, through the tenant router", async () => {
    const acme = await newCompany("consumer-enterprise", "dedicated");
    const { importId, messages } = await startImport(acme, "E-1,2025-08-08,Shop A,Green Tea,4,");
    await deliver(IMPORT_QUEUE, messages);
    expect((await ordersOf(acme, importId)).map((o) => [o.product, o.quantity, o.unit_price])).toEqual([["Green Tea", 4, 700]]);
    // Nothing of it in the shared database.
    let shared = -1;
    await asOwnerFor(acme.orgId, async (client) => {
      shared = (await client.query<{ n: number }>("select count(*)::int as n from imports where import_id = $1", [importId])).rows[0].n;
    });
    expect(shared).toBe(0);
  });
});

describe("authority at run time", () => {
  it("refuses the rest of an import when the person who started it is removed part-way", async () => {
    const company = await newCompany("removed-importer");
    const { importId, messages } = await twoBatches(company, "R");
    await deliver(IMPORT_QUEUE, [messages[0]]);
    const afterFirst = await countOrders(company);

    // The admin is removed from the company between two batches.
    await env.DB.prepare(`delete from "member" where "userId" = ? and "organizationId" = ?`).bind(company.userId, company.orgId).run();
    const result = await deliver(IMPORT_QUEUE, [messages[1]]);
    expect(result.explicitAcks).toEqual(result.ids);

    expect(await countOrders(company)).toBe(afterFirst);
    expect(await importOf(company, importId)).toEqual({ status: "refused", refused_reason: expect.stringContaining("no longer a member of the company") });
    // Only the first batch's 2 rows have an outcome; the refused batch was never written.
    expect((await ledger(company, importId)).map((r) => r.row_no)).toEqual([2, 3]);
    // A redelivery after the refusal writes nothing either.
    await deliver(IMPORT_QUEUE, [messages[1]], 2);
    expect(await countOrders(company)).toBe(afterFirst);
  });

  it("refuses the rest of an import when the person is demoted from admin part-way", async () => {
    const company = await newCompany("demoted-importer");
    const { importId, messages } = await twoBatches(company, "S");
    await deliver(IMPORT_QUEUE, [messages[0]]);
    const afterFirst = await countOrders(company);
    await env.DB.prepare(`update "member" set "role" = 'member' where "userId" = ?`).bind(company.userId).run();
    await deliver(IMPORT_QUEUE, [messages[1]]);
    expect(await countOrders(company)).toBe(afterFirst);
    expect((await importOf(company, importId)).refused_reason).toContain("no longer a company admin");
  });
});

describe("authority inside one message", () => {
  /** The same environment, but `change` runs just before the person's membership is read for the nth time. */
  function changeBeforeRead(nth: number, change: () => Promise<unknown>): typeof env {
    let reads = 0;
    const db = new Proxy(env.DB, {
      get(target, key) {
        if (key !== "prepare") return Reflect.get(target, key).bind(target);
        return (sql: string) => {
          const statement = target.prepare(sql);
          if (!sql.includes('from "member"')) return statement;
          return {
            bind: (...values: unknown[]) => ({
              first: async () => {
                if (++reads === nth) await change();
                return statement.bind(...values).first();
              },
            }),
          };
        };
      },
    });
    return { ...env, DB: db };
  }

  it.each([
    ["removed", `delete from "member" where "userId" = ? and "organizationId" = ?`, "no longer a member of the company"],
    ["demoted", `update "member" set "role" = 'member' where "userId" = ? and "organizationId" = ?`, "no longer a company admin"],
  ])("writes the first order and stops before the second when the person is %s between them", async (what, sql, reason) => {
    const company = await newCompany(`midrun-${what}`);
    const { importId, messages } = await startImport(company, "M-1,2025-07-01,Shop A,Green Tea,1,", "M-2,2025-07-01,Shop A,Green Tea,1,", "M-3,2025-07-01,Shop A,Green Tea,1,");
    expect(messages).toHaveLength(1);
    const before = await countOrders(company);
    // Read 1 finds the company, read 2 comes before the first order, read 3 before the second.
    const changed = changeBeforeRead(3, () => env.DB.prepare(sql).bind(company.userId, company.orgId).run());
    const result = await deliver(IMPORT_QUEUE, messages, 1, changed);
    expect(result.explicitAcks).toEqual(result.ids);

    expect(await countOrders(company)).toBe(before + 1);
    expect((await ledger(company, importId)).map((r) => r.row_no)).toEqual([2]);
    expect(await importOf(company, importId)).toEqual({ status: "refused", refused_reason: expect.stringContaining(reason) });
  });
});

describe("tenant isolation", () => {
  it("writes nothing when an envelope names another company or another person than the import's", async () => {
    const other = await newCompany("consumer-other");
    const { importId, messages } = await startImport(shop, "T-1,2025-06-01,Shop A,Green Tea,1,");
    const shopBefore = await countOrders(shop);
    const otherBefore = await countOrders(other);

    // The same import id, but the other company's envelope: its database has no such import.
    const otherCompany = { ...messages[0], tenant: { orgId: other.orgId, userId: other.userId, requestId: "req_forged" } };
    // This company, but a person who didn't start the import.
    const otherPerson = { ...messages[0], tenant: { orgId: shop.orgId, userId: other.userId, requestId: "req_forged" } };
    const result = await deliver(IMPORT_QUEUE, [otherCompany, otherPerson]);
    expect(result.explicitAcks).toEqual(result.ids);

    expect(await countOrders(shop)).toBe(shopBefore);
    expect(await countOrders(other)).toBe(otherBefore);
    expect(await ledger(shop, importId)).toEqual([]);
    // The dead-letter consumer refuses them in the same way.
    await deliver(IMPORT_DEAD_LETTER_QUEUE, [otherCompany, otherPerson]);
    expect(await ledger(shop, importId)).toEqual([]);
  });
});

describe("retries and the dead-letter queue", () => {
  it("retries, with a growing delay, when the company's database can't be reached", async () => {
    // An enterprise company whose database binding doesn't exist on this Worker: the router fails closed.
    const broken = await newCompany("consumer-broken");
    await env.DB.prepare(`insert into "tenants" ("org_id", "tier", "database_binding") values (?, 'enterprise', 'HYPERDRIVE_NOWHERE')`).bind(broken.orgId).run();
    const message: ImportMessage = {
      v: 1,
      kind: "order-import",
      tenant: { orgId: broken.orgId, userId: broken.userId, requestId: "req_broken" },
      importId: crypto.randomUUID(),
      orders: planImport(csv("U-1,2025-05-01,Shop A,Green Tea,1,")).orders,
    };
    const first = await deliver(IMPORT_QUEUE, [message], 1);
    expect(first.explicitAcks).toEqual([]);
    // getQueueResult reports which message was retried, not its delay; retryDelay is checked below.
    expect(first.retryMessages.map((m) => m.msgId)).toEqual(first.ids);
    expect([1, 2, 3, 9].map(retryDelay)).toEqual([10, 20, 30, 60]);
  });

  it("closes out a dead-lettered message's rows as failed, keeps rows already imported, and the import finishes", async () => {
    const { importId, messages } = await startImport(shop, "V-1,2025-04-01,Shop A,Green Tea,1,", "V-2,2025-04-01,Shop B,Black Tea,1,");
    // V-1 was imported by an earlier attempt; V-2 never was.
    await deliver(IMPORT_QUEUE, [{ ...messages[0], orders: [messages[0].orders[0]] }]);
    const result = await deliver(IMPORT_DEAD_LETTER_QUEUE, messages);
    expect(result.explicitAcks).toEqual(result.ids);
    const rows = await ledger(shop, importId);
    expect(rows.map((r) => [r.row_no, r.outcome])).toEqual([[2, "imported"], [3, "failed"]]);
    expect(rows[1].reason).toBe(`row 3: ${GAVE_UP_REASON}`);
  });
});

describe("through the real local queue", () => {
  it("imports what bulk_import_orders sends, in the background, until every row has an outcome", async () => {
    const company = await newCompany("queue-end-to-end");
    const token = await connect(company.cookie);
    const started = await callTool(token, "bulk_import_orders", {
      csv: csv("W-1,2025-03-01,Shop A,Green Tea,2,", "W-1,2025-03-01,Shop A,Crisps,1,", "W-2,2025-03-02,Shop B,Unknown Thing,1,", "W-3,2025-03-02,Shop B,Black Tea,abc,"),
    });
    expect(started.isError).toBeFalsy();
    const { import_id } = started.structuredContent;

    // The queue delivers within its 5-second batch timeout; wait up to 25 seconds.
    let rows: Awaited<ReturnType<typeof ledger>> = [];
    for (let waited = 0; waited < 25_000 && rows.length < 4; waited += 500) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      rows = await ledger(company, import_id);
    }
    expect(rows.map((r) => [r.row_no, r.outcome])).toEqual([[2, "imported"], [3, "imported"], [4, "failed"], [5, "failed"]]);
    expect(rows[2].reason).toContain("no product called 'Unknown Thing'");
  }, 40_000);
});
