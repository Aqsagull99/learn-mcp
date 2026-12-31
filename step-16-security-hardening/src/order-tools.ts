import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import type { Client } from "pg";
import { z } from "zod";
import { type CreateOrderArgs, type CreatedOrder, createdOrderSchema, listOrdersOutput, type Order, type OrderFormData, orderFormOutput, salesSummaryOutput } from "./order-shapes";
import { emitOrderEvents, publishOutboxEvents } from "./event-outbox";
import { IN_RANGE, QUESTIONS } from "./questions";
import { forTenant, type TenantContext } from "./tenant";
import { writeLimit } from "./rate-limit";
import { dateRangeError, isoDate, READ_ONLY, type Row, safely, searchText, ToolInputError, toolError } from "./tool-helpers";
import { HIDDEN_TEXT_MESSAGE, noHiddenText } from "./untrusted";
import { widgetUri } from "./widgets";
import { NEEDS, withScope } from "./scopes";
import { confirm, confirmationToken } from "./confirm";

/*
 * list_orders and get_sales_summary: browsing a company's orders a page at a
 * time, and totals that fit in a few lines. create_order: the one write tool.
 * The read tools keep their replies small,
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
export const LIST_ORDERS_SQL = `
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
export const MATCHING_TOTALS_SQL = `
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

/**
 * The most a list_orders result may weigh, counting its text and its structured
 * copy. Claude's hosts cut a tool result at about 150,000 characters and then
 * pass the widget a note instead of the data (build-mcp-app skill, payload
 * budgeting). 50 short orders are about 10,000, but 50 orders of 20 long
 * product names each could pass the cap, so a page that would is made shorter
 * and the rest moves to the next page: nothing is cut out of an order.
 */
export const RESULT_BUDGET = 120_000;

/**
 * One page of orders as a tool result: a short text for the model and the same
 * page as structuredContent for the OrdersTable widget. rows holds up to
 * limit + 1 orders (the extra one only says another page exists). If the page
 * is over RESULT_BUDGET it loses orders from its end, and the cursor points
 * after the last order kept, so they come on the next page.
 */
export function listOrdersResult(rows: Order[], limit: number, matching: { orders: number; revenue: number }, laterPage: boolean) {
  const build = (count: number) => {
    const orders = rows.slice(0, count);
    const last = orders.at(-1);
    const nextCursor = rows.length > count && last ? encodeCursor({ d: last.order_date, id: last.order_id }) : null;
    const lines = orders.map((o) => `- #${o.order_id} ${o.order_date} ${o.customer} (${o.city}): ${o.items} = ${o.total}`);
    const text =
      `${matching.orders} order(s) match, revenue ${matching.revenue}. Showing ${orders.length}` +
      `${laterPage ? " (a later page)" : ""}:\n${lines.join("\n") || "(no orders)"}` +
      (nextCursor ? `\nMore orders: call again with cursor "${nextCursor}".` : "\nThis is the last page.");
    return { content: [{ type: "text" as const, text }], structuredContent: { orders, nextCursor, matching } };
  };
  let count = Math.min(limit, rows.length);
  let result = build(count);
  // One order always stays, so the user can still page on, however long it is.
  while (count > 1 && JSON.stringify(result).length > RESULT_BUDGET) result = build(--count);
  return result;
}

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

// ---------- create_order ----------

/** Adds a row and changes nothing that exists; calling twice makes two orders. */
export const CREATES = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;

/** A name as people type it: trimmed, inner spaces collapsed, at most 100 characters. */
export const nameText = z
  .string()
  .trim()
  .min(1, "Give a name.")
  .max(100, "Names are at most 100 characters.")
  .transform((value) => value.replace(/\s+/g, " "))
  .refine(noHiddenText, HIDDEN_TEXT_MESSAGE);

/** Limits shared by create_order and the draft order (src/draft-tools.ts, src/user-state.ts). */
export const MAX_QUANTITY = 1000;
export const MAX_LINES = 20;

/** One order line as the model gives it: a product name and a whole quantity. */
export const orderLineInput = z
  .object({
    product: nameText.describe("The product's exact name, for example 'Cooking Oil 5L'."),
    quantity: z
      .number()
      .int("Quantities are whole units.")
      .min(1, "Each quantity is at least 1.")
      .max(MAX_QUANTITY, `At most ${MAX_QUANTITY} units of one product per order.`),
  })
  .strict();

export const createOrderInput = z
  .object({
    customer: nameText.describe("The customer's exact name (as list_orders shows it) or email, for example 'Khyber Wholesale'."),
    items: z
      .array(orderLineInput)
      .min(1, "An order needs at least one product.")
      .max(MAX_LINES, `At most ${MAX_LINES} products in one order.`)
      .refine(
        (items) => new Set(items.map((item) => item.product.toLowerCase())).size === items.length,
        "Each product may appear once; add its quantities together instead.",
      )
      .describe("The products and how many of each. Prices are not given: each line takes the product's current list price."),
  })
  .strict();

// ---------- open_order_form ----------

/** How many customers and products the order form lists. A small distributor has far fewer; the cap keeps the result small. */
export const FORM_LIMIT = 200;

/**
 * The company's customers for the order form, by name. The email comes along
 * only where the name alone can't say which customer is meant: two share it, or
 * create_order would tidy or refuse the name. $1 company, $2 the cap plus one.
 */
export const ORDER_FORM_CUSTOMERS_SQL = `
  select name,
         case when count(*) over (partition by lower(name)) > 1 or length(name) > 100
                or name <> btrim(regexp_replace(name, '\\s+', ' ', 'g'))
              then email end as email,
         city
  from customers
  where org_id = $1
  order by lower(name), customers.email
  limit $2`;

/** The company's products for the order form, with today's list price. $1 company, $2 the cap plus one. */
export const ORDER_FORM_PRODUCTS_SQL = `
  select p.name, c.name as category, p.list_price::float8 as list_price
  from products p
  join categories c on c.org_id = p.org_id and c.category_id = p.category_id
  where p.org_id = $1
  order by lower(p.name)
  limit $2`;

/** A customer by email or exact name, ignoring case. $1 company, $2 the name or email. */
export const FIND_CUSTOMER_SQL = `
  select customer_id, name
  from customers
  where org_id = $1 and (lower(email) = lower($2) or lower(name) = lower($2))
  order by customer_id
  limit 3`;

/** Products by exact name, ignoring case, with their price now. $1 company, $2 lower-case names. */
export const FIND_PRODUCTS_SQL = `
  select lower(name) as key, product_id, name, list_price::float8 as list_price
  from products
  where org_id = $1 and lower(name) = any($2::text[])`;

/** The order row. $1 company, $2 customer, $3 date, $4 the user who records it. */
export const INSERT_ORDER_SQL = `
  insert into orders (org_id, customer_id, order_date, created_by)
  values ($1, $2, $3::date, $4)
  returning order_id`;

/**
 * All the lines in one statement. unit_price is copied from list_price on
 * purpose (step 5): the order keeps the price it was sold at, even if the list
 * price changes later. It is read inside the same statement, so the line gets
 * the price as it is at this moment. $1 company, $2 order, $3 line numbers,
 * $4 product ids, $5 quantities.
 */
export const INSERT_ORDER_ITEMS_SQL = `
  insert into order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
  select $1, $2, line.line_no, p.product_id, line.quantity, p.list_price
  from unnest($3::int[], $4::int[], $5::int[]) as line(line_no, product_id, quantity)
  join products p on p.org_id = $1 and p.product_id = line.product_id
  returning line_no, unit_price::float8 as unit_price`;

/**
 * The customer by email or by exact name (ignoring case), in the caller's
 * company only. "Not found" reads the same whether the customer doesn't exist
 * or belongs to another company, so the answer never reveals another
 * company's customers (book lesson 19.10).
 */
async function findCustomer(client: Client, orgId: string, text: string) {
  const { rows } = await client.query<{ customer_id: number; name: string }>(FIND_CUSTOMER_SQL, [orgId, text]);
  if (rows.length === 0) {
    throw new ToolInputError(
      `No customer called '${text}' in your company. Check the exact name with list_orders or get_sales_summary (group_by: customer), or use the customer's email.`,
    );
  }
  if (rows.length > 1) {
    throw new ToolInputError(`More than one customer is called '${text}'. Use the customer's email instead of the name.`);
  }
  return rows[0];
}

/** The server's date, not the model's: an order is recorded on the day it is made. */
const today = () => new Date().toISOString().slice(0, 10);

/** The order's customer and products, in the caller's company only, with each price now. */
async function findOrderParts(client: Client, orgId: string, { customer, items }: CreateOrderArgs) {
  const buyer = await findCustomer(client, orgId, customer);
  const { rows: products } = await client.query<{ key: string; product_id: number; name: string; list_price: number }>(
    FIND_PRODUCTS_SQL,
    [orgId, items.map((item) => item.product.toLowerCase())],
  );
  const byName = new Map(products.map((p) => [p.key, p]));
  const missing = items.filter((item) => !byName.has(item.product.toLowerCase())).map((item) => `'${item.product}'`);
  if (missing.length > 0) {
    throw new ToolInputError(
      `No product called ${missing.join(", ")} in your company, so no order was recorded. Check the exact names with get_sales_summary (group_by: product).`,
    );
  }
  const lines = items.map((item, index) => ({ line_no: index + 1, product: byName.get(item.product.toLowerCase())!, quantity: item.quantity }));
  return { buyer, lines };
}

/**
 * What recording this order would do, in words, for the user to confirm. It
 * names the prices, so a yes given before a price change no longer counts.
 */
export async function orderQuestion(ctx: TenantContext, order: CreateOrderArgs): Promise<string> {
  const { buyer, lines } = await forTenant(ctx, (client) => findOrderParts(client, ctx.orgId, order), { readOnly: true });
  const total = Math.round(lines.reduce((sum, l) => sum + l.product.list_price * l.quantity, 0) * 100) / 100;
  return (
    `This records an order for ${buyer.name}, dated ${today()}: ${lines.map((l) => `${l.product.name} x${l.quantity} at ${l.product.list_price}`).join(", ")}. ` +
    `Total ${total}. A recorded order can't be edited or deleted.`
  );
}

/**
 * Records one order in the caller's company: finds the customer and every
 * product, inserts the order and its lines at today's list prices, all in one
 * write transaction with the company set. Throws ToolInputError (with a
 * message that says what to change) for an unknown customer or product;
 * nothing is saved then. create_order and submit_draft both call it, so an
 * order recorded either way is checked and saved in exactly the same way.
 */
export async function recordOrder(ctx: TenantContext, input: CreateOrderArgs): Promise<CreatedOrder> {
  const { orgId, userId } = ctx;
  const orderDate = today();

  // One transaction, with the company set: the order, its lines and its events
  // commit together, or none of them is kept.
  const { order, events } = await forTenant(ctx, async (client) => {
    const { buyer, lines } = await findOrderParts(client, orgId, input);

    const { rows: created } = await client.query<{ order_id: number }>(INSERT_ORDER_SQL, [orgId, buyer.customer_id, orderDate, userId]);
    const orderId = created[0].order_id;

    const { rows: inserted } = await client.query<{ line_no: number; unit_price: number }>(INSERT_ORDER_ITEMS_SQL, [
      orgId,
      orderId,
      lines.map((l) => l.line_no),
      lines.map((l) => l.product.product_id),
      lines.map((l) => l.quantity),
    ]);
    // A product removed between the two statements would drop its line silently: refuse
    // the whole order instead (throwing rolls back the order row too).
    if (inserted.length !== lines.length) {
      throw new ToolInputError("A product changed while the order was being recorded, so nothing was saved. Try again.");
    }
    const priceOf = new Map(inserted.map((row) => [row.line_no, row.unit_price]));

    const orderItems = lines.map((l) => {
      const unitPrice = priceOf.get(l.line_no) ?? l.product.list_price;
      return { line_no: l.line_no, product: l.product.name, quantity: l.quantity, unit_price: unitPrice, line_total: Math.round(unitPrice * l.quantity * 100) / 100 };
    });
    const total = Math.round(orderItems.reduce((sum, l) => sum + l.line_total, 0) * 100) / 100;
    const saved = { order_id: orderId, order_date: orderDate, customer: buyer.name, items: orderItems, total };
    // Transactional outbox: saved with the order, sent to the queue only after the commit.
    const emitted = await emitOrderEvents(client, ctx, saved);
    return { order: saved, events: emitted };
  });
  // A failed send does not fail the order: the row stays unpublished for the sweep.
  await publishOutboxEvents(ctx, events);
  return order;
}

/** The reply text for a recorded order, the same from create_order and submit_draft. */
export function recordedOrderText(order: CreatedOrder): string {
  return (
    `Recorded order #${order.order_id} for ${order.customer} on ${order.order_date}:\n` +
    order.items.map((l) => `- ${l.product} x${l.quantity} at ${l.unit_price} = ${l.line_total}`).join("\n") +
    `\nTotal: ${order.total}`
  );
}

export function registerOrderTools(server: McpServer, ctx: TenantContext): void {
  const { orgId } = ctx;
  // Read tools run in a READ ONLY transaction with the company set; create_order in a writable one.
  const run = <T>(work: (client: Client) => Promise<T>) => forTenant(ctx, work, { readOnly: true });

  registerAppTool(
    withScope(server, NEEDS.read),
    "list_orders",
    {
      title: "Orders table: browse individual orders",
      // MCP Apps: a host that supports it shows the OrdersTable widget with the
      // result; any other host ignores _meta and shows the text content as before.
      _meta: { ui: { resourceUri: widgetUri("orders-table") } },
      // Each widget tool's description starts with what it SHOWS and when to pick
      // it, then names the other two, so the model tells them apart by the user's
      // words: see the orders (table), see totals or a trend (chart), enter an
      // order (form). The model reads only these descriptions when it chooses.
      description:
        "Shows an interactive orders table. Use it when the user wants to see, find, check or browse individual " +
        "orders: 'show me last week's orders', 'which orders did Khyber Wholesale place', 'did anyone order cooking " +
        "oil in March'. Lists the signed-in user's company orders, newest first, a page at a " +
        "time: id, date, customer, city, products with quantities, and total. Filter by date range, customer name or " +
        "product name (each matches part of the name, ignoring case). Totals are in the company's currency (see " +
        "get_company_settings). Every page also says how many orders match and " +
        "their revenue. If nextCursor is not null and the user wants more, call again with the same filters and that " +
        "cursor. The table has its own 'Load more' button, so summarise in your reply instead of repeating every order. " +
        "When an order.created event arrives, call this with from and to set to its order_date and customer set to its customer to show that order. " +
        "Not for totals, trends, rankings or charts: use get_sales_summary. Not for entering an order: use open_order_form.",
      inputSchema: z
        .object({
          from: isoDate.optional().describe("Only orders on or after this date, for example 2026-01-01."),
          to: isoDate.optional().describe("Only orders on or before this date, for example 2026-03-31."),
          customer: searchText(1, 100, "Give part of a name.", "At most 100 characters.").optional().describe("Part of a customer's name, for example 'khyber'."),
          product: searchText(1, 100, "Give part of a name.", "At most 100 characters.").optional().describe("Part of a product's name: orders that contain it."),
          limit: z.number().int().min(1).max(50).default(20).describe("Orders per page, 1 to 50. Defaults to 20."),
          cursor: z.string().max(200).optional().describe("The nextCursor from the previous page. Leave out for the first page."),
        })
        .strict(),
      outputSchema: listOrdersOutput,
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
          rows: (await client.query<Order>(LIST_ORDERS_SQL, [...filters, after?.d ?? null, after?.id ?? null, limit + 1])).rows,
          matching: (await client.query<{ orders: number; revenue: number }>(MATCHING_TOTALS_SQL, filters)).rows[0],
        })),
      );
      if (!result.ok) return result.error;

      const { rows, matching } = result.value;
      return listOrdersResult(rows, limit, matching, cursor !== undefined);
    },
  );

  registerAppTool(
    withScope(server, NEEDS.read),
    "get_sales_summary",
    {
      title: "Sales chart: revenue by month, product or customer",
      // MCP Apps: hosts that support it draw the result as the SalesChart widget.
      _meta: { ui: { resourceUri: widgetUri("sales-chart") } },
      description:
        "Shows a bar chart of revenue. Use it when the user asks about totals, trends, comparisons or rankings, or " +
        "asks for a chart or graph: 'how are sales trending this year' or 'revenue by month' (group_by month), " +
        "'which products sell best' (product), 'who are our biggest customers' (customer). Totals of the signed-in " +
        "user's company sales grouped by month, product or customer, optionally for a date range, plus the grand " +
        "total. Months come oldest first (the most recent 'limit' months if there are more); products and customers " +
        "biggest revenue first (the top 'limit'). Amounts are in the company's currency (see get_company_settings); never " +
        "convert them. Point out the trend or the leaders in your reply instead of " +
        "repeating every number. Not for individual orders: use list_orders. Not for entering an order: use open_order_form.",
      inputSchema: z
        .object({
          group_by: z.enum(GROUPINGS).describe("month, product or customer."),
          from: isoDate.optional().describe("Only count orders on or after this date, for example 2026-01-01."),
          to: isoDate.optional().describe("Only count orders on or before this date, for example 2026-12-31."),
          limit: z.number().int().min(1).max(24).default(12).describe("How many groups to return, 1 to 24. Defaults to 12."),
        })
        .strict(),
      outputSchema: salesSummaryOutput,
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

  registerAppTool(
    withScope(server, NEEDS.read),
    "open_order_form",
    {
      title: "Order form: enter a new order",
      // MCP Apps: hosts that support it show the OrderForm widget, which records the order itself.
      _meta: { ui: { resourceUri: widgetUri("order-form") } },
      description:
        "Shows a new-order form. Use it when the user wants to enter, add, place or take a new order and hasn't given " +
        "the customer, every product and every quantity, or asks for a form: 'I want to enter an order', 'new order " +
        "for Indus Mart', 'let me fill in an order'. In the form the user picks a customer and products, sets " +
        "quantities, sees the total at today's list prices, then records the order and confirms it. It records nothing " +
        "by itself: the order is saved only when the user presses the form's button, so don't call create_order after " +
        "it. In chat apps without widgets it lists the customers and products so you can ask which ones, then use " +
        "create_order. When the user already said the customer, products and quantities, use create_order instead. " +
        "Not for looking at orders (list_orders) or totals (get_sales_summary).",
      inputSchema: z.object({}).strict(),
      outputSchema: orderFormOutput,
      annotations: READ_ONLY,
    },
    async () => {
      const result = await safely(() =>
        run(async (client) => ({
          customers: (await client.query<OrderFormData["customers"][number]>(ORDER_FORM_CUSTOMERS_SQL, [orgId, FORM_LIMIT + 1])).rows,
          products: (await client.query<OrderFormData["products"][number]>(ORDER_FORM_PRODUCTS_SQL, [orgId, FORM_LIMIT + 1])).rows,
        })),
      );
      if (!result.ok) return result.error;

      const form: OrderFormData = {
        customers: result.value.customers.slice(0, FORM_LIMIT),
        products: result.value.products.slice(0, FORM_LIMIT),
        moreCustomers: result.value.customers.length > FORM_LIMIT,
        moreProducts: result.value.products.length > FORM_LIMIT,
      };
      // The text names customers and products only (no emails): enough for the model to ask which ones.
      const text =
        `Order form opened. ${form.customers.length} customer(s): ${form.customers.map((c) => c.name).join(", ") || "none"}.` +
        `\n${form.products.length} product(s): ${form.products.map((p) => `${p.name} (${p.list_price})`).join(", ") || "none"}.` +
        (form.moreCustomers || form.moreProducts ? `\nOnly the first ${FORM_LIMIT} of each are listed.` : "") +
        "\nNothing is recorded until the user presses Record order in the form, or you call create_order.";
      return { content: [{ type: "text", text }], structuredContent: form };
    },
  );

  server.registerTool(
    "create_order",
    {
      scopeChallenge: NEEDS.write,
      title: "Record a new order",
      description:
        "Record a new order for the signed-in user's company: one existing customer and one or more existing products " +
        "with whole-number quantities. Each line takes the product's current list price, the order is dated today, and " +
        "the signed-in user is recorded as its creator. Use it only when the user has said the customer, every product " +
        "and every quantity in the chat ('record 10 Green Tea and 5 Crisps for Shop A'). It asks the user to confirm first. If " +
        "anything is missing, or the user wants to fill it in themselves, use open_order_form instead. The order form " +
        "calls this tool itself when the user presses Record order, so never call it again for an order the form " +
        "recorded. Calling it twice records two orders. It can't create customers or products, change prices, or edit " +
        "or delete orders.",
      inputSchema: createOrderInput.extend({ confirmation_token: confirmationToken }),
      outputSchema: createdOrderSchema,
      annotations: CREATES,
    },
    async (args, req) => {
      const { customer, items } = args;
      const limited = await writeLimit(ctx);
      if (limited) return limited;
      const question = await safely(() => orderQuestion(ctx, { customer, items }));
      if (!question.ok) return question.error;
      const stop = await confirm(ctx, req, { tool: "create_order", args, message: question.value, word: "record" });
      if (stop) return stop;
      const result = await safely(() => recordOrder(ctx, { customer, items }));
      if (!result.ok) return result.error;
      return { content: [{ type: "text", text: recordedOrderText(result.value) }], structuredContent: result.value };
    },
  );
}
