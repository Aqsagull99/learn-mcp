import { errorCode, log } from "./log";
import {
  CLIENT_CAPABILITIES_META_KEY,
  type McpServer,
  MissingRequiredClientCapabilityError,
  ProtocolError,
  ProtocolErrorCode,
  type ServerContext,
} from "@modelcontextprotocol/server";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { CREATES } from "./order-tools";
import { CONFIRM_EVENT, CONFIRM_TIMEOUT_TEXT, type Confirmation, periodText } from "./report-shapes";
import {
  CANCEL_REPORT_SQL,
  confirmQuestion,
  MAX_RUNNING_REPORTS,
  needsConfirmation,
  rangeFromInput,
  type ReportRow,
  readReport,
  reportResult,
  type StatusOutput,
  startedResult,
  startInput,
  startReport,
} from "./report-tools";
import { forTenant, type TenantContext } from "./tenant";
import { safely } from "./tool-helpers";
import { markResult } from "./untrusted";
import { traced } from "./trace";
import { widgetUri } from "./widgets";
import { NEEDS, withScope } from "./scopes";

/**
 * The sales report as an MCP task (step 14): the Tasks extension
 * (io.modelcontextprotocol/tasks, spec 2026-07-28) on top of the step 13 Workflow.
 *
 * One id for three things: a task's taskId is the report's report_id, which is
 * also the id of the Workflow run that builds it and the key of its
 * sales_reports row. The row in Neon is the source of truth; the run is asked
 * only whether it died without updating the row. Nothing is kept in the
 * Worker's memory, so any copy of the Worker can answer for any task.
 *
 * The SDK (2.4.0) has no runtime for this extension, so it is wired here by
 * hand, the way the SDK's own Skills extension attaches: a capability, and a
 * handler per method.
 *
 * Instruction 4 adds:
 *   - progress: statusMessage counts the months read out of the report's own length;
 *   - tasks/cancel: marks the row cancelled, then terminates the run;
 *   - input_required: a report longer than a year waits in its run
 *     (step.waitForEvent) for its starter to confirm the size. tasks/get shows
 *     the elicitation form; tasks/update sends the starter's answer to the run,
 *     which checks the company, the person and their membership again before
 *     reading anything.
 *
 * Fallback: a client that doesn't declare the extension never gets a task.
 * generate_sales_report then answers like start_sales_report, and
 * start_sales_report and get_report_status (step 13) keep working unchanged.
 * Both ways read the same row, so a report started one way can be followed the other.
 */

export const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";

/** How long a client may keep asking about a task. The row outlives this, so get_report_status still answers later. */
export const TASK_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** How often a client should poll. A month is read in about a second, so 5 seconds shows real progress without load. */
export const POLL_INTERVAL_MS = 5_000;

/** What tasks/get answers for a task that doesn't exist, is another company's or another member's: all alike. */
export const TASK_NOT_FOUND = "Failed to retrieve task: Task not found";

/** Did this request's client declare the Tasks extension? Read per request: the server keeps no session. */
export function clientDeclaresTasks(req: ServerContext): boolean {
  const envelope = req.mcpReq.envelope as Record<string, unknown> | undefined;
  const caps = envelope?.[CLIENT_CAPABILITIES_META_KEY] as { extensions?: Record<string, unknown> } | undefined;
  return caps?.extensions?.[TASKS_EXTENSION] !== undefined;
}

/** The refusal for a client without the extension, as the spec asks (-32021, naming what is missing). */
function needsTasks(): never {
  throw new MissingRequiredClientCapabilityError({ requiredCapabilities: { extensions: { [TASKS_EXTENSION]: {} } } });
}

type ToolResult = { content: { type: "text"; text: string }[]; structuredContent?: StatusOutput; isError?: boolean };

/** The fields every task answer carries. */
function taskBase(row: ReportRow) {
  return {
    taskId: row.report_id,
    createdAt: new Date(row.created_at).toISOString(),
    lastUpdatedAt: new Date(row.updated_at).toISOString(),
    ttlMs: TASK_TTL_MS,
    pollIntervalMs: POLL_INTERVAL_MS,
  };
}

/** The key of the one question a large report asks. Every poll repeats it until it is answered, as the spec asks. */
export const CONFIRM_KEY = "confirm_size";

/** The form a large report shows its starter: the size, and one yes-or-no answer. */
export function confirmRequest(row: Pick<ReportRow, "from_month" | "months_total">) {
  const period = periodText(row.from_month, row.months_total);
  return {
    method: "elicitation/create" as const,
    params: {
      mode: "form" as const,
      message:
        `This sales report covers ${row.months_total} months of orders (${period}), more than a year, so it takes longer to build. ` +
        `Run it? If no one answers within ${CONFIRM_TIMEOUT_TEXT}, it expires and nothing is read.`,
      requestedSchema: {
        type: "object" as const,
        properties: {
          confirm: { type: "boolean" as const, title: "Run this report", description: `Build the ${row.months_total}-month report for ${period}.` },
        },
        required: ["confirm"],
      },
    },
  };
}

/**
 * A report row as a task. Pure: the same row, status and result always give
 * the same task, so every status can be tested without a Workflow.
 *
 *   running                        -> working, with progress in statusMessage
 *   awaiting_input                 -> input_required, with the size question
 *   running, but the run died      -> failed (the row will never move on its own)
 *   failed (a step kept failing)   -> failed, with the reason
 *   cancelled                      -> cancelled, with the reason
 *   awaiting_approval / published  -> completed, with the report as the result
 *   rejected / refused / expired   -> completed, with isError: the tool's work
 *                                     ended without a report to use. The spec keeps
 *                                     "failed" for JSON-RPC errors, not tool outcomes.
 *
 * A saved report is completed even while it waits for an admin: the task's job
 * is to build the report; approving it stays with approve_report.
 */
export function taskFromReport(row: ReportRow, status: StatusOutput, problem: string | null, result: ToolResult) {
  const base = taskBase(row);
  if (row.status === "running" && !problem) {
    const read = `${row.months_read} of ${row.months_total} months read`;
    return { ...base, status: "working" as const, statusMessage: status.current_step ? `${read}, now on "${status.current_step}".` : `${read}.` };
  }
  if (row.status === "awaiting_input" && !problem) {
    return {
      ...base,
      status: "input_required" as const,
      statusMessage: "Waiting for you to confirm the report's size.",
      inputRequests: { [CONFIRM_KEY]: confirmRequest(row) },
    };
  }
  if (row.status === "running" || row.status === "awaiting_input" || row.status === "failed") {
    const reason = problem ?? row.reason ?? "The report couldn't be finished. Start a new report.";
    return { ...base, status: "failed" as const, statusMessage: reason, error: { code: ProtocolErrorCode.InternalError, message: reason } };
  }
  if (row.status === "cancelled") {
    return { ...base, status: "cancelled" as const, statusMessage: row.reason ?? "The report was cancelled." };
  }
  const ended = row.status === "rejected" || row.status === "refused" || row.status === "expired";
  return {
    ...base,
    status: "completed" as const,
    statusMessage: row.status === "awaiting_approval" ? "The report is ready. An admin of the company can approve it with approve_report." : `The report is ${row.status}.`,
    result: ended ? { ...result, isError: true } : result,
  };
}

/**
 * Reads the answer to the size question. A form answer with confirm: true is
 * a yes; anything else the person chose (confirm: false, decline, or closing
 * the form) is a no. null when there is no answer for the key: the spec says
 * to ignore responses that match no open question.
 */
export function readConfirmation(inputResponses: Record<string, unknown> | undefined): "confirm" | "decline" | null {
  const answer = elicitResult.safeParse(inputResponses?.[CONFIRM_KEY]);
  if (!answer.success) return null;
  return answer.data.action === "accept" && answer.data.content?.confirm === true ? "confirm" : "decline";
}

const elicitResult = z.object({
  action: z.enum(["accept", "decline", "cancel"]),
  content: z.object({ confirm: z.boolean().optional() }).loose().optional(),
});

/** tasks/get's params. Any other shape of taskId is answered as "not found", like an unknown id. */
const getTaskParams = z.object({ taskId: z.string().max(200) });
// inputResponses is not in the params a handler sees: the SDK lifts it out of
// every request (it is a reserved multi-round-trip field in 2026-07-28) and
// hands it over as req.mcpReq.inputResponses, unvalidated.
const updateTaskParams = z.object({ taskId: z.string().max(200) });

/** Not a report id: answered exactly like an unknown one, before reading anything. */
function checkTaskId(taskId: string): void {
  if (!z.uuid().safeParse(taskId).success) throw new ProtocolError(ProtocolErrorCode.InvalidParams, TASK_NOT_FOUND);
}

/** The task's row, if the caller may see it (the starter or an admin of the company), else the not-found error. */
async function visibleRow(ctx: TenantContext, taskId: string): Promise<ReportRow> {
  checkTaskId(taskId);
  const read = await readReport(ctx, taskId);
  if (!read.ok) throw new ProtocolError(ProtocolErrorCode.InternalError, "Failed to retrieve task: the sales database didn't answer. Try again in a moment.");
  if (!read.value) throw new ProtocolError(ProtocolErrorCode.InvalidParams, TASK_NOT_FOUND);
  return read.value;
}

/** tasks/update and tasks/cancel answer with an empty acknowledgement. */
const ACK = {};

export function registerReportTasks(server: McpServer, ctx: TenantContext): void {
  server.server.registerCapabilities({ extensions: { [TASKS_EXTENSION]: {} } });

  registerAppTool(
    withScope(server, NEEDS.write),
    "generate_sales_report",
    {
      // MCP Apps: the same TaskStatus widget as start_sales_report and get_report_status.
      _meta: { ui: { resourceUri: widgetUri("task-status") } },
      title: "Generate a sales report",
      description:
        "Builds a sales report for one year, or a range of up to 24 months, of the signed-in user's company: revenue, orders and units by month, " +
        "and the top products and customers. It runs in the background. In a client that supports MCP Tasks it is a task " +
        "the client follows until the report is ready; otherwise it answers at once with a report_id to follow with get_report_status. " +
        "A report longer than 12 months asks the user to confirm its size first. " +
        "It is the same report as start_sales_report. Once ready, a report waits for an admin of the company to approve it with approve_report. " +
        "When a sales.threshold_reached event arrives for a month, call this with from set to that month and months: 1 to start the month's report. " +
        `For a quick answer to one question, use answer_business_question or get_sales_summary instead. At most ${MAX_RUNNING_REPORTS} of your reports can run at once.`,
      inputSchema: startInput,
      // No outputSchema: the answer is either a started report (no Tasks) or, read
      // later through tasks/get, the full report status, and one schema can't promise both.
      annotations: CREATES,
    },
    async (input, req) => {
      const checked = rangeFromInput(input);
      if (!checked.ok) return checked.error;
      const tasks = clientDeclaresTasks(req);
      // Without Tasks, a large report uses the two-call fallback, like start_sales_report.
      if (!tasks && needsConfirmation(checked.range) && input.confirmed !== true) return confirmQuestion("generate_sales_report", checked.range);

      // The same checks, row and run as start_sales_report. Only after the row
      // and the run both exist is a task handle returned, as the spec requires.
      // In a Tasks client the person answers the form themselves, so confirmed
      // (which the model sets) is ignored and the run asks with input_required.
      const started = await startReport(ctx, checked.range, !tasks);
      if (!started.ok) return started.error;
      if (!tasks) return startedResult(started.report);

      const created = started.report.createdAt.toISOString();
      const task = {
        resultType: "task",
        taskId: started.report.reportId,
        status: "working",
        statusMessage: needsConfirmation(checked.range)
          ? `Starting. It covers ${started.report.months} months (${started.report.period}), so you will be asked to confirm the size.`
          : `0 of ${started.report.months} months read.`,
        createdAt: created,
        lastUpdatedAt: created,
        ttlMs: TASK_TTL_MS,
        pollIntervalMs: POLL_INTERVAL_MS,
      };
      // The SDK types a tool's answer as a CallToolResult and has no type for a
      // 2026-07-28 CreateTaskResult, but it passes a tools/call resultType through
      // unchanged (checked in step 14's spike). The cast is only for TypeScript.
      return task as unknown as ReturnType<typeof startedResult>;
    },
  );

  server.server.setRequestHandler("tasks/get", { params: getTaskParams }, async ({ taskId }, req) => {
    if (!clientDeclaresTasks(req)) needsTasks();
    // The same ownership rule as get_report_status: the starter or an admin of
    // the company, read through forTenant (row-level security on the company).
    const row = await visibleRow(ctx, taskId);
    // The run is looked up only now, after the row proved the task is the caller's.
    const { status, problem, result } = await reportResult(row, ctx);
    // The report's product and customer names are stored text, as in get_report_status.
    return taskFromReport(row, status, problem, markResult(result));
  });

  server.server.setRequestHandler("tasks/update", { params: updateTaskParams }, async ({ taskId }, req) => {
    if (!clientDeclaresTasks(req)) needsTasks();
    const row = await visibleRow(ctx, taskId);
    // Only the person who started the report answers its question. An admin
    // can see the task, but its question isn't theirs to answer.
    if (row.created_by !== ctx.userId) {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Only the person who started this report can answer its question.");
    }
    const decision = readConfirmation(req.mcpReq.inputResponses);
    // No open question, or no answer to it: ignored, as the spec asks.
    if (row.status !== "awaiting_input" || decision === null) return ACK;

    // The answer is built from this request's verified context (company and
    // person from the token, membership re-checked against D1 by the tenant
    // module), never from anything the client typed. The run checks it again.
    const payload: Confirmation = { orgId: ctx.orgId, answeredBy: ctx.userId, decision, requestId: ctx.requestId };
    try {
      await traced("workflow.send_event", { "app.report_id": row.report_id, "workflow.event": CONFIRM_EVENT }, async () =>
        (await env.SALES_REPORTS.get(row.report_id)).sendEvent({ type: CONFIRM_EVENT, payload }),
      );
    } catch (error) {
      log("report_confirm_error", { orgId: ctx.orgId, reportId: row.report_id, code: errorCode(error) }, "error");
      throw new ProtocolError(ProtocolErrorCode.InternalError, "The answer couldn't be delivered: the report's background run isn't waiting any more. Check it with tasks/get.");
    }
    return ACK;
  });

  server.server.setRequestHandler("tasks/cancel", { params: getTaskParams }, async ({ taskId }, req) => {
    if (!clientDeclaresTasks(req)) needsTasks();
    // The starter or an admin of the company may cancel; anyone else gets "not found".
    const row = await visibleRow(ctx, taskId);
    const reason =
      row.created_by === ctx.userId
        ? "You cancelled this report, so its run was stopped. Start a new one if it is still needed."
        : "An admin of the company cancelled this report, so its run was stopped.";

    // The row first: from here on every write of the run ("where status = 'running'") changes nothing,
    // even if the run is between steps. Only a report still in progress is cancelled; a finished task stays as it is.
    const cancelled = await safely(() =>
      forTenant(ctx, async (client) => (await client.query<{ status: string }>(CANCEL_REPORT_SQL, [ctx.orgId, row.report_id, reason])).rows.length > 0),
    );
    if (!cancelled.ok) throw new ProtocolError(ProtocolErrorCode.InternalError, "The task couldn't be cancelled: the sales database didn't answer. Try again in a moment.");

    if (cancelled.value) {
      // Then the run itself, so it stops using resources. It may already have ended; the row is the answer either way.
      try {
        await traced("workflow.terminate", { "app.report_id": row.report_id }, async () => (await env.SALES_REPORTS.get(row.report_id)).terminate());
      } catch (error) {
        log("report_terminate_skipped", { orgId: ctx.orgId, reportId: row.report_id, code: errorCode(error) }, "warn");
      }
      log("report_cancelled", { orgId: ctx.orgId, userId: ctx.userId, reportId: row.report_id, requestId: ctx.requestId });
    }
    // An empty acknowledgement either way, as the spec asks.
    return ACK;
  });
}
