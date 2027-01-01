import { z } from "zod";
import { CsvError, parseCsv } from "./csv";
import { MAX_LINES, MAX_QUANTITY, nameText } from "./order-tools";
import { isoDate } from "./tool-helpers";
import { tenantEnvelopeSchema } from "./tenant";

/** An order's reference: letters and digits of any language, spaces and . _ / # - only, so it can't hold hidden text or markup. */
const ORDER_REF = /^[\p{L}\p{M}\p{N} ._/#-]{1,50}$/u;

/**
 * The shapes of a bulk order import (step 12): the CSV the user sends, the
 * orders it becomes, and the queue message that carries them to the consumer.
 * The tool and the consumer share these, so a message is checked against the
 * same schema it was built from.
 */

/** The exact header bulk_import_orders accepts, in this order. */
export const IMPORT_COLUMNS = ["order_ref", "order_date", "customer", "product", "quantity", "unit_price"] as const;

/**
 * Limits. The CSV travels inside the tool call, so it passes through the
 * model's context and must stay small (MCP's file-uploads extension would
 * lift this; see NOTES.md). 1,000 rows make at most 20 messages of 50 rows,
 * which fits one sendBatch (100 messages, 256 KB).
 */
export const MAX_CSV_CHARS = 100_000;
export const MAX_IMPORT_ROWS = 1000;
/** Rows per queue message. A message holds whole orders only, so it may hold fewer. */
export const ROWS_PER_MESSAGE = 50;
/** The highest unit price the database column numeric(10,2) can hold. */
export const MAX_UNIT_PRICE = 99_999_999.99;

// ---------- one order line, as the queue message carries it ----------

export const importLineSchema = z
  .object({
    /** The spreadsheet row it came from (header = row 1). */
    rowNo: z.number().int().min(2).max(MAX_IMPORT_ROWS + 1),
    product: nameText,
    quantity: z.number().int().min(1).max(MAX_QUANTITY),
    /** The price from the CSV, or null to use the product's list price at import time. */
    unitPrice: z.number().positive().max(MAX_UNIT_PRICE).nullable(),
  })
  .strict();

export const importOrderSchema = z
  .object({
    orderRef: z.string().regex(ORDER_REF),
    orderDate: isoDate,
    customer: nameText,
    lines: z.array(importLineSchema).min(1).max(MAX_LINES),
  })
  .strict();
export type ImportOrder = z.infer<typeof importOrderSchema>;

/**
 * One queue message: whole orders of one import, with the tenant envelope
 * (ids only: no role, no tier), so the consumer knows whose work it is and
 * re-checks that person's membership and role before writing anything.
 */
export const importMessageSchema = z
  .object({
    v: z.literal(1),
    kind: z.literal("order-import"),
    tenant: tenantEnvelopeSchema,
    importId: z.uuid(),
    orders: z.array(importOrderSchema).min(1).max(ROWS_PER_MESSAGE),
  })
  .strict()
  .refine((m) => m.orders.reduce((n, o) => n + o.lines.length, 0) <= ROWS_PER_MESSAGE, "Too many rows in one message.");
export type ImportMessage = z.infer<typeof importMessageSchema>;

// ---------- reading the CSV ----------

/** A row that can't be imported, with the reason in words the user can act on. */
export interface RejectedRow {
  row: number;
  orderRef: string | null;
  reason: string;
}

export interface ImportPlan {
  totalRows: number;
  orders: ImportOrder[];
  rejected: RejectedRow[];
}

/** A whole-import problem (wrong header, too big): nothing is recorded or sent. */
export class ImportInputError extends Error {}

const today = () => new Date().toISOString().slice(0, 10);

/** A real calendar date, YYYY-MM-DD, from 2000 up to today. */
function checkDate(text: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return "order_date must be written YYYY-MM-DD, for example 2026-03-15";
  const date = new Date(`${text}T00:00:00Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== text) return `order_date ${text} is not a real date`;
  if (text < "2000-01-01") return `order_date ${text} is before 2000`;
  if (text > today()) return `order_date ${text} is in the future`;
  return null;
}

/** Checks one data row and returns its order line, or the reason it can't be imported. */
function readRow(fields: string[], row: number): { ok: true; ref: string; date: string; customer: string; line: ImportOrder["lines"][number] } | { ok: false; ref: string | null; reason: string } {
  const [rawRef, rawDate, rawCustomer, rawProduct, rawQuantity, rawPrice] = fields.map((f) => f.trim());
  // Kept at most 100 characters (the ledger column), even when it is too long to import.
  const ref = rawRef ? rawRef.slice(0, 100) : null;
  const fail = (reason: string) => ({ ok: false as const, ref, reason });

  if (fields.length !== IMPORT_COLUMNS.length) return fail(`has ${fields.length} columns instead of ${IMPORT_COLUMNS.length}`);
  if (!ref) return fail("order_ref is empty");
  if (ref.length > 50) return fail("order_ref is longer than 50 characters");
  if (!ORDER_REF.test(ref)) return fail("order_ref may hold only letters, digits, spaces and . _ / # -");
  const dateProblem = checkDate(rawDate);
  if (dateProblem) return fail(dateProblem);
  const customer = nameText.safeParse(rawCustomer);
  if (!customer.success) return fail(`customer: ${customer.error.issues[0].message}`);
  const product = nameText.safeParse(rawProduct);
  if (!product.success) return fail(`product: ${product.error.issues[0].message}`);
  if (!/^\d+$/.test(rawQuantity)) return fail(`quantity '${rawQuantity.slice(0, 20)}' is not a whole number`);
  const quantity = Number(rawQuantity);
  if (quantity < 1 || quantity > MAX_QUANTITY) return fail(`quantity must be from 1 to ${MAX_QUANTITY}`);
  let unitPrice: number | null = null;
  if (rawPrice !== "") {
    if (!/^\d+(\.\d{1,2})?$/.test(rawPrice)) return fail(`unit_price '${rawPrice.slice(0, 20)}' must be a number with at most 2 decimals, or empty for the list price`);
    unitPrice = Number(rawPrice);
    if (unitPrice <= 0 || unitPrice > MAX_UNIT_PRICE) return fail(`unit_price must be above 0 and at most ${MAX_UNIT_PRICE}`);
  }
  return { ok: true, ref, date: rawDate, customer: customer.data, line: { rowNo: row, product: product.data, quantity, unitPrice } };
}

/**
 * Reads the CSV into orders. Throws ImportInputError for a problem with the
 * whole file (no header, wrong header, too many rows), so nothing is recorded.
 * Problems with single rows go into `rejected` instead, and an order with any
 * rejected row is rejected whole: importing it without that line would record
 * a wrong order.
 */
export function planImport(csv: string): ImportPlan {
  let records;
  try {
    records = parseCsv(csv);
  } catch (error) {
    if (error instanceof CsvError) throw new ImportInputError(error.message);
    throw error;
  }
  const [header, ...data] = records;
  const expected = IMPORT_COLUMNS.join(",");
  if (!header || header.fields.map((f) => f.trim().toLowerCase()).join(",") !== expected) {
    throw new ImportInputError(`The first row must be exactly this header: ${expected}`);
  }
  if (data.length === 0) throw new ImportInputError("The CSV has a header but no rows to import.");
  if (data.length > MAX_IMPORT_ROWS) {
    throw new ImportInputError(`The CSV has ${data.length} rows; one import takes at most ${MAX_IMPORT_ROWS}. Split it into smaller files and import each one.`);
  }

  const rejected: RejectedRow[] = [];
  // Orders in the order their first row appears, so batches follow the file.
  const byRef = new Map<string, { order: ImportOrder; problem: string | null; rows: number[] }>();
  const badRows = new Map<string, number[]>();

  for (const record of data) {
    const result = readRow(record.fields, record.row);
    if (!result.ok) {
      rejected.push({ row: record.row, orderRef: result.ref, reason: `row ${record.row}: ${result.reason}` });
      if (result.ref) badRows.set(result.ref, [...(badRows.get(result.ref) ?? []), record.row]);
      continue;
    }
    const entry = byRef.get(result.ref);
    if (!entry) {
      byRef.set(result.ref, { order: { orderRef: result.ref, orderDate: result.date, customer: result.customer, lines: [result.line] }, problem: null, rows: [record.row] });
      continue;
    }
    entry.rows.push(record.row);
    const { order } = entry;
    if (entry.problem) continue;
    if (order.orderDate !== result.date || order.customer.toLowerCase() !== result.customer.toLowerCase()) {
      entry.problem = `every row of order ${result.ref} must have the same order_date and customer (see row ${record.row})`;
    } else if (order.lines.some((l) => l.product.toLowerCase() === result.line.product.toLowerCase())) {
      entry.problem = `order ${result.ref} lists ${result.line.product} twice (row ${record.row}); add the quantities together in one row`;
    } else if (order.lines.length >= MAX_LINES) {
      entry.problem = `order ${result.ref} has more than ${MAX_LINES} products`;
    } else {
      order.lines.push(result.line);
    }
  }

  const orders: ImportOrder[] = [];
  for (const [ref, entry] of byRef) {
    const bad = badRows.get(ref);
    const problem = entry.problem ?? (bad ? `not imported, because row ${bad[0]} of the same order (${ref}) has a problem` : null);
    if (problem) {
      for (const row of entry.rows) rejected.push({ row, orderRef: ref, reason: `row ${row}: ${problem}` });
    } else {
      orders.push(entry.order);
    }
  }
  rejected.sort((a, b) => a.row - b.row);
  return { totalRows: data.length, orders, rejected };
}

/**
 * Packs orders into queue messages of at most ROWS_PER_MESSAGE rows, never
 * splitting an order (an order has at most MAX_LINES rows, so one alone always fits).
 */
export function toMessages(orders: ImportOrder[], importId: string, tenant: z.infer<typeof tenantEnvelopeSchema>): ImportMessage[] {
  const messages: ImportMessage[] = [];
  let current: ImportOrder[] = [];
  let rows = 0;
  for (const order of orders) {
    if (rows + order.lines.length > ROWS_PER_MESSAGE && current.length > 0) {
      messages.push({ v: 1, kind: "order-import", tenant, importId, orders: current });
      current = [];
      rows = 0;
    }
    current.push(order);
    rows += order.lines.length;
  }
  if (current.length > 0) messages.push({ v: 1, kind: "order-import", tenant, importId, orders: current });
  return messages;
}

/** sendBatch takes at most 100 messages and 256 KB in one call; these leave room for each message's own overhead. */
const MAX_MESSAGES_PER_SEND = 100;
const MAX_BYTES_PER_SEND = 200_000;

/** Splits messages into groups small enough for one sendBatch call each. */
export function sendGroups(messages: ImportMessage[]): ImportMessage[][] {
  const groups: ImportMessage[][] = [];
  let group: ImportMessage[] = [];
  let bytes = 0;
  for (const message of messages) {
    const size = new TextEncoder().encode(JSON.stringify(message)).length;
    if (group.length > 0 && (group.length >= MAX_MESSAGES_PER_SEND || bytes + size > MAX_BYTES_PER_SEND)) {
      groups.push(group);
      group = [];
      bytes = 0;
    }
    group.push(message);
    bytes += size;
  }
  if (group.length > 0) groups.push(group);
  return groups;
}
