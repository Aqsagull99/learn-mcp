import { z } from "zod";

/*
 * The shapes of the sales report tools' structured results, in a file that
 * imports only Zod, so the TaskStatus widget (step 14) can import their TYPES
 * (import type, erased at build) without pulling the server's code into the
 * browser bundle. The server uses the same schemas as its outputSchemas, so
 * the widget and the tools can't drift apart.
 */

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

export const STATUSES = ["running", "awaiting_input", "awaiting_approval", "published", "rejected", "refused", "expired", "failed", "cancelled"] as const;
export type ReportStatus = (typeof STATUSES)[number];

/** What start_sales_report (and generate_sales_report without Tasks) returns. */
export const startOutput = z.object({
  report_id: z.string().nullable().describe("Pass this to get_report_status to follow the report. Null when nothing was started yet."),
  year: z.number().int().describe("The first month's year."),
  period: z.string().describe("The months covered: '2026', or a range such as '2025-07 to 2026-12'."),
  months: z.number().int(),
  status: z
    .enum(["running", "needs_confirmation"])
    .describe("running: started. needs_confirmation: longer than a year; ask the user, then call again with confirmed: true."),
});

/** What get_report_status returns, and a report task's result. */
export const statusOutput = z.object({
  report_id: z.string(),
  year: z.number().int(),
  period: z.string().describe("The months the report covers: a year such as '2026', or a range such as '2025-07 to 2026-12'."),
  status: z
    .enum(STATUSES)
    .describe(
      "running: the months are being read. awaiting_input: a report longer than a year waits for the person who started it to confirm its size. " +
        "awaiting_approval: the report is ready and waits for an admin's decision. " +
        "published or rejected: an admin decided. refused, expired, failed or cancelled: it stopped; see error.",
    ),
  finished: z.boolean().describe("True when nothing more will change."),
  current_step: z.string().nullable().describe("The step running now, for example 'read 2026-03'. Null once the report has stopped running."),
  months_read: z.number().int().describe("How many of the report's months have been read."),
  months_total: z.number().int().describe("How many months the report covers: 12 for a year, up to 24."),
  error: z.string().nullable().describe("Why the report stopped, when it was refused, expired, failed or cancelled."),
  next_step: z.string().describe("What the user can do now."),
  started_at: z.string(),
  started_by_you: z.boolean(),
  summary: reportSummarySchema.nullable().describe("The finished report: totals by month, top products and customers. Null until it is saved."),
});
export type StatusOutput = z.infer<typeof statusOutput>;
export type StartOutput = z.infer<typeof startOutput>;
