import type { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { CREATES } from "./order-tools";
import { writeLimit } from "./rate-limit";
import {
  CONFIRM_ABOVE_MONTHS,
  CONFIRM_TIMEOUT_TEXT,
  type Decision,
  DECISION_EVENT,
  DECISION_TIMEOUT_TEXT,
  FIRST_YEAR,
  MAX_MONTHS,
  monthAt,
  monthLabel,
  monthRange,
  periodText,
  type ReportParams,
  reportSummarySchema,
} from "./report-shapes";
import { END_REPORT_SQL } from "./sales-report-workflow";
import { envelopeOf, forTenant, type TenantContext } from "./tenant";
import { adminsOnly, READ_ONLY, safely, toolError } from "./tool-helpers";

/**
 * The report tools (step 13, instruction 4). start_sales_report records a
 * report and starts a run of the report Workflow, then answers at once with
 * its id: the work happens in the background, never inside the tool call.
 * get_report_status reads the report's row (the source of truth) and, while it
 * runs, the run's own status, and says where it is and what to do next.
 *
 * Who sees what: a report belongs to its company and to the person who started
 * it. The starter and the company's admins can see it; nobody in another
 * company can, and an id from another company reads exactly like an unknown id.
 */

/** How many reports one person may have running at once, so a loop of calls can't start hundreds of runs. */
export const MAX_RUNNING_REPORTS = 3;

/**
 * A new report, running. $1 company, $2 report, $3 user, $4 the first month's year,
 * $5 the first month (a date, its 1st day), $6 how many months (step 14).
 * Returns created_at for a task's createdAt.
 */
export const INSERT_REPORT_SQL = `
  insert into sales_reports (org_id, report_id, created_by, year, from_month, months_total)
  values ($1, $2::uuid, $3, $4, $5::date, $6)
  returning created_at`;

/** The person's reports still in progress (being read, or waiting for their answer). $1 company, $2 user. */
export const RUNNING_REPORTS_SQL = `select count(*)::int as n from sales_reports where org_id = $1 and created_by = $2 and status in ('running', 'awaiting_input')`;

/**
 * Cancels a report that is still in progress (step 14, tasks/cancel), with the
 * reason. A report already saved, decided or stopped is never changed: its
 * task has finished. Returns the row only when it was cancelled now, so the
 * caller terminates the run only then. $1 company, $2 report, $3 reason.
 */
export const CANCEL_REPORT_SQL = `
  update sales_reports set status = 'cancelled', reason = $3
  where org_id = $1 and report_id = $2::uuid and status in ('running', 'awaiting_input')
  returning status`;

/**
 * One report the caller may see. With an id: that report, if they started it or
 * are an admin. Without one: their own latest report. $1 company, $2 report id
 * or null, $3 user, $4 whether the caller is an admin (read from D1 on this request).
 */
export const FIND_REPORT_SQL = `
  select report_id::text as report_id, created_by, year, to_char(from_month, 'YYYY-MM') as from_month, months_total,
         status, months_read, summary, reason, decided_by, created_at, decided_at, updated_at
  from sales_reports
  where org_id = $1
    and case when $2::uuid is null then created_by = $3
             else report_id = $2::uuid and (created_by = $3 or $4::boolean) end
  order by created_at desc
  limit 1`;

const STATUSES = ["running", "awaiting_input", "awaiting_approval", "published", "rejected", "refused", "expired", "failed", "cancelled"] as const;
export type ReportStatus = (typeof STATUSES)[number];

/** Statuses after which nothing more will change. */
const FINAL: ReportStatus[] = ["published", "rejected", "refused", "expired", "failed", "cancelled"];

const reportIdInput = z.uuid("A report_id looks like 1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed: the id start_sales_report returned.");

const startOutput = z.object({
  report_id: z.string().nullable().describe("Pass this to get_report_status to follow the report. Null when nothing was started yet."),
  year: z.number().int().describe("The first month's year."),
  period: z.string().describe("The months covered: '2026', or a range such as '2025-07 to 2026-12'."),
  months: z.number().int(),
  status: z
    .enum(["running", "needs_confirmation"])
    .describe("running: started. needs_confirmation: longer than a year; ask the user, then call again with confirmed: true."),
});

const statusOutput = z.object({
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

export interface ReportRow {
  report_id: string;
  created_by: string;
  year: number;
  /** The first month, "2026-01" (migration 0016). */
  from_month: string;
  months_total: number;
  status: ReportStatus;
  months_read: number;
  summary: unknown;
  reason: string | null;
  decided_by: string | null;
  created_at: Date;
  decided_at: Date | null;
  /** When the row last changed (migration 0015), for a task's lastUpdatedAt. */
  updated_at: Date;
}

/** The current UTC year: a report may cover it (so far) or any year before it. */
const thisYear = () => new Date().getUTCFullYear();
/** The current UTC month, "2026-12": a range may end in it (so far) or before it. */
const thisMonth = () => new Date().toISOString().slice(0, 7);

/** Which step a report in progress is on, from its progress. */
export function currentStep(row: ReportRow): string | null {
  if (row.status === "awaiting_approval") return "wait for decision";
  if (row.status === "awaiting_input") return "wait for confirmation";
  if (row.status !== "running") return null;
  if (row.months_read >= row.months_total) return "save report";
  const at = monthAt(row.from_month, row.months_read);
  return `read ${monthRange(at.year, at.month).label}`;
}

/**
 * The run's own state, while the report says it is running. If the run ended
 * without updating the row (it errored, or was terminated by hand), the row
 * alone would say "running" forever; this catches that. null when the run
 * is fine or can't be looked up.
 */
export async function runProblem(reportId: string): Promise<string | null> {
  try {
    const run = await (await env.SALES_REPORTS.get(reportId)).status();
    if (run.status === "errored" || run.status === "terminated") {
      return `The background run ${run.status === "errored" ? "stopped with an error" : "was stopped"}${run.error ? `: ${run.error.message}` : ""}.`;
    }
    return null;
  } catch {
    // Not found: Cloudflare forgets a run 3 days after it ends (Free plan). The row is still the answer.
    return null;
  }
}

function nextStep(s: Pick<StatusOutput, "status" | "current_step" | "error">): string {
  switch (s.status) {
    case "running":
      return s.error ? "Start a new report with start_sales_report." : "Check again with get_report_status in a few seconds.";
    case "awaiting_input":
      return `It is waiting for the person who started it to confirm its size in their AI assistant, within ${CONFIRM_TIMEOUT_TEXT}. Nothing is read until they confirm.`;
    case "cancelled":
      return "Start a new report with start_sales_report if it is still needed.";
    case "awaiting_approval":
      return `The report is ready. An admin of the company can approve or reject it with approve_report within ${DECISION_TIMEOUT_TEXT} of it being saved; after that it expires.`;
    case "published":
      return "The report is published.";
    case "rejected":
      return "An admin rejected this report. Start a new one if the figures need another look.";
    default:
      return "Start a new report with start_sales_report.";
  }
}

export function toStatus(row: ReportRow, ctx: TenantContext, problem: string | null): StatusOutput {
  const summary = row.summary ? reportSummarySchema.parse(row.summary) : null;
  const base = {
    report_id: row.report_id,
    year: row.year,
    period: periodText(row.from_month, row.months_total),
    status: row.status,
    finished: FINAL.includes(row.status),
    current_step: problem ? null : currentStep(row),
    months_read: row.months_read,
    months_total: row.months_total,
    error: row.reason ?? problem,
    started_at: new Date(row.created_at).toISOString(),
    started_by_you: row.created_by === ctx.userId,
    summary,
  };
  return { ...base, next_step: nextStep(base) };
}

const money = (n: number) => n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** A short text version for the model: the state, and the headline figures when the report is ready. */
export function statusText(s: StatusOutput): string {
  const p = s.period;
  const head = {
    running: `Report ${s.report_id} for ${p} is running: ${s.months_read} of ${s.months_total} months read${s.current_step ? `, now on "${s.current_step}"` : ""}.`,
    awaiting_input: `Report ${s.report_id} for ${p} covers ${s.months_total} months and is waiting for the person who started it to confirm its size.`,
    awaiting_approval: `Report ${s.report_id} for ${p} is ready and waiting for an admin's approval.`,
    published: `Report ${s.report_id} for ${p} is published.`,
    rejected: `Report ${s.report_id} for ${p} was rejected by an admin.`,
    refused: `Report ${s.report_id} for ${p} was stopped.`,
    // A report expires when no admin decided in time or (step 14) no one confirmed its size; the reason says which.
    expired: `Report ${s.report_id} for ${p} expired.`,
    failed: `Report ${s.report_id} for ${p} failed.`,
    cancelled: `Report ${s.report_id} for ${p} was cancelled.`,
  }[s.status];
  const lines = [head];
  if (s.error) lines.push(`Reason: ${s.error}`);
  if (s.summary) {
    const r = s.summary;
    const best = [...r.months].sort((a, b) => b.revenue - a.revenue)[0];
    lines.push(`Revenue ${money(r.revenue)} from ${r.orders} order(s), ${r.units} unit(s).`);
    if (best && best.revenue > 0) lines.push(`Best month: ${best.month} (${money(best.revenue)}).`);
    if (r.topProducts.length) lines.push(`Top products: ${r.topProducts.map((p) => `${p.name} ${money(p.revenue)}`).join(", ")}.`);
    if (r.topCustomers.length) lines.push(`Top customers: ${r.topCustomers.map((c) => `${c.name} ${money(c.revenue)}`).join(", ")}.`);
  }
  lines.push(s.next_step);
  return lines.join("\n");
}

/** The input of start_sales_report, and of generate_sales_report (step 14), which starts reports the same way. */
export const startInput = z
  .object({
    year: z
      .number()
      .int()
      .min(FIRST_YEAR)
      .max(2100)
      .optional()
      .describe("A calendar year to report on, for example 2026. Leave it (and from) out for the current year (so far)."),
    from: monthLabel
      .optional()
      .describe("For a range instead of a calendar year: the first month, for example 2025-07. Give it instead of year."),
    months: z
      .number()
      .int()
      .min(1)
      .max(MAX_MONTHS)
      .optional()
      .describe(
        `How many months the report covers, from its first month: 1 to ${MAX_MONTHS}, 12 if left out. ` +
          `More than ${CONFIRM_ABOVE_MONTHS} months is more than a year of orders, so the user is asked to confirm the size first.`,
      ),
    confirmed: z
      .boolean()
      .optional()
      .describe(
        `Only for a report longer than ${CONFIRM_ABOVE_MONTHS} months: set true on a second call, after the user has said yes to the size ` +
          "the first call stated. Never set it without asking the user.",
      ),
  })
  .strict();
export type StartInput = z.infer<typeof startInput>;

/** A report's range, checked: its first month, how many months, and the first month's year. */
export interface ReportRange {
  year: number;
  from: string;
  months: number;
}

/** Turns year, from and months into one range, or a tool error that says what to change. */
export function rangeFromInput(input: Pick<StartInput, "year" | "from" | "months">): { ok: true; range: ReportRange } | { ok: false; error: ReturnType<typeof toolError> } {
  if (input.year !== undefined && input.from !== undefined) {
    return { ok: false, error: toolError("Give year for a calendar year, or from (with months) for a range, not both.") };
  }
  if (input.from === undefined) {
    const year = input.year ?? thisYear();
    if (year > thisYear()) return { ok: false, error: toolError(`${year} hasn't started yet. Pick ${thisYear()} or an earlier year.`) };
    return { ok: true, range: { year, from: `${year}-01`, months: input.months ?? 12 } };
  }
  const year = Number(input.from.slice(0, 4));
  if (year < FIRST_YEAR) return { ok: false, error: toolError(`Reports start from ${FIRST_YEAR}-01. Pick a later first month.`) };
  if (input.from > thisMonth()) return { ok: false, error: toolError(`${input.from} hasn't started yet. Pick ${thisMonth()} or an earlier first month.`) };
  return { ok: true, range: { year, from: input.from, months: input.months ?? 12 } };
}

/** Does this range cover more than a year of orders, so its starter must confirm the size? */
export const needsConfirmation = (range: ReportRange) => range.months > CONFIRM_ABOVE_MONTHS;

/**
 * The first of two calls, for a client without Tasks (step 14): nothing is
 * started, and the answer states the size so the model can ask the user. The
 * same call again with confirmed: true starts the report. A Tasks client is
 * asked by the report itself instead (input_required, answered with tasks/update).
 */
export function confirmQuestion(tool: string, range: ReportRange) {
  const period = periodText(range.from, range.months);
  return {
    content: [
      {
        type: "text" as const,
        text:
          `This report would cover ${range.months} months of orders (${period}), more than a year, so nothing was started yet. ` +
          `Tell the user the size and ask them to confirm. If they say yes, call ${tool} again with from "${range.from}", months ${range.months} and confirmed: true. If not, do nothing.`,
      },
    ],
    structuredContent: { report_id: null, year: range.year, period, months: range.months, status: "needs_confirmation" as const },
  };
}

/** A report that was started: its row is recorded and its Workflow run exists. */
export interface StartedReport {
  reportId: string;
  year: number;
  period: string;
  months: number;
  createdAt: Date;
}

/**
 * Starts one report: the checks (rate limit, running reports), the row, then
 * the Workflow run. Shared by start_sales_report and generate_sales_report,
 * so both start reports in exactly the same way. confirmed says whether the
 * run may skip asking about a large report's size: true when the size needs no
 * question or the user already confirmed it in the two-call fallback. Returns
 * the report, or a tool error that says what to do.
 */
export async function startReport(
  ctx: TenantContext,
  range: ReportRange,
  confirmed: boolean,
): Promise<{ ok: true; report: StartedReport } | { ok: false; error: ReturnType<typeof toolError> }> {
  const { orgId } = ctx;
  const limited = await writeLimit(ctx);
  if (limited) return { ok: false, error: limited };

  const reportId = crypto.randomUUID();
  // Record the report before starting the run: the run's first step refuses
  // a report that isn't in the company's database as this person's.
  const recorded = await safely(() =>
    forTenant(ctx, async (client) => {
      const running = (await client.query<{ n: number }>(RUNNING_REPORTS_SQL, [orgId, ctx.userId])).rows[0].n;
      if (running >= MAX_RUNNING_REPORTS) return null;
      const values = [orgId, reportId, ctx.userId, range.year, `${range.from}-01`, range.months];
      return (await client.query<{ created_at: Date }>(INSERT_REPORT_SQL, values)).rows[0].created_at;
    }),
  );
  if (!recorded.ok) return { ok: false, error: recorded.error };
  if (!recorded.value) {
    return {
      ok: false,
      error: toolError(`You already have ${MAX_RUNNING_REPORTS} reports in progress. Wait for one to finish (check them with get_report_status), then start another.`),
    };
  }

  // The run gets the tenant envelope (ids only) and the report; it reads the
  // person's role and the company's database from D1 itself, at run time.
  const params: ReportParams = { envelope: envelopeOf(ctx), reportId, year: range.year, from: range.from, months: range.months, confirmed };
  try {
    await env.SALES_REPORTS.create({ id: reportId, params });
  } catch (error) {
    console.error(JSON.stringify({ event: "report_start_error", orgId, reportId, message: String(error).slice(0, 200) }));
    await safely(() =>
      forTenant(ctx, (client) =>
        client.query(END_REPORT_SQL, [orgId, reportId, "failed", "The background run couldn't be started. Start the report again in a minute."]),
      ),
    );
    return { ok: false, error: toolError(`The report couldn't be started: the background service didn't answer. Nothing was built. Try again in a minute.`) };
  }
  const period = periodText(range.from, range.months);
  return { ok: true, report: { reportId, year: range.year, period, months: range.months, createdAt: new Date(recorded.value) } };
}

/** The ordinary answer for a started report: its id, and how to follow it. */
export function startedResult(report: StartedReport) {
  return {
    content: [
      {
        type: "text" as const,
        text: `Report ${report.reportId} for ${report.period} started. It is being built in the background; call get_report_status with report_id ${report.reportId} to follow it.`,
      },
    ],
    structuredContent: { report_id: report.reportId, year: report.year, period: report.period, months: report.months, status: "running" as const },
  };
}

/**
 * Reads one report the caller may see: with an id, that report if they started
 * it or are an admin; without one, their own latest. null for a report that
 * doesn't exist, is another company's, or is another member's: all read alike.
 */
export async function readReport(ctx: TenantContext, reportId: string | null) {
  // The role was read from D1 on this request (src/tenant.ts), never from the token or an argument.
  const isAdmin = ctx.role === "admin";
  return safely(() =>
    forTenant(ctx, async (client) => (await client.query<ReportRow>(FIND_REPORT_SQL, [ctx.orgId, reportId, ctx.userId, isAdmin])).rows[0] ?? null, {
      readOnly: true,
    }),
  );
}

/** The full status of a report row, as get_report_status answers it. The run is looked up only for a running report. */
export async function reportResult(row: ReportRow, ctx: TenantContext) {
  const problem = row.status === "running" ? await runProblem(row.report_id) : null;
  const status = toStatus(row, ctx, problem);
  return { status, problem, result: { content: [{ type: "text" as const, text: statusText(status) }], structuredContent: status } };
}

export function registerReportTools(server: McpServer, ctx: TenantContext): void {
  const { orgId } = ctx;

  server.registerTool(
    "start_sales_report",
    {
      title: "Start a sales report",
      description:
        "Starts building a sales report for one year, or a range of up to 24 months, of the signed-in user's company: revenue, orders and units by month, " +
        "and the top products and customers. It runs in the background and answers at once with a report_id; " +
        "call get_report_status with it to follow progress and to read the report when it is ready. " +
        "Once ready, a report waits for an admin of the company to approve it. " +
        `For a quick answer to one question, use answer_business_question or get_sales_summary instead. At most ${MAX_RUNNING_REPORTS} of your reports can run at once.`,
      inputSchema: startInput,
      outputSchema: startOutput,
      // It adds a report and changes nothing that exists, so it isn't destructive.
      // Calling it twice starts two reports, so it isn't idempotent.
      annotations: CREATES,
    },
    async (input) => {
      const checked = rangeFromInput(input);
      if (!checked.ok) return checked.error;
      // More than a year of orders: two calls, the second only after the user said yes.
      if (needsConfirmation(checked.range) && input.confirmed !== true) return confirmQuestion("start_sales_report", checked.range);
      const started = await startReport(ctx, checked.range, true);
      return started.ok ? startedResult(started.report) : started.error;
    },
  );

  server.registerTool(
    "approve_report",
    {
      title: "Approve or reject a sales report",
      description:
        "Company admins only. Approves (publishes) or rejects a sales report that is ready and waiting for a decision " +
        "(get_report_status shows it as awaiting_approval). An admin may decide on their own report. " +
        "It answers at once; the report's background run then checks again that you are still an admin " +
        "(and, to publish, that the person who started it is still in the company) before publishing. " +
        "Call get_report_status afterwards to see the outcome. Read the report's summary with get_report_status before deciding.",
      inputSchema: z
        .object({
          report_id: reportIdInput.describe("The report_id of the report to decide on."),
          decision: z.enum(["approve", "reject"]).describe("approve publishes the report; reject ends it without publishing."),
        })
        .strict(),
      outputSchema: z.object({
        report_id: z.string(),
        decision: z.enum(["approve", "reject"]),
        sent: z.literal(true).describe("The decision was handed to the report's background run."),
      }),
      // It changes a report's status, which can't be undone, but it destroys no data.
      // Sending the same decision again is refused once the report is decided, so repeating it changes nothing more.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ report_id, decision }) => {
      const limited = await writeLimit(ctx);
      if (limited) return limited;
      // The role was read from D1 on this request (the step 4 role), never from the token or an argument.
      if (ctx.role !== "admin") return adminsOnly("approve or reject sales reports");

      // The report must be in the caller's company: an admin can see every report there.
      const read = await safely(() =>
        forTenant(ctx, async (client) => (await client.query<ReportRow>(FIND_REPORT_SQL, [orgId, report_id, ctx.userId, true])).rows[0] ?? null, {
          readOnly: true,
        }),
      );
      if (!read.ok) return read.error;
      if (!read.value) return toolError(`No report ${report_id} that you can see. Check the id with get_report_status.`);
      const row = read.value;
      if (row.status === "running" || row.status === "awaiting_input") {
        return toolError(`Report ${report_id} is still being built. Wait until get_report_status shows it as awaiting_approval.`);
      }
      if (row.status !== "awaiting_approval") {
        return toolError(`Report ${report_id} is already ${row.status}, so there is nothing to decide. Nothing was changed.`);
      }

      // The payload comes from the verified context, never from input. The run
      // checks it again, and re-reads this admin's role right before publishing.
      const payload: Decision = { decidedBy: ctx.userId, decision, requestId: ctx.requestId };
      try {
        const run = await env.SALES_REPORTS.get(row.report_id);
        await run.sendEvent({ type: DECISION_EVENT, payload });
      } catch (error) {
        console.error(JSON.stringify({ event: "report_decision_error", orgId, reportId: row.report_id, message: String(error).slice(0, 200) }));
        return toolError(
          `The decision couldn't be delivered: the background run of report ${report_id} isn't waiting any more. ` +
            "Check it with get_report_status; if it still shows awaiting_approval, start a new report.",
        );
      }

      const verb = decision === "approve" ? "approval" : "rejection";
      return {
        content: [
          {
            type: "text" as const,
            text: `Your ${verb} of report ${report_id} was sent. The report's run checks your role once more, then ${decision === "approve" ? "publishes" : "rejects"} it. Call get_report_status to see the outcome.`,
          },
        ],
        structuredContent: { report_id: row.report_id, decision, sent: true as const },
      };
    },
  );

  server.registerTool(
    "get_report_status",
    {
      title: "Check a sales report",
      description:
        "Shows where a sales report started with start_sales_report is: the step it is on, any error with what to do next, " +
        "and, once it is ready, a short summary (revenue, orders and units for the year and by month, top products and customers). " +
        "Give the report_id, or leave it out for your latest report. You can see the reports you started; company admins can see every report in the company.",
      inputSchema: z
        .object({
          report_id: reportIdInput.optional().describe("The report_id start_sales_report returned. Leave it out for your latest report."),
        })
        .strict(),
      outputSchema: statusOutput,
      annotations: READ_ONLY,
    },
    async ({ report_id }) => {
      const read = await readReport(ctx, report_id ?? null);
      if (!read.ok) return read.error;
      // The same answer whether the report doesn't exist, is another company's, or is someone else's.
      if (!read.value) {
        return toolError(
          report_id
            ? `No report ${report_id} that you can see. Check the id, or leave it out to see your latest report.`
            : "You haven't started a sales report yet. Use start_sales_report to start one.",
        );
      }

      // The run is looked up only after the row proved the report is in the caller's company.
      return (await reportResult(read.value, ctx)).result;
    },
  );
}
