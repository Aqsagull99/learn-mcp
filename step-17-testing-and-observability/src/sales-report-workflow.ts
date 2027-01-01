import { errorCode, log as writeLog } from "./log";
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep, type WorkflowStepConfig } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import {
  CONFIRM_ABOVE_MONTHS,
  CONFIRM_EVENT,
  CONFIRM_TIMEOUT,
  CONFIRM_TIMEOUT_TEXT,
  type Confirmation,
  confirmationSchema,
  type Decision,
  DECISION_EVENT,
  DECISION_TIMEOUT,
  DECISION_TIMEOUT_TEXT,
  decisionSchema,
  type MonthTotals,
  mergeMonths,
  monthAt,
  monthRange,
  nameSummary,
  periodText,
  rangeOf,
  type ReportParams,
  reportParamsSchema,
  readStepName,
} from "./report-shapes";
import { forTenant, resolveBackgroundTenant } from "./tenant";
import { traced } from "./trace";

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
 *   1a. Only for a report longer than a year that its starter hasn't confirmed
 *      yet (step 14): "ask for confirmation" sets the row to awaiting_input
 *      "where status = 'running'"; "wait for confirmation" (step.waitForEvent,
 *      1 day) sleeps until tasks/update sends the starter's answer; "check
 *      confirmation" checks the answer's company and person against the
 *      envelope and the starter's membership in D1 now, then sets the row back
 *      to running "where status = 'awaiting_input'", or cancels it with the reason.
 *   2. "read <month>" for each month of the range (twelve for a year, up to
 *      24): one month each. Reading gives the same totals every time, and the
 *      only write, months_read = greatest(months_read, n), sets the same
 *      value however often it runs. months_read is the progress a task shows.
 *   3. "save report": merges the saved months (pure arithmetic, so the
 *      same input gives the same summary) and writes it with
 *      "where status = 'running'", keyed by (org_id, report_id): one row,
 *      updated once; a repeat finds the status already moved on and changes nothing.
 *   4. "wait for decision" (step.waitForEvent, 3 days): not a step that runs
 *      code; the run sleeps until approve_report sends the decision event.
 *   5. "publish" or "reject": re-checks the decider's admin role (and, to
 *      publish, the starter's membership) in D1, then writes with
 *      "where status = 'awaiting_approval'", so a repeat changes nothing.
 *   6. "mark refused" / "mark expired" / "mark failed": guarded by
 *      "where status in ('running', 'awaiting_approval')": a decided report
 *      is never changed, and a repeat changes nothing.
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
  update sales_reports set summary = $3::jsonb, months_read = months_total, status = 'awaiting_approval'
  where org_id = $1 and report_id = $2::uuid and status = 'running'
  returning status`;

/**
 * Ends a report that is still running or waiting for a decision, as refused,
 * expired or failed, with a reason. A decided report is never changed.
 * $1 company, $2 report, $3 status, $4 reason.
 */
export const END_REPORT_SQL = `
  update sales_reports set status = $3, reason = $4
  where org_id = $1 and report_id = $2::uuid and status in ('running', 'awaiting_input', 'awaiting_approval')`;

/**
 * A large report waits for its starter's answer (step 14): the task shows
 * input_required. Only from running, so a cancelled report stays cancelled.
 * $1 company, $2 report.
 */
export const AWAIT_INPUT_SQL = `
  update sales_reports set status = 'awaiting_input'
  where org_id = $1 and report_id = $2::uuid and status = 'running'
  returning status`;

/**
 * The starter confirmed: back to running, recording who and when. Only from
 * awaiting_input, so a repeat (or a report cancelled meanwhile) changes nothing.
 * $1 company, $2 report, $3 the starter.
 */
export const CONFIRM_REPORT_SQL = `
  update sales_reports set status = 'running', confirmed_by = $3, confirmed_at = now()
  where org_id = $1 and report_id = $2::uuid and status = 'awaiting_input'
  returning status`;

/**
 * Publishes or rejects a waiting report, once. $1 company, $2 report,
 * $3 'published' or 'rejected', $4 the admin who decided.
 */
export const DECIDE_REPORT_SQL = `
  update sales_reports set status = $3, decided_by = $4, decided_at = now()
  where org_id = $1 and report_id = $2::uuid and status = 'awaiting_approval'
  returning status`;

/** Logs only ids and codes: never rows, names or amounts (book lesson 19.10). */
function log(event: string, params: ReportParams, fields: Record<string, unknown> = {}) {
  writeLog(event, { orgId: params.envelope.orgId, userId: params.envelope.userId, reportId: params.reportId, requestId: params.envelope.requestId, ...fields });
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
 * The "read" steps. One month of the range (index 0 is its first month), in the
 * company's own database with the company set. The result is small (totals,
 * and ids with numbers), well under the 1 MiB a step may save, and the CPU
 * work is tiny: Postgres adds up the rows.
 */
async function readMonth(db: D1Database, params: ReportParams, index: number): Promise<Checked<{ totals: MonthTotals }>> {
  // Membership is read again for every month: if the starter is removed
  // part-way, the next month isn't read.
  const { ctx, authority } = await resolveBackgroundTenant(db, params.envelope);
  if (!authority.member) return { ok: false, reason: STARTER_GONE, record: true };

  const at = monthAt(rangeOf(params).from, index);
  const { label, from, to } = monthRange(at.year, at.month);
  const month = index + 1;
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

/** The reason when the approving admin is no longer an admin of the company. */
export const DECIDER_NOT_ADMIN = "The admin who decided on this report is no longer an admin of the company, so it was not published. Ask a current admin to look at a new report.";
/** The reason when the starter left the company between saving and publishing. */
export const STARTER_GONE_BEFORE_PUBLISH = "The person who started this report is no longer a member of the company, so it was not published.";

/**
 * The publish (or reject) step. Right before writing, it reads from D1, now:
 *   - the decider's current role: they must still be an admin of this company
 *     (they were when approve_report sent the event, but that may be days ago);
 *   - for publishing, the starter's membership: a report of someone who has
 *     left isn't published.
 * If either right is gone, the report ends as refused with the reason, and
 * nothing is published. Idempotent: the write is guarded by
 * "where status = 'awaiting_approval'", so a repeat changes nothing.
 */
async function decide(db: D1Database, params: ReportParams, decision: Decision): Promise<Checked<{ status: string }>> {
  const decider = await resolveBackgroundTenant(db, { ...params.envelope, userId: decision.decidedBy, requestId: decision.requestId });
  if (decider.authority.role !== "admin") return { ok: false, reason: DECIDER_NOT_ADMIN, record: true };
  if (decision.decision === "approve") {
    const starter = await resolveBackgroundTenant(db, params.envelope);
    if (!starter.authority.member) return { ok: false, reason: STARTER_GONE_BEFORE_PUBLISH, record: true };
  }

  const { ctx } = decider;
  const newStatus = decision.decision === "approve" ? "published" : "rejected";
  const status = await forTenant(ctx, async (client) => {
    const done = await client.query<{ status: string }>(DECIDE_REPORT_SQL, [ctx.orgId, params.reportId, newStatus, decision.decidedBy]);
    if (done.rows.length > 0) return done.rows[0].status;
    // Already decided by an earlier try, or stopped meanwhile: report what it is now.
    return (await client.query<{ status: string }>(REPORT_SQL, [ctx.orgId, params.reportId])).rows[0]?.status ?? "missing";
  });
  return { ok: true, status };
}

/** The reason when the starter was removed while their large report waited for their answer (step 14). */
export const STARTER_GONE_WHILE_WAITING =
  "The person who started this report was removed from the company while it waited for them to confirm its size, so it was cancelled and nothing was read.";
/** The reason when an answer names a company or person other than the report's own. */
export const WRONG_ANSWERER = "The answer to this report's size question didn't come from the person who started it, so the report was cancelled and nothing was read.";

/** Step 1a, "ask for confirmation": the row shows awaiting_input, so tasks/get asks the starter. */
async function askForConfirmation(db: D1Database, params: ReportParams): Promise<{ waiting: boolean }> {
  const { ctx } = await resolveBackgroundTenant(db, params.envelope);
  const asked = await forTenant(ctx, (client) => client.query<{ status: string }>(AWAIT_INPUT_SQL, [ctx.orgId, params.reportId]));
  if (asked.rows.length > 0) return { waiting: true };
  // Nothing updated: an earlier try already asked, or the report was cancelled meanwhile.
  const now = (await forTenant(ctx, async (client) => (await client.query<{ status: string }>(REPORT_SQL, [ctx.orgId, params.reportId])).rows[0]?.status, { readOnly: true })) ?? "missing";
  return { waiting: now === "awaiting_input" };
}

/** What "check confirmation" decides. */
type Answered = { next: "read" } | { next: "stop"; status: string };

/**
 * Step 1a, "check confirmation". The answer must name this report's own
 * company and starter, and the starter must still be a member of the company
 * now, when the answer is acted on: they may have been removed while the
 * report waited. Then a confirm sets the row back to running; a decline, or
 * any failed check, cancels the report with a reason the user can read.
 */
async function applyConfirmation(db: D1Database, params: ReportParams, answer: Confirmation): Promise<Answered> {
  const cancel = async (reason: string): Promise<Answered> => {
    await endReport(db, params, "cancelled", reason);
    return { next: "stop", status: "cancelled" };
  };
  if (answer.orgId !== params.envelope.orgId || answer.answeredBy !== params.envelope.userId) return cancel(WRONG_ANSWERER);

  const { ctx, authority } = await resolveBackgroundTenant(db, params.envelope);
  if (!authority.member) return cancel(STARTER_GONE_WHILE_WAITING);
  if (answer.decision === "decline") {
    const { from, months } = rangeOf(params);
    return cancel(`You chose not to run this ${months}-month report (${periodText(from, months)}), so it was cancelled and nothing was read.`);
  }

  const resumed = await forTenant(ctx, (client) => client.query<{ status: string }>(CONFIRM_REPORT_SQL, [ctx.orgId, params.reportId, answer.answeredBy]));
  if (resumed.rows.length > 0) return { next: "read" };
  // Not waiting any more: an earlier try already confirmed it, or it was cancelled meanwhile.
  const now = (await forTenant(ctx, async (client) => (await client.query<{ status: string }>(REPORT_SQL, [ctx.orgId, params.reportId])).rows[0]?.status, { readOnly: true })) ?? "missing";
  return now === "running" ? { next: "read" } : { next: "stop", status: now };
}

/**
 * No answer in time. A starter who was removed meanwhile gets the removal
 * reason (cancelled); otherwise the report expires, like an undecided one.
 */
async function unanswered(db: D1Database, params: ReportParams): Promise<{ status: string }> {
  const { authority } = await resolveBackgroundTenant(db, params.envelope);
  if (!authority.member) return endReport(db, params, "cancelled", STARTER_GONE_WHILE_WAITING);
  return endReport(db, params, "expired", `No one confirmed this report's size within ${CONFIRM_TIMEOUT_TEXT}, so nothing was read. Start it again if it is still needed.`);
}

/** Ends a report that is still running or waiting, with a reason the user can act on. */
async function endReport(db: D1Database, params: ReportParams, status: "refused" | "failed" | "expired" | "cancelled", reason: string): Promise<{ status: string }> {
  // The person may be gone, but the report's row is in the company's database: route by the company's tier now.
  const { ctx } = await resolveBackgroundTenant(db, params.envelope);
  await forTenant(ctx, (client) => client.query(END_REPORT_SQL, [ctx.orgId, params.reportId, status, reason.slice(0, 500)]));
  return { status };
}

/** The Workflow. Declared in cloudflare.config.ts as learn-mcp-step-17-sales-report, bound as SALES_REPORTS. */
export class SalesReportWorkflow extends WorkflowEntrypoint<Env, ReportParams> {
  async run(event: WorkflowEvent<ReportParams>, step: WorkflowStep): Promise<{ reportId: string; status: string }> {
    // Outside any step, but deterministic: the same payload gives the same answer on every replay.
    const parsed = reportParamsSchema.safeParse(event.payload);
    // Bad params can never succeed, and there is no trusted company to record it in.
    if (!parsed.success) throw new NonRetryableError("The report's params don't match the expected shape.");
    const params = parsed.data;
    const db = this.env.DB;

    /** One try of a step, in a span of its own: a retry shows up as a second span with the same name. */
    const inSpan =
      <T>(name: string, work: () => Promise<T>) =>
      () =>
        traced("workflow.step", { "workflow.step": name, "app.report_id": params.reportId, "app.org_id": params.envelope.orgId }, work);

    /** Stops the report with a reason, in a step of its own. */
    const refuse = async (result: { reason: string; record: boolean }) => {
      log("report_refused", params, { recorded: result.record });
      if (result.record) await step.do("mark refused", STEP_CONFIG, inSpan("mark refused", () => endReport(db, params, "refused", result.reason)));
      return { reportId: params.reportId, status: "refused" };
    };

    // Which step is running, for the failure reason. Rebuilt the same way on every replay.
    let current = "check starter";
    try {
      const start = await step.do(current, STEP_CONFIG, inSpan(current, () => checkStarter(db, params)));
      if (!start.ok) return await refuse(start);

      const range = rangeOf(params);
      // More than a year of orders, not yet confirmed (step 14): ask the starter first, and read nothing until they answer.
      if (range.months > CONFIRM_ABOVE_MONTHS && params.confirmed !== true) {
        current = "ask for confirmation";
        const asked = await step.do(current, STEP_CONFIG, inSpan(current, () => askForConfirmation(db, params)));
        if (!asked.waiting) return { reportId: params.reportId, status: "cancelled" };
        log("report_awaiting_input", params, { months: range.months });

        // While waiting, the run holds no CPU and survives redeploys; tasks/update wakes it with sendEvent.
        current = "wait for confirmation";
        let answerEvent: { payload: unknown };
        try {
          answerEvent = await step.waitForEvent<Confirmation>(current, { type: CONFIRM_EVENT, timeout: CONFIRM_TIMEOUT });
        } catch {
          log("report_unanswered", params);
          const ended = await step.do("mark unanswered", STEP_CONFIG, inSpan("mark unanswered", () => unanswered(db, params)));
          return { reportId: params.reportId, status: ended.status };
        }

        // Only tasks/update sends this event, but the payload is still checked before it is trusted.
        const answer = confirmationSchema.safeParse(answerEvent.payload);
        if (!answer.success) {
          await step.do("mark cancelled", STEP_CONFIG, inSpan("mark cancelled", () => endReport(db, params, "cancelled", WRONG_ANSWERER)));
          return { reportId: params.reportId, status: "cancelled" };
        }
        current = "check confirmation";
        const answered = await step.do(current, STEP_CONFIG, inSpan(current, () => applyConfirmation(db, params, answer.data)));
        log("report_answered", params, { decision: answer.data.decision, next: answered.next });
        if (answered.next === "stop") return { reportId: params.reportId, status: answered.status };
      }

      const months: MonthTotals[] = [];
      for (let index = 0; index < range.months; index++) {
        const at = monthAt(range.from, index);
        current = readStepName(at.year, at.month);
        const read = await step.do(current, STEP_CONFIG, inSpan(current, () => readMonth(db, params, index)));
        if (!read.ok) return await refuse(read);
        months.push(read.totals);
      }

      current = "save report";
      const saved = await step.do(current, STEP_CONFIG, inSpan(current, () => saveReport(db, params, months)));
      if (!saved.ok) return await refuse(saved);
      log("report_saved", params, { status: saved.status });
      // Stopped meanwhile (or already decided by an earlier run): nothing to wait for.
      if (saved.status !== "awaiting_approval") return { reportId: params.reportId, status: saved.status };

      // Wait for an admin's decision. While waiting, the instance is "waiting":
      // it holds no CPU and no memory, doesn't count toward the concurrent-run
      // limit, and survives redeploys. approve_report wakes it with sendEvent.
      // An event sent before this line is reached is kept until it is.
      current = "wait for decision";
      let decisionEvent: { payload: unknown };
      try {
        decisionEvent = await step.waitForEvent<Decision>(current, { type: DECISION_EVENT, timeout: DECISION_TIMEOUT });
      } catch {
        // waitForEvent throws when the timeout passes with no event.
        log("report_expired", params);
        await step.do("mark expired", STEP_CONFIG, inSpan("mark expired", () =>
          endReport(db, params, "expired", `No admin approved or rejected this report within ${DECISION_TIMEOUT_TEXT}. Start a new report if it is still needed.`),
        ));
        return { reportId: params.reportId, status: "expired" };
      }

      // The type above is only a promise: only approve_report sends this event, but the payload is still checked before it is trusted.
      const decision = decisionSchema.safeParse(decisionEvent.payload);
      if (!decision.success) return await refuse({ reason: "The decision sent for this report wasn't valid, so it was stopped. Start a new report.", record: true });

      // The last, consequential step: authority is checked again inside it, right before the write.
      current = decision.data.decision === "approve" ? "publish" : "reject";
      const decided = await step.do(current, STEP_CONFIG, inSpan(current, () => decide(db, params, decision.data)));
      if (!decided.ok) return await refuse(decided);
      log("report_decided", params, { status: decided.status });
      return { reportId: params.reportId, status: decided.status };
    } catch (error) {
      // A step that still failed after its retries. Record it in plain words,
      // so get_report_status can say what went wrong and what to do next.
      log("report_failed", params, { step: current, code: errorCode(error) });
      const reason = `The report couldn't be finished: the step "${current}" kept failing after 4 tries. Start a new report.`;
      await step.do("mark failed", STEP_CONFIG, inSpan("mark failed", () => endReport(db, params, "failed", reason)));
      return { reportId: params.reportId, status: "failed" };
    }
  }
}
