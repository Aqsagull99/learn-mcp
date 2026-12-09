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
