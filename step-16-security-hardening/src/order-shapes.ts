import { z } from "zod";

/*
 * The shape of list_orders' structured result, in a file that imports only Zod,
 * so the OrdersTable widget can import its TYPE (import type, erased at build)
 * and the server and the widget can never disagree on a field. The widget
 * bundle gets no Zod and no server code from this.
 */

export const orderSchema = z.object({
  order_id: z.number(),
  order_date: z.string(),
  customer: z.string(),
  city: z.string(),
  items: z.string().describe("Each product with its quantity, for example 'Green Tea x2, Crisps x10'."),
  total: z.number(),
});

export const listOrdersOutput = z.object({
  orders: z.array(orderSchema),
  nextCursor: z.string().nullable().describe("Pass this back for the next page; null when this is the last page."),
  matching: z.object({ orders: z.number(), revenue: z.number() }).describe("All orders that match the filters, not just this page."),
});

export type Order = z.infer<typeof orderSchema>;
export type OrdersPage = z.infer<typeof listOrdersOutput>;

/** list_orders' filters, as the widget passes them back to load the next page. */
export type ListOrdersFilters = { from?: string; to?: string; customer?: string; product?: string; limit?: number };

// ---------- get_sales_summary (SalesChart) ----------

/** A value in a summary row: numbers and text only, so the result stays plain JSON. */
const cell = z.union([z.string(), z.number(), z.null()]);

export const salesSummaryOutput = z.object({
  group_by: z.string(),
  from: z.string().nullable(),
  to: z.string().nullable(),
  rows: z.array(z.record(z.string(), cell)),
  moreGroups: z.boolean().describe("True when more groups exist than the ones returned."),
  total: z.object({ orders: z.number(), revenue: z.number() }).describe("All orders in the period, not just the groups shown."),
});

export type SalesSummary = z.infer<typeof salesSummaryOutput>;

/**
 * Which column names each group, for every grouping. The rows' other columns
 * (orders or units sold, revenue) are the same queries answer_business_question uses.
 */
export const SUMMARY_LABEL_COLUMN = { month: "month", product: "product", customer: "customer" } as const;

// ---------- open_order_form and create_order (OrderForm) ----------

export const orderFormOutput = z.object({
  customers: z
    .array(z.object({ name: z.string(), email: z.string().nullable(), city: z.string() }))
    .describe("The company's customers, by name. email is null unless the name alone isn't enough; then give create_order the email."),
  products: z.array(z.object({ name: z.string(), category: z.string(), list_price: z.number() })).describe("The company's products, by name, with today's list price."),
  moreCustomers: z.boolean().describe("True when the company has more customers than the form lists."),
  moreProducts: z.boolean().describe("True when the company has more products than the form lists."),
});

export type OrderFormData = z.infer<typeof orderFormOutput>;

export const createdOrderSchema = z.object({
  order_id: z.number(),
  order_date: z.string(),
  customer: z.string(),
  items: z.array(z.object({ line_no: z.number(), product: z.string(), quantity: z.number(), unit_price: z.number(), line_total: z.number() })),
  total: z.number(),
});

export type CreatedOrder = z.infer<typeof createdOrderSchema>;

/** create_order's arguments, as the OrderForm widget sends them. */
/** Where a "not done yet" reply carries its question and token for a widget (src/confirm.ts). */
export const CONFIRMATION_META = "stockroom/confirmation";
export type ConfirmationMeta = { message: string; token: string };

export type CreateOrderArgs = { customer: string; items: { product: string; quantity: number }[] };
