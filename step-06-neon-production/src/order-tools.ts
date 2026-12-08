import type { McpServer } from "@modelcontextprotocol/server";
import type { Client } from "pg";
import { z } from "zod";
import { withClient } from "./db";
import type { Identity } from "./identity";
import { IN_RANGE, QUESTIONS } from "./questions";
import { tenantOf } from "./tenant";
import { dateRangeError, isoDate, READ_ONLY, type Row, rowSchema, safely, toolError } from "./tool-helpers";

/*
 * list_orders and get_sales_summary: browsing a company's orders a page at a
 * time, and totals that fit in a few lines. Both keep their replies small,
 * because a tool result goes straight into the model's context: thousands of
 * rows would crowd out the user's question (book lesson 19.17).
 *
 * As everywhere, the SQL is fixed, $1 is the company from the verified token,
 * and the model's values only ever arrive as parameters.
 */

// ---------- list_orders ----------

/**
 * The filters, shared by the page query and the totals query, so "matching"
 * always means the same orders. $1 company, $2 from, $3 to (IN_RANGE, the same
 * date filter the ten questions use), $4 customer name pattern, $5 product
 * name pattern. A product filter keeps whole orders that contain a matching
 * product, so their totals stay true.
 */
const ORDER_FILTER = `
  o.org_id = $1 and ${IN_RANGE}
  and ($4::text is null or cu.name ilike $4)
  and ($5::text is null or exists (
        select 1
        from order_items fi
        join products fp on fp.org_id = fi.org_id and fp.product_id = fi.product_id
        where fi.org_id = o.org_id and fi.order_id = o.order_id and fp.name ilike $5))`;

/**
 * One page, newest first. Keyset ("cursor") pagination: the next page starts
 * after the last (order_date, order_id) seen ($6, $7), instead of OFFSET, so
 * it stays fast deep into the list and doesn't skip or repeat an order when a
 * new one arrives between pages. $8 is the page size plus one, to learn
 * whether another page exists without counting.
 */
const LIST_ORDERS_SQL = `
  select o.order_id,
         o.order_date::text as order_date,
         cu.name as customer,
         cu.city,
         string_agg(p.name || ' x' || oi.quantity, ', ' order by oi.line_no) as items,
         round(sum(oi.quantity * oi.unit_price), 2)::float8 as total
  from orders o
  join customers cu   on cu.org_id = o.org_id and cu.customer_id = o.customer_id
  join order_items oi on oi.org_id = o.org_id and oi.order_id = o.order_id
  join products p     on p.org_id = oi.org_id and p.product_id = oi.product_id
  where ${ORDER_FILTER}
    and ($6::date is null or (o.order_date, o.order_id) < ($6::date, $7::int))
  group by o.order_id, o.order_date, cu.name, cu.city
  order by o.order_date desc, o.order_id desc
  limit $8`;

/** How many orders match the filters in all, and their revenue: one line, whatever the page. */
const MATCHING_TOTALS_SQL = `
  select count(*)::int as orders, coalesce(round(sum(order_total), 2), 0)::float8 as revenue
  from (
    select sum(oi.quantity * oi.unit_price) as order_total
    from orders o
    join customers cu   on cu.org_id = o.org_id and cu.customer_id = o.customer_id
    join order_items oi on oi.org_id = o.org_id and oi.order_id = o.order_id
    where ${ORDER_FILTER}
    group by o.order_id
  ) as matching`;

/** The position after the last order on a page. Opaque to the model: it just passes it back. */
const cursorSchema = z.object({ d: isoDate, id: z.number().int().positive() }).strict();
type Cursor = z.infer<typeof cursorSchema>;

const encodeCursor = (cursor: Cursor) =>
  btoa(JSON.stringify(cursor)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");

function decodeCursor(text: string): Cursor | null {
  try {
    const json = atob(text.replaceAll("-", "+").replaceAll("_", "/"));
    const parsed = cursorSchema.safeParse(JSON.parse(json));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** "tea" becomes "%tea%", with % and _ typed by the user matched literally, not as wildcards. */
const containsPattern = (text: string | undefined) =>
  text === undefined ? null : `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

const orderSchema = z.object({
  order_id: z.number(),
  order_date: z.string(),
  customer: z.string(),
  city: z.string(),
  items: z.string().describe("Each product with its quantity, for example 'Green Tea x2, Crisps x10'."),
  total: z.number(),
});

// ---------- get_sales_summary ----------

/**
 * Each grouping reuses the answer_business_question query that already gives
 * it, so the two tools can never disagree on a number.
 */
const SUMMARIES = {
  month: QUESTIONS.monthly_revenue,
  product: QUESTIONS.top_products,
  customer: QUESTIONS.best_customers,
} as const;
const GROUPINGS = Object.keys(SUMMARIES) as [keyof typeof SUMMARIES, ...(keyof typeof SUMMARIES)[]];

export function registerOrderTools(server: McpServer, identity: Identity, connectionString: string): void {
  const { orgId } = tenantOf(identity);
  const run = <T>(work: (client: Client) => Promise<T>) => withClient(connectionString, work);

  server.registerTool(
    "list_orders",
    {
      title: "List orders",
      description:
        "List the signed-in user's company orders, newest first, one page at a time: each order's id, date, " +
        "customer, city, products with quantities, and total. Filter by date range, by customer name or by product " +
        "name (each matches part of the name, ignoring case). Every page also says how many orders match in all and " +
        "their revenue. If nextCursor is not null and the user wants more, call again with the same filters and " +
        "that cursor. For totals by month, product or customer use get_sales_summary instead of paging through everything.",
      inputSchema: z
        .object({
          from: isoDate.optional().describe("Only orders on or after this date, for example 2026-01-01."),
          to: isoDate.optional().describe("Only orders on or before this date, for example 2026-03-31."),
          customer: z.string().trim().min(1).max(100).optional().describe("Part of a customer's name, for example 'khyber'."),
          product: z.string().trim().min(1).max(100).optional().describe("Part of a product's name: orders that contain it."),
          limit: z.number().int().min(1).max(50).default(20).describe("Orders per page, 1 to 50. Defaults to 20."),
          cursor: z.string().max(200).optional().describe("The nextCursor from the previous page. Leave out for the first page."),
        })
        .strict(),
      outputSchema: z.object({
        orders: z.array(orderSchema),
        nextCursor: z.string().nullable().describe("Pass this back for the next page; null when this is the last page."),
        matching: z.object({ orders: z.number(), revenue: z.number() }).describe("All orders that match the filters, not just this page."),
      }),
      annotations: READ_ONLY,
    },
    async ({ from, to, customer, product, limit, cursor }) => {
      const rangeError = dateRangeError(from, to);
      if (rangeError) return rangeError;

      const after = cursor === undefined ? null : decodeCursor(cursor);
      if (cursor !== undefined && !after) {
        return toolError("That cursor isn't one list_orders gave out. Call list_orders again without a cursor to start from the newest order.");
      }

      const filters = [orgId, from ?? null, to ?? null, containsPattern(customer), containsPattern(product)];
      const result = await safely(() =>
        run(async (client) => ({
          rows: (await client.query<z.infer<typeof orderSchema>>(LIST_ORDERS_SQL, [...filters, after?.d ?? null, after?.id ?? null, limit + 1])).rows,
          matching: (await client.query<{ orders: number; revenue: number }>(MATCHING_TOTALS_SQL, filters)).rows[0],
        })),
      );
      if (!result.ok) return result.error;

      const { rows, matching } = result.value;
      const orders = rows.slice(0, limit);
      const last = orders.at(-1);
      const nextCursor = rows.length > limit && last ? encodeCursor({ d: last.order_date, id: last.order_id }) : null;

      const lines = orders.map((o) => `- #${o.order_id} ${o.order_date} ${o.customer} (${o.city}): ${o.items} = ${o.total}`);
      const text =
        `${matching.orders} order(s) match, revenue ${matching.revenue}. Showing ${orders.length}` +
        `${cursor ? " (a later page)" : ""}:\n${lines.join("\n") || "(no orders)"}` +
        (nextCursor ? `\nMore orders: call again with cursor "${nextCursor}".` : "\nThis is the last page.");
      return { content: [{ type: "text", text }], structuredContent: { orders, nextCursor, matching } };
    },
  );

  server.registerTool(
    "get_sales_summary",
    {
      title: "Sales totals by month, product or customer",
      description:
        "Totals of the signed-in user's company sales grouped by month, by product or by customer, optionally for a " +
        "date range, plus the grand total. Months come oldest first (the most recent 'limit' months if there are " +
        "more); products and customers come biggest revenue first (the top 'limit'). Use it for 'how much did we sell " +
        "each month', 'which products sell best' or 'who are our biggest customers'. To see individual orders use list_orders.",
      inputSchema: z
        .object({
          group_by: z.enum(GROUPINGS).describe("month, product or customer."),
          from: isoDate.optional().describe("Only count orders on or after this date, for example 2026-01-01."),
          to: isoDate.optional().describe("Only count orders on or before this date, for example 2026-12-31."),
          limit: z.number().int().min(1).max(24).default(12).describe("How many groups to return, 1 to 24. Defaults to 12."),
        })
        .strict(),
      outputSchema: z.object({
        group_by: z.string(),
        from: z.string().nullable(),
        to: z.string().nullable(),
        rows: z.array(rowSchema),
        moreGroups: z.boolean().describe("True when more groups exist than the ones returned."),
        total: z.object({ orders: z.number(), revenue: z.number() }).describe("All orders in the period, not just the groups shown."),
      }),
      annotations: READ_ONLY,
    },
    async ({ group_by, from, to, limit }) => {
      const rangeError = dateRangeError(from, to);
      if (rangeError) return rangeError;

      const { title, sql } = SUMMARIES[group_by];
      // Products and customers: ask for one extra row to learn whether more exist. Months have no limit in SQL.
      const values = group_by === "month" ? [orgId, from ?? null, to ?? null] : [orgId, from ?? null, to ?? null, limit + 1];
      const result = await safely(() =>
        run(async (client) => ({
          rows: (await client.query<Row>(sql, values)).rows,
          total: (await client.query<{ orders: number; revenue: number }>(QUESTIONS.average_order_value.sql, [orgId, from ?? null, to ?? null])).rows[0],
        })),
      );
      if (!result.ok) return result.error;

      const { total } = result.value;
      const moreGroups = result.value.rows.length > limit;
      // Months are oldest first, so the most recent ones are at the end.
      const rows = group_by === "month" ? result.value.rows.slice(-limit) : result.value.rows.slice(0, limit);
      const period = from || to ? ` (${from ?? "start"} to ${to ?? "today"})` : "";
      const lines = rows.map((row) => `- ${Object.values(row).join(" · ")}`);
      const text =
        `${title}${period}:\n${lines.join("\n") || "(no sales)"}` +
        (moreGroups ? `\n(${rows.length} shown; more exist)` : "") +
        `\nTotal: ${total.orders} order(s), revenue ${total.revenue}.`;
      return {
        content: [{ type: "text", text }],
        structuredContent: { group_by, from: from ?? null, to: to ?? null, rows, moreGroups, total: { orders: total.orders, revenue: total.revenue } },
      };
    },
  );
}
