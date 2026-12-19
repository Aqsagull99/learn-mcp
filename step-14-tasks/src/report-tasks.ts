import {
  CLIENT_CAPABILITIES_META_KEY,
  type McpServer,
  MissingRequiredClientCapabilityError,
  ProtocolError,
  ProtocolErrorCode,
  type ServerContext,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { CREATES } from "./order-tools";
import { MAX_RUNNING_REPORTS, type ReportRow, readReport, reportResult, type StatusOutput, startedResult, startInput, startReport } from "./report-tools";
import type { TenantContext } from "./tenant";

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

/**
 * A report row as a task. Pure: the same row, status and result always give
 * the same task, so every status can be tested without a Workflow.
 *
 *   running                        -> working, with progress in statusMessage
 *   running, but the run died      -> failed (the row will never move on its own)
 *   failed (a step kept failing)   -> failed, with the reason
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
    const message = status.current_step ? `${row.months_read} of 12 months read, now on "${status.current_step}".` : `${row.months_read} of 12 months read.`;
    return { ...base, status: "working" as const, statusMessage: message };
  }
  if (row.status === "running" || row.status === "failed") {
    const reason = problem ?? row.reason ?? "The report couldn't be finished. Start a new report.";
    return { ...base, status: "failed" as const, statusMessage: reason, error: { code: ProtocolErrorCode.InternalError, message: reason } };
  }
  const ended = row.status === "rejected" || row.status === "refused" || row.status === "expired";
  return {
    ...base,
    status: "completed" as const,
    statusMessage: row.status === "awaiting_approval" ? "The report is ready. An admin of the company can approve it with approve_report." : `The report is ${row.status}.`,
    result: ended ? { ...result, isError: true } : result,
  };
}

/** tasks/get's params. Any other shape of taskId is answered as "not found", like an unknown id. */
const getTaskParams = z.object({ taskId: z.string().max(200) });

export function registerReportTasks(server: McpServer, ctx: TenantContext): void {
  server.server.registerCapabilities({ extensions: { [TASKS_EXTENSION]: {} } });

  server.registerTool(
    "generate_sales_report",
    {
      title: "Generate a yearly sales report",
      description:
        "Builds a sales report for one year of the signed-in user's company: revenue, orders and units by month, " +
        "and the top products and customers. It runs in the background. In a client that supports MCP Tasks it is a task " +
        "the client follows until the report is ready; otherwise it answers at once with a report_id to follow with get_report_status. " +
        "It is the same report as start_sales_report. Once ready, a report waits for an admin of the company to approve it with approve_report. " +
        `For a quick answer to one question, use answer_business_question or get_sales_summary instead. At most ${MAX_RUNNING_REPORTS} of your reports can run at once.`,
      inputSchema: startInput,
      // No outputSchema: the answer is either a started report (no Tasks) or, read
      // later through tasks/get, the full report status, and one schema can't promise both.
      annotations: CREATES,
    },
    async ({ year }, req) => {
      // The same checks, row and run as start_sales_report. Only after the row
      // and the run both exist is a task handle returned, as the spec requires.
      const started = await startReport(ctx, year);
      if (!started.ok) return started.error;
      if (!clientDeclaresTasks(req)) return startedResult(started.report);

      const created = started.report.createdAt.toISOString();
      const task = {
        resultType: "task",
        taskId: started.report.reportId,
        status: "working",
        statusMessage: "0 of 12 months read.",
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
    // Not a report id: answered exactly like an unknown one, before reading anything.
    if (!z.uuid().safeParse(taskId).success) throw new ProtocolError(ProtocolErrorCode.InvalidParams, TASK_NOT_FOUND);

    // The same ownership rule as get_report_status: the starter or an admin of
    // the company, read through forTenant (row-level security on the company).
    const read = await readReport(ctx, taskId);
    if (!read.ok) throw new ProtocolError(ProtocolErrorCode.InternalError, "Failed to retrieve task: the sales database didn't answer. Try again in a moment.");
    if (!read.value) throw new ProtocolError(ProtocolErrorCode.InvalidParams, TASK_NOT_FOUND);

    // The run is looked up only now, after the row proved the task is the caller's.
    const { status, problem, result } = await reportResult(read.value, ctx);
    return taskFromReport(read.value, status, problem, result);
  });
}
