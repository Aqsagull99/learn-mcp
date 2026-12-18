import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep, type WorkflowStepConfig } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import {
  type MonthTotals,
  mergeMonths,
  monthRange,
  nameSummary,
  type ReportParams,
  reportParamsSchema,
  readStepName,
} from "./report-shapes";
import { forTenant, resolveBackgroundTenant } from "./tenant";

/**
 * generate_sales_report (step 13): builds one company's yearly sales report in
 * the background, as a Cloudflare Workflow.
 *
 * Why a Workflow: a year of orders is too much work for one tool call, and a
 * tool call can't wait. start_sales_report records the report and starts a
 * run; the run's steps do the work; get_report_status reads the progress.
 *
 * Durable execution: each step.do() saves its result. If the Worker crashes
 * or is redeployed, run() is replayed from the top, but every finished step
 * hands back its saved result instead of running again. So:
 *   - every database call is inside a step, never in run() itself;
 *   - step names are fixed ("read 2026-03"), never a time or a random value,
 *     because the name is how a replay finds a step's saved result;
 *   - a step may still run more than once (a retry after a failure, or a
 *     crash after its work but before its result was saved), so each one is
 *     idempotent: running it twice leaves the same data as running it once.
 *
 * The steps, and why each is safe to repeat:
 *   1. "check starter": reads D1 and the report's row, writes nothing.
 *   2. "read <year>-01" ... "read <year>-12": one month each (the year is read
 *      in twelve pages). Reading gives the same totals every time, and the
 *      only write, months_read = greatest(months_read, n), sets the same
 *      value however often it runs.
 *   3. "save report": merges the twelve saved months (pure arithmetic, so the
 *      same input gives the same summary) and writes it with
 *      "where status = 'running'", keyed by (org_id, report_id): one row,
 *      updated once; a repeat finds the status already moved on and changes nothing.
 *   4. "mark refused" / "mark failed": also guarded by "where status = 'running'".
 * Instruction 5 adds the wait for an admin's decision and the publish step.
 *
 * Tenancy: the run is started with the tenant envelope (company, user,
 * request ids, nothing else). Every step turns it back into a context with
 * resolveBackgroundTenant(), which reads the person's membership and the
 * company's tier from D1 now, not when the report was started, and writes
 * only through forTenant(), so row-level security applies to every query.
 */

/**
 * Retries for every step: 3 more tries, 10 s, then 20 s, then 40 s apart, each
 * try stopped after 2 minutes. A month's query takes well under a second, so a
 * step that needs more is stuck (Neon asleep, a dropped connection) and is
 * better tried again. After the last try, run() records the report as failed.
 */
export const STEP_CONFIG = {
  retries: { limit: 3, delay: "10 seconds", backoff: "exponential" },
  timeout: "2 minutes",
} satisfies WorkflowStepConfig;

// The run's queries. Exported, like every query on this server, so
// test/query-check.test.ts can run the reads as a role that skips row-level
// security and prove each one filters by company on its own.

/** The report's row in the company's database. $1 company, $2 report. */
export const REPORT_SQL = `select status, created_by, year from sales_reports where org_id = $1 and report_id = $2::uuid`;

/** One month's totals. Money in whole cents. $1 company, $2 first day, $3 first day of the next month. */
export const MONTH_TOTALS_SQL = `
  select coalesce(sum(oi.quantity * oi.unit_price * 100), 0)::bigint as revenue_cents,
         count(distinct o.order_id)::int                             as orders,
         coalesce(sum(oi.quantity), 0)::int                          as units
  from orders o
  join order_items oi on oi.org_id = o.org_id and oi.order_id = o.order_id
  where o.org_id = $1 and o.order_date >= $2::date and o.order_date < $3::date`;

/** One month's sales per product: ids and numbers only. $1 company, $2 first day, $3 first day of the next month. */
export const MONTH_PRODUCTS_SQL = `
  select oi.product_id, sum(oi.quantity)::int as units, sum(oi.quantity * oi.unit_price * 100)::bigint as revenue_cents
  from orders o
  join order_items oi on oi.org_id = o.org_id and oi.order_id = o.order_id
  where o.org_id = $1 and o.order_date >= $2::date and o.order_date < $3::date
  group by oi.product_id
  order by oi.product_id`;

/** One month's purchases per customer. $1 company, $2 first day, $3 first day of the next month. */
export const MONTH_CUSTOMERS_SQL = `
  select o.customer_id, count(distinct o.order_id)::int as orders, sum(oi.quantity * oi.unit_price * 100)::bigint as revenue_cents
  from orders o
  join order_items oi on oi.org_id = o.org_id and oi.order_id = o.order_id
  where o.org_id = $1 and o.order_date >= $2::date and o.order_date < $3::date
  group by o.customer_id
  order by o.customer_id`;

/** The names of the top products. $1 company, $2 product ids. */
export const PRODUCT_NAMES_SQL = `select product_id, name from products where org_id = $1 and product_id = any($2::int[])`;

/** The names of the top customers. $1 company, $2 customer ids. */
export const CUSTOMER_NAMES_SQL = `select customer_id, name from customers where org_id = $1 and customer_id = any($2::int[])`;

/** Progress for get_report_status. greatest() makes a repeat set the same value. $1 company, $2 report, $3 months read. */
export const REPORT_PROGRESS_SQL = `
  update sales_reports set months_read = greatest(months_read, $3)
  where org_id = $1 and report_id = $2::uuid and status = 'running'`;

/**
 * Saves the summary, only while the report is still running, so a repeat
 * (or a report refused meanwhile) changes nothing. $1 company, $2 report, $3 summary.
 */
export const SAVE_REPORT_SQL = `
  update sales_reports set summary = $3::jsonb, months_read = 12, status = 'awaiting_approval'
  where org_id = $1 and report_id = $2::uuid and status = 'running'
  returning status`;

/** Ends a running report as refused or failed, with a reason. $1 company, $2 report, $3 status, $4 reason. */
export const END_REPORT_SQL = `
  update sales_reports set status = $3, reason = $4
  where org_id = $1 and report_id = $2::uuid and status = 'running'`;

/** Logs only ids and codes: never rows, names or amounts (book lesson 19.10). */
function log(event: string, params: ReportParams, fields: Record<string, unknown> = {}) {
  console.log(JSON.stringify({ event, orgId: params.envelope.orgId, reportId: params.reportId, requestId: params.envelope.requestId, ...fields }));
}

/** The reason a removed starter's report is stopped with. */
export const STARTER_GONE = "The person who started this report is no longer a member of the company, so it was stopped and nothing more was read.";

/** What a step that may refuse returns: its result, or why the report must stop. */
type Checked<T> = ({ ok: true } & T) | { ok: false; reason: string; record: boolean };

/**
 * Step 1. Is the starter still in the company, and is this report theirs and
 * still running? Reads only, so repeating it is harmless.
 */
async function checkStarter(db: D1Database, params: ReportParams): Promise<Checked<object>> {
  const { ctx, authority } = await resolveBackgroundTenant(db, params.envelope);
  const report = await forTenant(ctx, async (client) => (await client.query<{ status: string; created_by: string; year: number }>(REPORT_SQL, [ctx.orgId, params.reportId])).rows[0], {
    readOnly: true,
  });
  // A report that isn't in this company, or isn't this person's, can never be
  // built: end the run without writing anything (there is no row of theirs to mark).
  if (!report || report.created_by !== params.envelope.userId || report.year !== params.year) {
    return { ok: false, reason: "The report doesn't exist in this company for this person.", record: false };
  }
  // Already finished or stopped (for example the tool marked it failed): nothing to do.
  if (report.status !== "running") return { ok: false, reason: `The report is already ${report.status}.`, record: false };
  if (!authority.member) return { ok: false, reason: STARTER_GONE, record: true };
  return { ok: true };
}

/**
 * Steps 2 to 13. One month of the year, in the company's own database with the
 * company set. The result is small (totals, and ids with numbers), well under
 * the 1 MiB a step may save, and the CPU work is tiny: Postgres adds up the rows.
 */
async function readMonth(db: D1Database, params: ReportParams, month: number): Promise<Checked<{ totals: MonthTotals }>> {
  // Membership is read again for every month: if the starter is removed
  // part-way, the next month isn't read.
  const { ctx, authority } = await resolveBackgroundTenant(db, params.envelope);
  if (!authority.member) return { ok: false, reason: STARTER_GONE, record: true };

  const { label, from, to } = monthRange(params.year, month);
  const totals = await forTenant(ctx, async (client) => {
    const values = [ctx.orgId, from, to];
    const all = (await client.query<{ revenue_cents: string; orders: number; units: number }>(MONTH_TOTALS_SQL, values)).rows[0];
    const products = (await client.query<{ product_id: number; units: number; revenue_cents: string }>(MONTH_PRODUCTS_SQL, values)).rows;
    const customers = (await client.query<{ customer_id: number; orders: number; revenue_cents: string }>(MONTH_CUSTOMERS_SQL, values)).rows;
    // In the same transaction: progress for get_report_status.
    await client.query(REPORT_PROGRESS_SQL, [ctx.orgId, params.reportId, month]);
    return {
      month: label,
      // pg returns bigint as text; whole cents fit a JavaScript number exactly.
      revenueCents: Number(all.revenue_cents),
      orders: all.orders,
      units: all.units,
      products: products.map((p) => ({ productId: p.product_id, units: p.units, revenueCents: Number(p.revenue_cents) })),
      customers: customers.map((c) => ({ customerId: c.customer_id, orders: c.orders, revenueCents: Number(c.revenue_cents) })),
    };
  });
  return { ok: true, totals };
}

/**
 * Step 14. Adds up the twelve saved months, names the top products and
 * customers, and saves the summary in the report's row. It is a write, so the
 * starter's membership is checked once more right before it.
 */
async function saveReport(db: D1Database, params: ReportParams, months: MonthTotals[]): Promise<Checked<{ status: string }>> {
  const { ctx, authority } = await resolveBackgroundTenant(db, params.envelope);
  if (!authority.member) return { ok: false, reason: STARTER_GONE, record: true };

  const merged = mergeMonths(params.year, months);
  const status = await forTenant(ctx, async (client) => {
    const productIds = merged.topProducts.map((p) => p.productId);
    const customerIds = merged.topCustomers.map((c) => c.customerId);
    const products = (await client.query<{ product_id: number; name: string }>(PRODUCT_NAMES_SQL, [ctx.orgId, productIds])).rows;
    const customers = (await client.query<{ customer_id: number; name: string }>(CUSTOMER_NAMES_SQL, [ctx.orgId, customerIds])).rows;
    const summary = nameSummary(
      merged,
      new Map(products.map((p) => [p.product_id, p.name])),
      new Map(customers.map((c) => [c.customer_id, c.name])),
    );
    const saved = await client.query<{ status: string }>(SAVE_REPORT_SQL, [ctx.orgId, params.reportId, JSON.stringify(summary)]);
    if (saved.rows.length > 0) return saved.rows[0].status;
    // Nothing updated: an earlier try already saved it, or it was stopped meanwhile. Report what it is now.
    return (await client.query<{ status: string }>(REPORT_SQL, [ctx.orgId, params.reportId])).rows[0]?.status ?? "missing";
  });
  return { ok: true, status };
}

/** Ends a running report as refused or failed, with a reason the user can act on. */
async function endReport(db: D1Database, params: ReportParams, status: "refused" | "failed", reason: string): Promise<{ status: string }> {
  // The person may be gone, but the report's row is in the company's database: route by the company's tier now.
  const { ctx } = await resolveBackgroundTenant(db, params.envelope);
  await forTenant(ctx, (client) => client.query(END_REPORT_SQL, [ctx.orgId, params.reportId, status, reason.slice(0, 500)]));
  return { status };
}

/** The Workflow. Declared in cloudflare.config.ts as learn-mcp-step-13-sales-report, bound as SALES_REPORTS. */
export class SalesReportWorkflow extends WorkflowEntrypoint<Env, ReportParams> {
  async run(event: WorkflowEvent<ReportParams>, step: WorkflowStep): Promise<{ reportId: string; status: string }> {
    // Outside any step, but deterministic: the same payload gives the same answer on every replay.
    const parsed = reportParamsSchema.safeParse(event.payload);
    // Bad params can never succeed, and there is no trusted company to record it in.
    if (!parsed.success) throw new NonRetryableError("The report's params don't match the expected shape.");
    const params = parsed.data;
    const db = this.env.DB;

    /** Stops the report with a reason, in a step of its own. */
    const refuse = async (result: { reason: string; record: boolean }) => {
      log("report_refused", params, { recorded: result.record });
      if (result.record) await step.do("mark refused", STEP_CONFIG, () => endReport(db, params, "refused", result.reason));
      return { reportId: params.reportId, status: "refused" };
    };

    // Which step is running, for the failure reason. Rebuilt the same way on every replay.
    let current = "check starter";
    try {
      const start = await step.do(current, STEP_CONFIG, () => checkStarter(db, params));
      if (!start.ok) return await refuse(start);

      const months: MonthTotals[] = [];
      for (let month = 1; month <= 12; month++) {
        current = readStepName(params.year, month);
        const read = await step.do(current, STEP_CONFIG, () => readMonth(db, params, month));
        if (!read.ok) return await refuse(read);
        months.push(read.totals);
      }

      current = "save report";
      const saved = await step.do(current, STEP_CONFIG, () => saveReport(db, params, months));
      if (!saved.ok) return await refuse(saved);
      log("report_saved", params, { status: saved.status });
      return { reportId: params.reportId, status: saved.status };
    } catch (error) {
      // A step that still failed after its retries. Record it in plain words,
      // so get_report_status can say what went wrong and what to do next.
      log("report_failed", params, { step: current, error: (error as Error).name });
      const reason = `The report couldn't be finished: the step "${current}" kept failing after 4 tries. Start a new report.`;
      await step.do("mark failed", STEP_CONFIG, () => endReport(db, params, "failed", reason));
      return { reportId: params.reportId, status: "failed" };
    }
  }
}
