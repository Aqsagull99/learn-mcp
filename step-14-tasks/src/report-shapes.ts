import { z } from "zod";
import { tenantEnvelopeSchema } from "./tenant";

/**
 * The shapes of a yearly sales report (step 13): what a Workflow run is
 * started with, what each month's step saves, and the summary stored in
 * sales_reports. Also the pure, deterministic arithmetic that turns twelve
 * months into one summary, kept here so it can be tested without a Workflow.
 *
 * Money is counted in whole cents (integers) until the very end, so adding
 * twelve months never gives 0.1 + 0.2 = 0.30000000000000004.
 */

/** The years a report may cover. The tool also refuses a year after the current one. */
export const FIRST_YEAR = 2000;
export const LAST_YEAR = 2100;

/** How many products and customers the summary names. */
export const TOP_N = 5;

/** The longest report, in months (step 14): two years. */
export const MAX_MONTHS = 24;

/** A report longer than this many months (more than a year of orders) asks its starter to confirm the size first. */
export const CONFIRM_ABOVE_MONTHS = 12;

/** A month written as "2026-03". */
export const monthLabel = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "Use a month like 2026-03.");

/**
 * What a run is started with. Workflows don't check params at run time, so the run parses them with this.
 *
 * Step 14 adds a range: from (the first month) and months (how many). Without
 * them a report is the year, January to December, as in step 13. confirmed is
 * true when the size needs no question: the report is a year or less, or its
 * starter already confirmed it with the tool's two-call fallback.
 */
export const reportParamsSchema = z
  .object({
    envelope: tenantEnvelopeSchema,
    reportId: z.uuid(),
    year: z.number().int().min(FIRST_YEAR).max(LAST_YEAR),
    from: monthLabel.optional(),
    months: z.number().int().min(1).max(MAX_MONTHS).optional(),
    confirmed: z.boolean().optional(),
  })
  .strict();
export type ReportParams = z.infer<typeof reportParamsSchema>;

/** A run's range, with step 13's defaults filled in. */
export function rangeOf(params: Pick<ReportParams, "year" | "from" | "months">): { from: string; months: number } {
  return { from: params.from ?? `${params.year}-01`, months: params.months ?? 12 };
}

/** The year and month that is `index` months after `from` ("2025-07" and 6 give 2026, 1). */
export function monthAt(from: string, index: number): { year: number; month: number } {
  const [y, m] = from.split("-").map(Number);
  const zeroBased = (m - 1) + index;
  return { year: y + Math.floor(zeroBased / 12), month: (zeroBased % 12) + 1 };
}

/** The label of the range's last month. */
export const lastMonthOf = (from: string, months: number) => {
  const { year, month } = monthAt(from, months - 1);
  return `${year}-${String(month).padStart(2, "0")}`;
};

/** "2026" for a calendar year, otherwise "2025-07 to 2026-12": how a report's range is named to people. */
export function periodText(from: string, months: number): string {
  if (from.endsWith("-01") && months === 12) return from.slice(0, 4);
  return `${from} to ${lastMonthOf(from, months)}`;
}

/**
 * The event tasks/update sends to a run waiting for its starter to confirm a
 * large report (step 14). Letters, digits, "-" and "_" only, like DECISION_EVENT.
 */
export const CONFIRM_EVENT = "size-confirmation";

/** How long a large report waits for its starter's answer before it expires. */
export const CONFIRM_TIMEOUT = "1 day";
export const CONFIRM_TIMEOUT_TEXT = "1 day";

/**
 * What the confirmation event carries. answeredBy, orgId and requestId come from
 * the verified context of the tasks/update request, never from what the client
 * typed; the run parses the payload with this, then checks the company and the
 * person against its own envelope, and the person's membership in D1, before acting.
 */
export const confirmationSchema = z
  .object({
    orgId: z.string().min(1).max(64),
    answeredBy: z.string().min(1).max(200),
    decision: z.enum(["confirm", "decline"]),
    requestId: z.string().min(1).max(200),
  })
  .strict();
export type Confirmation = z.infer<typeof confirmationSchema>;

/**
 * The event approve_report sends to a waiting run. Its type must match
 * step.waitForEvent's: letters, digits, "-" and "_" only (no dots).
 */
export const DECISION_EVENT = "report-decision";

/**
 * How long a saved report waits for an admin's decision before it expires.
 * Three days: long enough for a weekend, and the Free plan keeps a finished
 * run's state for 3 days, so a decision window longer than that buys little.
 */
export const DECISION_TIMEOUT = "3 days";
export const DECISION_TIMEOUT_TEXT = "3 days";

/**
 * What the event carries. decidedBy and requestId come from the approving
 * admin's verified context in approve_report, never from tool input; the run
 * parses the payload with this schema before trusting it.
 */
export const decisionSchema = z
  .object({
    decidedBy: z.string().min(1).max(200),
    decision: z.enum(["approve", "reject"]),
    requestId: z.string().min(1).max(200),
  })
  .strict();
export type Decision = z.infer<typeof decisionSchema>;

/** One product's sales in one month: ids and numbers only, no names. */
const productPartSchema = z.object({ productId: z.number().int(), units: z.number().int(), revenueCents: z.number().int() });
/** One customer's purchases in one month. */
const customerPartSchema = z.object({ customerId: z.number().int(), orders: z.number().int(), revenueCents: z.number().int() });

/** What a "read <year>-<month>" step saves: one month of totals, small by design. */
export const monthTotalsSchema = z.object({
  month: z.string().regex(/^\d{4}-\d{2}$/),
  revenueCents: z.number().int(),
  orders: z.number().int(),
  units: z.number().int(),
  products: z.array(productPartSchema),
  customers: z.array(customerPartSchema),
});
export type MonthTotals = z.infer<typeof monthTotalsSchema>;

/** The summary saved in sales_reports.summary and shown by get_report_status. Amounts in the company's currency. */
export const reportSummarySchema = z.object({
  year: z.number().int(),
  // The range covered (step 14). Optional, because step 13's summaries don't have it: they cover their year.
  from: z.string().optional(),
  to: z.string().optional(),
  revenue: z.number(),
  orders: z.number().int(),
  units: z.number().int(),
  months: z.array(z.object({ month: z.string(), revenue: z.number(), orders: z.number().int(), units: z.number().int() })),
  topProducts: z.array(z.object({ productId: z.number().int(), name: z.string(), units: z.number().int(), revenue: z.number() })),
  topCustomers: z.array(z.object({ customerId: z.number().int(), name: z.string(), orders: z.number().int(), revenue: z.number() })),
  productsSold: z.number().int(),
  customersWhoBought: z.number().int(),
});
export type ReportSummary = z.infer<typeof reportSummarySchema>;

/** The first day of a month and of the month after it, for a half-open range [from, to). */
export function monthRange(year: number, month: number): { label: string; from: string; to: string } {
  const pad = (n: number) => String(n).padStart(2, "0");
  const next = month === 12 ? { y: year + 1, m: 1 } : { y: year, m: month + 1 };
  return { label: `${year}-${pad(month)}`, from: `${year}-${pad(month)}-01`, to: `${next.y}-${pad(next.m)}-01` };
}

/** The name of a month's step. Fixed for a given year and month: never a time or a random value. */
export const readStepName = (year: number, month: number) => `read ${monthRange(year, month).label}`;

const toMoney = (cents: number) => cents / 100;

/** Highest revenue first; equal revenue by the smaller id, so the order never depends on how rows arrived. */
function top<T extends { revenueCents: number }>(items: T[], id: (item: T) => number): T[] {
  return [...items].sort((a, b) => b.revenueCents - a.revenueCents || id(a) - id(b)).slice(0, TOP_N);
}

/**
 * Adds twelve months into one year. Pure and deterministic: the same months
 * always give the same totals and the same top lists, which is what lets the
 * save step run twice and write the same summary twice.
 *
 * It returns ids for the top products and customers; the save step looks up
 * their names in the company's database and calls nameSummary().
 */
export function mergeMonths(year: number, months: MonthTotals[]) {
  const products = new Map<number, { productId: number; units: number; revenueCents: number }>();
  const customers = new Map<number, { customerId: number; orders: number; revenueCents: number }>();
  for (const month of months) {
    for (const p of month.products) {
      const total = products.get(p.productId) ?? { productId: p.productId, units: 0, revenueCents: 0 };
      total.units += p.units;
      total.revenueCents += p.revenueCents;
      products.set(p.productId, total);
    }
    // An order falls in exactly one month, so adding each month's order count is exact.
    for (const c of month.customers) {
      const total = customers.get(c.customerId) ?? { customerId: c.customerId, orders: 0, revenueCents: 0 };
      total.orders += c.orders;
      total.revenueCents += c.revenueCents;
      customers.set(c.customerId, total);
    }
  }

  const sum = (pick: (m: MonthTotals) => number) => months.reduce((total, m) => total + pick(m), 0);
  return {
    year,
    ...(months.length ? { from: months[0].month, to: months[months.length - 1].month } : {}),
    revenue: toMoney(sum((m) => m.revenueCents)),
    orders: sum((m) => m.orders),
    units: sum((m) => m.units),
    months: months.map((m) => ({ month: m.month, revenue: toMoney(m.revenueCents), orders: m.orders, units: m.units })),
    topProducts: top([...products.values()], (p) => p.productId),
    topCustomers: top([...customers.values()], (c) => c.customerId),
    productsSold: products.size,
    customersWhoBought: customers.size,
  };
}

/** Puts names on the merged year's top lists. A product or customer with no name found shows its id. */
export function nameSummary(
  merged: ReturnType<typeof mergeMonths>,
  productNames: Map<number, string>,
  customerNames: Map<number, string>,
): ReportSummary {
  return reportSummarySchema.parse({
    ...merged,
    topProducts: merged.topProducts.map((p) => ({
      productId: p.productId,
      name: productNames.get(p.productId) ?? `product ${p.productId}`,
      units: p.units,
      revenue: toMoney(p.revenueCents),
    })),
    topCustomers: merged.topCustomers.map((c) => ({
      customerId: c.customerId,
      name: customerNames.get(c.customerId) ?? `customer ${c.customerId}`,
      orders: c.orders,
      revenue: toMoney(c.revenueCents),
    })),
  });
}
