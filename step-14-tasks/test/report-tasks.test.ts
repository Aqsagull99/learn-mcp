// The sales report as an MCP task (step 14, instruction 3): generate_sales_report
// returns a task handle to a client with the Tasks extension (and a plain
// report_id to one without), the handle is the Workflow run's id, tasks/get
// reads the report's row and maps it to a task status, and only the starter
// and the company's admins can read a task: any other id reads as "not found".
import { introspectWorkflow } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { POLL_INTERVAL_MS, TASK_NOT_FOUND, TASK_TTL_MS, TASKS_EXTENSION, taskFromReport } from "../src/report-tasks";
import type { ReportRow, StatusOutput } from "../src/report-tools";
import { seedSales } from "./fixture";
import { asTasksClient, callTool, companyOf, connect, signUp } from "./oauth";
import { asOwnerFor } from "./test-env";

let orgId = "";
let adminId = "";
let adminToken = "";
let memberId = "";
let memberToken = "";
let otherMemberToken = "";
let outsiderToken = "";

/** Moves a newly signed-up person into the admin's company as a plain member. */
async function joinAsMember(name: string) {
  const person = await signUp(name);
  await env.DB.prepare(`delete from "member" where "userId" = ?`).bind(person.userId).run();
  await env.DB.prepare(`insert into "member" ("id", "organizationId", "userId", "role", "createdAt") values (?, ?, ?, 'member', ?)`)
    .bind(crypto.randomUUID(), orgId, person.userId, Date.now())
    .run();
  return { userId: person.userId, token: await connect(person.cookie) };
}

beforeAll(async () => {
  const admin = await signUp("task-admin");
  adminId = admin.userId;
  orgId = await companyOf(adminId);
  await seedSales(orgId);
  adminToken = await connect(admin.cookie);
  const member = await joinAsMember("task-member");
  memberId = member.userId;
  memberToken = member.token;
  otherMemberToken = (await joinAsMember("task-other-member")).token;
  outsiderToken = await connect((await signUp("task-outsider")).cookie);
});

/** Records a report straight in Neon, in a given state. */
async function seedReport(s: { createdBy: string; status?: string; monthsRead?: number; reason?: string | null }) {
  const reportId = crypto.randomUUID();
  await asOwnerFor(orgId, (client) =>
    client.query(`insert into sales_reports (org_id, report_id, created_by, year, status, months_read, reason) values ($1, $2, $3, 2026, $4, $5, $6)`, [
      orgId,
      reportId,
      s.createdBy,
      s.status ?? "running",
      s.monthsRead ?? 0,
      s.reason ?? null,
    ]),
  );
  return reportId;
}

const getTask = (taskId: string, as = adminToken) => asTasksClient(as, "tasks/get", { taskId });

describe("the Tasks extension", () => {
  it("is declared in the server's capabilities", async () => {
    const discovered = await asTasksClient(adminToken, "server/discover", {});
    expect(discovered.result.capabilities.extensions).toHaveProperty([TASKS_EXTENSION]);
  });
});

describe("generate_sales_report", () => {
  it("returns a task handle at once to a Tasks client; the handle is the Workflow run, and tasks/get follows it to the report", { timeout: 90_000 }, async () => {
    const watcher = await introspectWorkflow(env.SALES_REPORTS);
    try {
      const created = await asTasksClient(adminToken, "tools/call", { name: "generate_sales_report", arguments: { year: 2026 } });
      expect(created.error).toBeUndefined();
      const task = created.result;
      expect(task).toMatchObject({ resultType: "task", status: "working", ttlMs: TASK_TTL_MS, pollIntervalMs: POLL_INTERVAL_MS });
      expect(task.taskId).toMatch(/^[0-9a-f-]{36}$/);
      expect(Date.parse(task.createdAt)).not.toBeNaN();

      // The run the tool created is the task: its id is the taskId.
      const [run] = await watcher.get();
      expect((await env.SALES_REPORTS.get(task.taskId)).id).toBe(task.taskId);
      await run.waitForStepResult({ name: "save report" });

      // Saved, waiting for an admin: the task's work is done, so it is completed,
      // and its result is exactly what get_report_status says about the same report.
      const done = await getTask(task.taskId);
      expect(done.error).toBeUndefined();
      expect(done.result).toMatchObject({ taskId: task.taskId, status: "completed", resultType: "complete" });
      const fallback = await callTool(adminToken, "get_report_status", { report_id: task.taskId });
      expect(done.result.result.structuredContent).toEqual(fallback.structuredContent);
      expect(done.result.result.content[0].text).toBe(fallback.content[0].text);
      expect(done.result.result.structuredContent).toMatchObject({ status: "awaiting_approval", summary: { year: 2026, revenue: 4000 } });
      expect(done.result.statusMessage).toContain("approve_report");
      expect(Date.parse(done.result.lastUpdatedAt)).toBeGreaterThanOrEqual(Date.parse(done.result.createdAt));
    } finally {
      await watcher.dispose();
    }
  });

  it("answers a client without the Tasks extension like start_sales_report: a report_id to follow with get_report_status", async () => {
    const watcher = await introspectWorkflow(env.SALES_REPORTS);
    try {
      const started = await callTool(memberToken, "generate_sales_report", { year: 2026 });
      expect(started.isError).toBeFalsy();
      const reportId: string = started.structuredContent.report_id;
      expect(started.structuredContent).toEqual({ report_id: reportId, year: 2026, status: "running" });
      expect(started.content[0].text).toContain(`get_report_status with report_id ${reportId}`);
      await (await watcher.get())[0].waitForStepResult({ name: "save report" });
      expect((await callTool(memberToken, "get_report_status", { report_id: reportId })).structuredContent.status).toBe("awaiting_approval");
    } finally {
      await watcher.dispose();
    }
  });

  it("refuses like start_sales_report, as a tool error and not a task, when the year hasn't started", async () => {
    const created = await asTasksClient(adminToken, "tools/call", { name: "generate_sales_report", arguments: { year: new Date().getUTCFullYear() + 1 } });
    expect(created.result.resultType).not.toBe("task");
    expect(created.result.isError).toBe(true);
    expect(created.result.content[0].text).toContain("hasn't started yet");
  });
});

describe("tasks/get", () => {
  it("shows a running report as working, with its progress", async () => {
    const reportId = await seedReport({ createdBy: memberId, monthsRead: 2 });
    const { result } = await getTask(reportId, memberToken);
    expect(result).toMatchObject({ taskId: reportId, status: "working", statusMessage: '2 of 12 months read, now on "read 2026-03".' });
    expect(result.result).toBeUndefined();
  });

  it("shows a report whose step kept failing as failed, with the reason", async () => {
    const reason = 'The report couldn\'t be finished: the step "read 2026-03" kept failing after 4 tries. Start a new report.';
    const reportId = await seedReport({ createdBy: memberId, status: "failed", monthsRead: 2, reason });
    const { result } = await getTask(reportId, memberToken);
    expect(result).toMatchObject({ status: "failed", statusMessage: reason, error: { code: -32603, message: reason } });
  });

  it("shows a refused report as completed with isError, since the tool's work ended without a report", async () => {
    const reportId = await seedReport({ createdBy: memberId, status: "refused", reason: "stopped for a test" });
    const { result } = await getTask(reportId, memberToken);
    expect(result.status).toBe("completed");
    expect(result.result.isError).toBe(true);
    expect(result.result.content[0].text).toContain("stopped for a test");
  });

  it("lets an admin read a member's task", async () => {
    const reportId = await seedReport({ createdBy: memberId, monthsRead: 5 });
    expect((await getTask(reportId, adminToken)).result.status).toBe("working");
  });

  it("answers another member's task, another company's task, a random id and a malformed id all alike: not found", async () => {
    const reportId = await seedReport({ createdBy: memberId, monthsRead: 3 });
    const answers = [
      await getTask(reportId, otherMemberToken),
      await getTask(reportId, outsiderToken),
      await getTask(crypto.randomUUID(), memberToken),
      await getTask("not-a-task-id", memberToken),
    ];
    for (const answer of answers) {
      expect(answer.result).toBeUndefined();
      expect(answer.error).toMatchObject({ code: -32602, message: TASK_NOT_FOUND });
      expect(JSON.stringify(answer)).not.toContain(orgId);
    }
  });

  it("refuses a client that didn't declare the Tasks extension with -32021", async () => {
    const reportId = await seedReport({ createdBy: adminId });
    const answer = await asTasksClient(adminToken, "tasks/get", { taskId: reportId }, {});
    expect(answer.error?.code).toBe(-32021);
  });
});

describe("taskFromReport", () => {
  const row = (status: ReportRow["status"], extra: Partial<ReportRow> = {}): ReportRow => ({
    report_id: "1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed",
    created_by: "u1",
    year: 2026,
    status,
    months_read: 12,
    summary: null,
    reason: null,
    decided_by: null,
    created_at: new Date("2026-12-01T10:00:00Z"),
    decided_at: null,
    updated_at: new Date("2026-12-01T10:05:00Z"),
    ...extra,
  });
  const status = (s: Partial<StatusOutput>) => ({ current_step: null, ...s }) as StatusOutput;
  const result = { content: [{ type: "text" as const, text: "the report" }] };

  it("carries the row's times, the TTL and the poll interval on every answer", () => {
    const task = taskFromReport(row("published"), status({}), null, result);
    expect(task).toMatchObject({
      taskId: "1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed",
      createdAt: "2026-12-01T10:00:00.000Z",
      lastUpdatedAt: "2026-12-01T10:05:00.000Z",
      ttlMs: TASK_TTL_MS,
      pollIntervalMs: POLL_INTERVAL_MS,
    });
  });

  it.each([
    ["awaiting_approval", "completed", false],
    ["published", "completed", false],
    ["rejected", "completed", true],
    ["refused", "completed", true],
    ["expired", "completed", true],
  ] as const)("maps %s to %s (isError: %s)", (from, to, isError) => {
    const task = taskFromReport(row(from, { reason: isError ? "why" : null }), status({}), null, result);
    expect(task.status).toBe(to);
    expect("result" in task && task.result.isError === true).toBe(isError);
  });

  it("maps running to working, and running with a dead run to failed", () => {
    expect(taskFromReport(row("running", { months_read: 4 }), status({ current_step: "read 2026-05" }), null, result).status).toBe("working");
    const dead = taskFromReport(row("running"), status({}), "The background run was stopped.", result);
    expect(dead).toMatchObject({ status: "failed", error: { code: -32603, message: "The background run was stopped." } });
  });

  it("maps failed to failed with the row's reason", () => {
    expect(taskFromReport(row("failed", { reason: "a step kept failing" }), status({}), null, result)).toMatchObject({
      status: "failed",
      error: { message: "a step kept failing" },
    });
  });
});
