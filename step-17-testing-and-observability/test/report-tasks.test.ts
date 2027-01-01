// The sales report as an MCP task (step 14, instruction 3): generate_sales_report
// returns a task handle to a client with the Tasks extension (and a plain
// report_id to one without), the handle is the Workflow run's id, tasks/get
// reads the report's row and maps it to a task status, and only the starter
// and the company's admins can read a task: any other id reads as "not found".
import { introspectWorkflow } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { CONFIRM_KEY, POLL_INTERVAL_MS, readConfirmation, TASK_NOT_FOUND, TASK_TTL_MS, TASKS_EXTENSION, taskFromReport } from "../src/report-tasks";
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
    client.query(
      `insert into sales_reports (org_id, report_id, created_by, year, from_month, status, months_read, reason) values ($1, $2, $3, 2026, '2026-01-01', $4, $5, $6)`,
      [orgId, reportId, s.createdBy, s.status ?? "running", s.monthsRead ?? 0, s.reason ?? null],
    ),
  );
  return reportId;
}

/** A report's row as the database holds it, read as the owner. */
async function rowOf(reportId: string) {
  let row: { status: string; months_read: number; reason: string | null } | undefined;
  await asOwnerFor(orgId, async (client) => {
    row = (await client.query(`select status, months_read, reason from sales_reports where report_id = $1`, [reportId])).rows[0];
  });
  return row;
}

/** Polls tasks/get, as a client would, until the task reaches a status. */
async function untilStatus(taskId: string, status: string, as: string) {
  for (let i = 0; i < 100; i++) {
    const { result } = await getTask(taskId, as);
    if (result?.status === status) return result;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`task ${taskId} never reached ${status}`);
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
      expect(started.structuredContent).toEqual({ report_id: reportId, year: 2026, period: "2026", months: 12, status: "running" });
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
    from_month: "2026-01",
    months_total: 12,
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

  it("maps awaiting_input to input_required, with a form that states the size", () => {
    const task = taskFromReport(row("awaiting_input", { from_month: "2025-03", months_total: 18, months_read: 0 }), status({}), null, result);
    expect(task.status).toBe("input_required");
    const ask = "inputRequests" in task ? task.inputRequests[CONFIRM_KEY] : undefined;
    expect(ask?.method).toBe("elicitation/create");
    expect(ask?.params.mode).toBe("form");
    expect(ask?.params.message).toContain("18 months of orders (2025-03 to 2026-08)");
    expect(ask?.params.requestedSchema).toMatchObject({ properties: { confirm: { type: "boolean" } }, required: ["confirm"] });
  });

  it("maps cancelled to cancelled with the reason, and shows progress out of the report's own length", () => {
    expect(taskFromReport(row("cancelled", { reason: "You cancelled this report." }), status({}), null, result)).toMatchObject({
      status: "cancelled",
      statusMessage: "You cancelled this report.",
    });
    const working = taskFromReport(row("running", { months_total: 18, months_read: 7 }), status({ current_step: "read 2025-10" }), null, result);
    expect(working.statusMessage).toBe('7 of 18 months read, now on "read 2025-10".');
  });
});

describe("readConfirmation", () => {
  it("reads only a form answer with confirm: true as a yes", () => {
    expect(readConfirmation({ [CONFIRM_KEY]: { action: "accept", content: { confirm: true } } })).toBe("confirm");
    expect(readConfirmation({ [CONFIRM_KEY]: { action: "accept", content: { confirm: false } } })).toBe("decline");
    expect(readConfirmation({ [CONFIRM_KEY]: { action: "decline" } })).toBe("decline");
    expect(readConfirmation({ [CONFIRM_KEY]: { action: "cancel" } })).toBe("decline");
  });

  it("ignores answers to questions that weren't asked, as the spec says", () => {
    expect(readConfirmation(undefined)).toBeNull();
    expect(readConfirmation({ some_other_key: { action: "accept", content: { confirm: true } } })).toBeNull();
    expect(readConfirmation({ [CONFIRM_KEY]: "yes" })).toBeNull();
  });
});

// Step 14, instruction 4: a report longer than a year as a task: input_required,
// answered with tasks/update; cancelling with tasks/cancel; and the two-call
// fallback for a client without Tasks.
describe("a large report as a task", () => {
  const LARGE = { from: "2025-03", months: 18 };
  const startLarge = (token: string) => asTasksClient(token, "tools/call", { name: "generate_sales_report", arguments: LARGE });
  const yes = { [CONFIRM_KEY]: { action: "accept", content: { confirm: true } } };

  it("asks its starter to confirm the size, ignores an admin's answer, and reads every month after the starter's yes", { timeout: 120_000 }, async () => {
    const starter = await joinAsMember("task-large-confirm");
    const watcher = await introspectWorkflow(env.SALES_REPORTS);
    try {
      const created = await startLarge(starter.token);
      expect(created.result).toMatchObject({ resultType: "task", status: "working" });
      expect(created.result.statusMessage).toContain("18 months (2025-03 to 2026-08)");
      const taskId: string = created.result.taskId;

      const waiting = await untilStatus(taskId, "input_required", starter.token);
      expect(waiting.inputRequests[CONFIRM_KEY].params.message).toContain("18 months of orders (2025-03 to 2026-08)");
      expect((await rowOf(taskId))?.months_read).toBe(0);

      // An admin can see the question, but it isn't theirs to answer.
      const byAdmin = await asTasksClient(adminToken, "tasks/update", { taskId, inputResponses: yes });
      expect(byAdmin.error?.message).toContain("Only the person who started this report");
      expect((await getTask(taskId, starter.token)).result.status).toBe("input_required");

      const update = await asTasksClient(starter.token, "tasks/update", { taskId, inputResponses: yes });
      expect(update.error).toBeUndefined();
      expect(update.result).toMatchObject({ resultType: "complete" });

      await (await watcher.get())[0].waitForStepResult({ name: "save report" });
      const done = await getTask(taskId, starter.token);
      expect(done.result.status).toBe("completed");
      expect(done.result.result.structuredContent).toMatchObject({
        status: "awaiting_approval",
        period: "2025-03 to 2026-08",
        months_read: 18,
        months_total: 18,
        summary: { from: "2025-03", to: "2026-08", revenue: 4000 },
      });
    } finally {
      await watcher.dispose();
    }
  });

  it("cancels the report, reading nothing, when the starter says no", async () => {
    const starter = await joinAsMember("task-large-decline");
    const watcher = await introspectWorkflow(env.SALES_REPORTS);
    try {
      const taskId: string = (await startLarge(starter.token)).result.taskId;
      await untilStatus(taskId, "input_required", starter.token);
      await asTasksClient(starter.token, "tasks/update", { taskId, inputResponses: { [CONFIRM_KEY]: { action: "decline" } } });
      await (await watcher.get())[0].waitForStatus("complete");
      const ended = await getTask(taskId, starter.token);
      expect(ended.result).toMatchObject({ status: "cancelled" });
      expect(ended.result.statusMessage).toContain("You chose not to run this 18-month report");
      expect((await rowOf(taskId))?.months_read).toBe(0);
    } finally {
      await watcher.dispose();
    }
  });

  it("refuses an answer from a starter who has been removed from the company", async () => {
    const starter = await joinAsMember("task-large-removed");
    const watcher = await introspectWorkflow(env.SALES_REPORTS);
    try {
      const taskId: string = (await startLarge(starter.token)).result.taskId;
      await untilStatus(taskId, "input_required", starter.token);
      await env.DB.prepare(`delete from "member" where "userId" = ?`).bind(starter.userId).run();
      // Membership is re-checked on every request, so the removed person's answer never reaches the run.
      const late = await asTasksClient(starter.token, "tasks/update", { taskId, inputResponses: yes });
      expect(late.result).toBeUndefined();
      expect((await rowOf(taskId))?.status).toBe("awaiting_input");
    } finally {
      await watcher.dispose();
    }
  });

  it("is cancelled by tasks/cancel: the row says why and the run is terminated", async () => {
    const starter = await joinAsMember("task-large-cancel");
    const watcher = await introspectWorkflow(env.SALES_REPORTS);
    try {
      const taskId: string = (await startLarge(starter.token)).result.taskId;
      await untilStatus(taskId, "input_required", starter.token);

      // Another member can't cancel it: their answer is "not found".
      const other = await asTasksClient(otherMemberToken, "tasks/cancel", { taskId });
      expect(other.error).toMatchObject({ code: -32602, message: TASK_NOT_FOUND });

      const cancel = await asTasksClient(starter.token, "tasks/cancel", { taskId });
      expect(cancel.error).toBeUndefined();
      expect(cancel.result).toMatchObject({ resultType: "complete" });
      const ended = await getTask(taskId, starter.token);
      expect(ended.result).toMatchObject({ status: "cancelled" });
      expect(ended.result.statusMessage).toContain("You cancelled this report");
      expect((await (await env.SALES_REPORTS.get(taskId)).status()).status).toBe("terminated");

      // Cancelling again, or answering now, changes nothing.
      expect((await asTasksClient(starter.token, "tasks/cancel", { taskId })).error).toBeUndefined();
      expect((await asTasksClient(starter.token, "tasks/update", { taskId, inputResponses: yes })).error).toBeUndefined();
      expect((await rowOf(taskId))?.status).toBe("cancelled");
    } finally {
      await watcher.dispose();
    }
  });

  it("leaves a finished task as it is when it is cancelled, and lets an admin cancel a member's report", async () => {
    const refused = await seedReport({ createdBy: memberId, status: "refused", monthsRead: 2, reason: "stopped for a test" });
    expect((await asTasksClient(memberToken, "tasks/cancel", { taskId: refused })).error).toBeUndefined();
    expect(await rowOf(refused)).toMatchObject({ status: "refused", reason: "stopped for a test" });

    const running = await seedReport({ createdBy: memberId, monthsRead: 3 });
    expect((await asTasksClient(adminToken, "tasks/cancel", { taskId: running })).error).toBeUndefined();
    expect(await rowOf(running)).toMatchObject({ status: "cancelled", reason: expect.stringContaining("An admin of the company cancelled") });
  });

  it("refuses tasks/update and tasks/cancel from a client without the Tasks extension", async () => {
    const reportId = await seedReport({ createdBy: adminId });
    expect((await asTasksClient(adminToken, "tasks/update", { taskId: reportId, inputResponses: yes }, {})).error?.code).toBe(-32021);
    expect((await asTasksClient(adminToken, "tasks/cancel", { taskId: reportId }, {})).error?.code).toBe(-32021);
  });

  it("uses two calls without Tasks: the first states the size and starts nothing, the second (confirmed) starts it", { timeout: 120_000 }, async () => {
    const starter = await joinAsMember("task-large-fallback");
    const count = async () => {
      let n = -1;
      await asOwnerFor(orgId, async (client) => {
        n = (await client.query<{ n: number }>(`select count(*)::int as n from sales_reports where created_by = $1`, [starter.userId])).rows[0].n;
      });
      return n;
    };
    for (const tool of ["start_sales_report", "generate_sales_report"]) {
      const asked = await callTool(starter.token, tool, LARGE);
      expect(asked.isError).toBeFalsy();
      expect(asked.structuredContent).toMatchObject({ report_id: null, status: "needs_confirmation", months: 18, period: "2025-03 to 2026-08" });
      expect(asked.content[0].text).toContain("confirmed: true");
    }
    expect(await count()).toBe(0);

    const watcher = await introspectWorkflow(env.SALES_REPORTS);
    try {
      const started = await callTool(starter.token, "start_sales_report", { ...LARGE, confirmed: true });
      expect(started.structuredContent).toMatchObject({ status: "running", months: 18 });
      await (await watcher.get())[0].waitForStepResult({ name: "save report" });
      expect((await rowOf(started.structuredContent.report_id))?.months_read).toBe(18);
    } finally {
      await watcher.dispose();
    }
  });

  it("refuses a range it can't build, with what to change", async () => {
    const both = await callTool(memberToken, "start_sales_report", { year: 2026, from: "2026-01" });
    expect(both.content[0].text).toContain("not both");
    const future = await callTool(memberToken, "start_sales_report", { from: `${new Date().getUTCFullYear() + 1}-01` });
    expect(future.content[0].text).toContain("hasn't started yet");
    const tooLong = await callTool(memberToken, "start_sales_report", { from: "2025-01", months: 25 });
    expect(tooLong.isError).toBe(true);
  });
});


// Step 14, instruction 6: a task id from another company is refused even while
// its run is alive, and cancelling terminates the Workflow run mid-way.
describe("cancelling and other companies, with live runs", () => {
  const LARGE = { from: "2025-03", months: 18 };
  const TERMINATED = "terminated";
  const runStatus = async (id: string) => (await (await env.SALES_REPORTS.get(id)).status()).status;

  it("refuses another company's tasks/get, tasks/update and tasks/cancel on a live run, and leaves the run waiting", async () => {
    const starter = await joinAsMember("task-live-victim");
    const watcher = await introspectWorkflow(env.SALES_REPORTS);
    try {
      // A large report: its run is alive and waits for its starter's answer.
      const taskId: string = (await asTasksClient(starter.token, "tools/call", { name: "generate_sales_report", arguments: LARGE })).result.taskId;
      await untilStatus(taskId, "input_required", starter.token);

      const unknown = crypto.randomUUID();
      const yes = { [CONFIRM_KEY]: { action: "accept", content: { confirm: true } } };
      for (const [method, params] of [
        ["tasks/get", {}],
        ["tasks/update", { inputResponses: yes }],
        ["tasks/cancel", {}],
      ] as const) {
        const theirs = await asTasksClient(outsiderToken, method, { taskId, ...params });
        const nobody = await asTasksClient(outsiderToken, method, { taskId: unknown, ...params });
        expect(theirs.result, method).toBeUndefined();
        expect(theirs.error, method).toEqual(nobody.error);
        expect(theirs.error, method).toMatchObject({ code: -32602, message: TASK_NOT_FOUND });
      }

      // Nothing happened to the run or the row: still waiting for the starter, nothing read.
      expect(await runStatus(taskId)).not.toBe(TERMINATED);
      expect(await rowOf(taskId)).toMatchObject({ status: "awaiting_input", months_read: 0, reason: null });
      expect((await getTask(taskId, starter.token)).result.status).toBe("input_required");

      // The starter can still cancel it, which shows the refusals above were about who asked.
      expect((await asTasksClient(starter.token, "tasks/cancel", { taskId })).error).toBeUndefined();
      expect(await runStatus(taskId)).toBe(TERMINATED);
    } finally {
      await watcher.dispose();
    }
  });

  it("terminates a run that is reading months: it stops, and nothing more is written", { timeout: 90_000 }, async () => {
    const starter = await joinAsMember("task-cancel-midway");
    const watcher = await introspectWorkflow(env.SALES_REPORTS);
    try {
      const created = await asTasksClient(starter.token, "tools/call", { name: "generate_sales_report", arguments: { year: 2026 } });
      const taskId: string = created.result.taskId;
      const [run] = await watcher.get();
      // Let it read its first month, then cancel while it is working.
      await run.waitForStepResult({ name: "read 2026-01" });
      expect((await getTask(taskId, starter.token)).result.status).toBe("working");

      const cancel = await asTasksClient(starter.token, "tasks/cancel", { taskId });
      expect(cancel.error).toBeUndefined();
      expect(await runStatus(taskId)).toBe(TERMINATED);

      const atCancel = await rowOf(taskId);
      expect(atCancel).toMatchObject({ status: "cancelled", reason: expect.stringContaining("You cancelled this report") });
      expect(atCancel?.months_read).toBeLessThan(12);

      // A few seconds later nothing has moved: no more months, no saved report.
      await new Promise((r) => setTimeout(r, 3_000));
      expect(await rowOf(taskId)).toEqual(atCancel);
      expect(await runStatus(taskId)).toBe(TERMINATED);
      const ended = await getTask(taskId, starter.token);
      expect(ended.result).toMatchObject({ status: "cancelled" });
      expect(ended.result.result).toBeUndefined();
    } finally {
      await watcher.dispose();
    }
  });
});
