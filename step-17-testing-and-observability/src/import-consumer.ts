import { audit } from "./audit";
import { log } from "./log";
import { traced } from "./trace";
import type { Client } from "pg";
import { type ImportMessage, importMessageSchema, type ImportOrder } from "./import-shapes";
import { FIND_CUSTOMER_SQL, FIND_PRODUCTS_SQL, INSERT_ORDER_SQL } from "./order-tools";
import { forTenant, resolveBackgroundTenant, type TenantContext } from "./tenant";

/**
 * The queue consumers for bulk order imports (step 12). bulk_import_orders
 * (src/import-tools.ts) sends whole orders with the tenant envelope; this file
 * writes them, in the background, through the tenant router.
 *
 * Queues deliver each message at least once, so a message may arrive twice,
 * even at the same time. The import_rows ledger makes that safe: an order and
 * its ledger rows (key: company, import, row) are saved in one transaction,
 * so a second delivery finds the rows already there and writes nothing.
 *
 * Which errors retry the message, and which don't:
 *   - Problems with the data (unknown customer or product, a value the
 *     database refuses): retrying would fail the same way, so the rows are
 *     recorded as failed with a reason and the message is acknowledged.
 *   - A message that doesn't match the schema, or whose import isn't in the
 *     envelope's company, or was started by someone else: it can never
 *     succeed, so it is logged and acknowledged (dropped).
 *   - The person was removed or is no longer an admin: the import is marked
 *     refused with the reason, and this and every later message are
 *     acknowledged without writing.
 *   - Anything else (Neon or D1 unreachable, a timeout, a dropped connection):
 *     it may work in a moment, so the message is retried after a delay. After
 *     3 retries (cloudflare.config.ts) it goes to the dead-letter queue, whose
 *     consumer below marks its rows failed so the import still finishes.
 */

export const IMPORT_QUEUE = "learn-mcp-step-17-order-imports";
export const IMPORT_DEAD_LETTER_QUEUE = "learn-mcp-step-17-order-imports-dlq";

/** The reason a dead-letter queue consumer gives each row it closes out. */
export const GAVE_UP_REASON = "couldn't be imported: the server failed to process it after 4 tries. Import this row again later.";

/** A problem with the data, not the server: record the rows failed and don't retry. */
class RowsFailed extends Error {}

/** An earlier delivery of the same message already saved this order: roll back and skip. */
class AlreadyDone extends Error {}

/** A product's price and id in the company's catalog. */
type Product = { key: string; product_id: number; name: string; list_price: number };

/** The import's row, read in the company's own database. $1 company, $2 import. */
const IMPORT_SQL = `select status, created_by from imports where org_id = $1 and import_id = $2::uuid`;

/** Stops an import; only a queued one, so the first reason is kept. $1 company, $2 import, $3 reason. */
const REFUSE_SQL = `
  update imports set status = 'refused', refused_reason = $3
  where org_id = $1 and import_id = $2::uuid and status = 'queued'`;

/** Rows of an order that already have an outcome. $1 company, $2 import, $3 row numbers. */
const DONE_ROWS_SQL = `select row_no from import_rows where org_id = $1 and import_id = $2::uuid and row_no = any($3::int[])`;

/**
 * The order's lines, at the CSV's price or, when it was empty, the product's
 * list price now. $1 company, $2 order, $3 line numbers, $4 products, $5 quantities, $6 prices (null = list price).
 */
const INSERT_IMPORTED_ITEMS_SQL = `
  insert into order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
  select $1, $2, line.line_no, p.product_id, line.quantity, coalesce(line.unit_price, p.list_price)
  from unnest($3::int[], $4::int[], $5::int[], $6::numeric[]) as line(line_no, product_id, quantity, unit_price)
  join products p on p.org_id = $1 and p.product_id = line.product_id`;

/**
 * Ledger rows. ON CONFLICT DO NOTHING plus RETURNING tells the caller which
 * rows were new: fewer than it sent means another delivery got there first.
 * $1 company, $2 import, $3 rows, $4 order_ref, $5 outcome, $6 order id, $7 reasons.
 */
const INSERT_LEDGER_SQL = `
  insert into import_rows (org_id, import_id, row_no, order_ref, outcome, order_id, reason)
  select $1, $2::uuid, r.row_no, $4, $5, $6, r.reason
  from unnest($3::int[], $7::text[]) as r(row_no, reason)
  on conflict (org_id, import_id, row_no) do nothing
  returning row_no`;

const rowsOf = (order: ImportOrder) => order.lines.map((l) => l.rowNo);

/** Logs only ids and codes: never rows, names or SQL (book lesson 19.10). */

/** Postgres refused the values themselves (classes 22 data exception and 23 constraint violation). */
const isDataError = (error: unknown) => /^2[23]/.test(String((error as { code?: string }).code ?? ""));

/** Records an order's rows as failed with one reason, unless they already have an outcome. */
function recordFailed(ctx: TenantContext, importId: string, order: ImportOrder, reason: string) {
  const rows = rowsOf(order);
  return forTenant(ctx, (client) =>
    client.query(INSERT_LEDGER_SQL, [ctx.orgId, importId, rows, order.orderRef, "failed", null, rows.map((r) => `row ${r}: ${reason}`.slice(0, 300))]),
  );
}

/** Finds the customer and every product in the company, or throws RowsFailed with what to fix. */
async function lookUp(client: Client, orgId: string, order: ImportOrder) {
  const { rows: customers } = await client.query<{ customer_id: number }>(FIND_CUSTOMER_SQL, [orgId, order.customer]);
  if (customers.length === 0) throw new RowsFailed(`no customer called '${order.customer}' in your company (order ${order.orderRef})`);
  if (customers.length > 1) throw new RowsFailed(`more than one customer is called '${order.customer}'; use the customer's email (order ${order.orderRef})`);

  const { rows: products } = await client.query<Product>(FIND_PRODUCTS_SQL, [orgId, order.lines.map((l) => l.product.toLowerCase())]);
  const byName = new Map(products.map((p) => [p.key, p]));
  const missing = order.lines.filter((l) => !byName.has(l.product.toLowerCase())).map((l) => `'${l.product}'`);
  if (missing.length > 0) throw new RowsFailed(`no product called ${missing.join(", ")} in your company (order ${order.orderRef})`);
  return { customerId: customers[0].customer_id, byName };
}

/**
 * Saves one order and its ledger rows in one transaction, in the company's own
 * database with the company set (row-level security applies). Returns what
 * happened; throws only for errors worth retrying.
 */
export async function importOrder(ctx: TenantContext, importId: string, order: ImportOrder): Promise<"imported" | "failed" | "skipped" | "refused"> {
  const rows = rowsOf(order);
  try {
    return await forTenant(ctx, async (client) => {
      // Stop at once if the import was refused, even part-way through a batch.
      const { rows: found } = await client.query<{ status: string }>(IMPORT_SQL, [ctx.orgId, importId]);
      if (found[0]?.status !== "queued") return "refused" as const;
      // Already done by an earlier delivery: nothing to do (the common case of a retry).
      const { rows: done } = await client.query(DONE_ROWS_SQL, [ctx.orgId, importId, rows]);
      if (done.length > 0) return "skipped" as const;

      const { customerId, byName } = await lookUp(client, ctx.orgId, order);
      // The order's own date from the CSV, and the person who started the import.
      const { rows: created } = await client.query<{ order_id: number }>(INSERT_ORDER_SQL, [ctx.orgId, customerId, order.orderDate, ctx.userId]);
      const orderId = created[0].order_id;
      const { rowCount } = await client.query(INSERT_IMPORTED_ITEMS_SQL, [
        ctx.orgId,
        orderId,
        order.lines.map((_, i) => i + 1),
        order.lines.map((l) => byName.get(l.product.toLowerCase())!.product_id),
        order.lines.map((l) => l.quantity),
        order.lines.map((l) => l.unitPrice),
      ]);
      if (rowCount !== order.lines.length) throw new RowsFailed(`a product changed while order ${order.orderRef} was being imported`);

      // The ledger: if another delivery saved these rows meanwhile, it waited on
      // their keys and now finds them taken, so this order is rolled back.
      const { rows: recorded } = await client.query(INSERT_LEDGER_SQL, [ctx.orgId, importId, rows, order.orderRef, "imported", orderId, rows.map(() => null)]);
      if (recorded.length !== rows.length) throw new AlreadyDone();
      return "imported" as const;
    });
  } catch (error) {
    if (error instanceof AlreadyDone) return "skipped";
    if (error instanceof RowsFailed) {
      await recordFailed(ctx, importId, order, error.message);
      return "failed";
    }
    if (isDataError(error)) {
      // The database refused a value the tool's checks let through. Say so plainly; never quote the database.
      log("import_row_rejected", { orgId: ctx.orgId, importId, code: (error as { code?: string }).code });
      await recordFailed(ctx, importId, order, `the database refused order ${order.orderRef}; check its values`);
      return "failed";
    }
    throw error;
  }
}

type Outcome = "ack" | "retry";

/** Handles one message of the import queue. Throws for errors worth retrying. */
async function handleImportMessage(db: D1Database, body: unknown, messageId: string): Promise<void> {
  const parsed = importMessageSchema.safeParse(body);
  if (!parsed.success) {
    log("import_message_invalid", { messageId });
    return;
  }
  const message: ImportMessage = parsed.data;
  const { importId } = message;

  // The company, person and tier from the envelope, with the person's membership and role read now.
  const { ctx } = await resolveBackgroundTenant(db, message.tenant);

  // The import must exist in the envelope's company and have been started by
  // the envelope's user: a message naming another company's import finds nothing here.
  const imported = await forTenant(ctx, (client) => client.query<{ status: string; created_by: string }>(IMPORT_SQL, [ctx.orgId, importId]), { readOnly: true });
  const row = imported.rows[0];
  if (!row || row.created_by !== ctx.userId) {
    log("import_not_found", { orgId: ctx.orgId, importId, messageId });
    return;
  }
  if (row.status !== "queued") return;

  const counts: Record<string, number> = { imported: 0, failed: 0, skipped: 0 };
  const record = (result: string) =>
    audit({ orgId: ctx.orgId, userId: ctx.userId, via: "background", action: "import_orders", result, requestId: ctx.requestId, details: { importId, ...counts } });
  for (const order of message.orders) {
    // Authority at run time: a message holds up to 50 orders, so the person's
    // membership and role are read again right before each one is written.
    const now = await resolveBackgroundTenant(db, message.tenant);
    if (!now.authority.member || now.authority.role !== "admin") {
      const reason = !now.authority.member
        ? "Stopped: the person who started this import is no longer a member of the company. Rows not yet imported were not written."
        : "Stopped: the person who started this import is no longer a company admin. Rows not yet imported were not written.";
      await forTenant(now.ctx, (client) => client.query(REFUSE_SQL, [ctx.orgId, importId, reason]));
      record(now.authority.member ? "forbidden" : "not_a_member");
      return;
    }
    const result = await importOrder(now.ctx, importId, order);
    if (result === "refused") return record("refused");
    counts[result] += 1;
  }
  record("ok");
}

/** Handles one message of the dead-letter queue: closes out its rows as failed. */
async function handleDeadLetter(db: D1Database, body: unknown, messageId: string): Promise<void> {
  const parsed = importMessageSchema.safeParse(body);
  if (!parsed.success) {
    log("import_dead_letter_invalid", { messageId });
    return;
  }
  const message = parsed.data;
  // Only bookkeeping happens here (rows marked failed, nothing imported), so no
  // role is needed, but the company still decides which database and rows.
  const { ctx } = await resolveBackgroundTenant(db, message.tenant);
  const imported = await forTenant(ctx, (client) => client.query<{ created_by: string }>(IMPORT_SQL, [ctx.orgId, message.importId]), { readOnly: true });
  if (imported.rows[0]?.created_by !== ctx.userId) {
    log("import_not_found", { orgId: ctx.orgId, importId: message.importId, messageId });
    return;
  }
  // Rows that already have an outcome keep it (ON CONFLICT DO NOTHING).
  for (const order of message.orders) await recordFailed(ctx, message.importId, order, GAVE_UP_REASON);
  log("import_dead_letter_closed", { orgId: ctx.orgId, importId: message.importId, orders: message.orders.length });
}

/** Retries wait longer each time: 10, 20, 30 seconds. */
export const retryDelay = (attempts: number) => Math.min(10 * attempts, 60);

/**
 * The Worker's queue() handler: one message at a time, each acknowledged or
 * retried on its own, so one failing message never makes the others repeat.
 */
export async function consumeQueue(batch: MessageBatch<unknown>, env: Env): Promise<void> {
  const handle = batch.queue === IMPORT_QUEUE ? handleImportMessage : batch.queue === IMPORT_DEAD_LETTER_QUEUE ? handleDeadLetter : null;
  if (!handle) {
    // Not ours: retrying can't help, and leaving it would block nothing else.
    log("queue_unknown", { queue: batch.queue });
    batch.ackAll();
    return;
  }
  for (const message of batch.messages) {
    let outcome: Outcome = "ack";
    try {
      await traced("queue.process", { "messaging.destination.name": batch.queue, "messaging.message.id": message.id, "app.attempts": message.attempts }, () => handle(env.DB, message.body, message.id));
    } catch (error) {
      outcome = "retry";
      const e = error as Error & { code?: string };
      log("import_message_retry", { queue: batch.queue, messageId: message.id, attempts: message.attempts, code: e.code ?? e.name });
    }
    if (outcome === "ack") message.ack();
    else message.retry({ delaySeconds: retryDelay(message.attempts) });
  }
}
