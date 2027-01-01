// start_sales_report and get_report_status (step 13, instruction 4): starting a
// report returns its id at once and the Workflow builds it in the background;
// the status shows the step, errors with what to do next, and the summary;
// only the starter and the company's admins see a report.
import { introspectWorkflow } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { MAX_RUNNING_REPORTS } from "../src/report-tools";
import { seedSales } from "./fixture";
import { callOnce, callTool, companyOf, connect, mcp, signUp } from "./oauth";
import { asOwnerFor } from "./test-env";

let orgId = "";
let adminId = "";
let adminToken = "";
let memberId = "";
let memberToken = "";
let otherMemberToken = "";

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
  const admin = await signUp("report-admin");
  adminId = admin.userId;
  orgId = await companyOf(adminId);
  await seedSales(orgId);
  adminToken = await connect(admin.cookie);
  const member = await joinAsMember("report-member");
  memberId = member.userId;
  memberToken = member.token;
  otherMemberToken = (await joinAsMember("report-other-member")).token;
});

/** Records a report straight in Neon, in a given state. */
async function seedReport(s: { createdBy: string; status?: string; monthsRead?: number; reason?: string | null; ageSeconds?: number }) {
  const reportId = crypto.randomUUID();
  await asOwnerFor(orgId, (client) =>
    client.query(
      `insert into sales_reports (org_id, report_id, created_by, year, from_month, status, months_read, reason, created_at)
       values ($1, $2, $3, 2026, '2026-01-01', $4, $5, $6, now() - make_interval(secs => $7))`,
      [orgId, reportId, s.createdBy, s.status ?? "running", s.monthsRead ?? 0, s.reason ?? null, s.ageSeconds ?? 0],
    ),
  );
  return reportId;
}

const start = (args: Record<string, unknown> = {}, as = adminToken) => callTool(as, "start_sales_report", args);
const status = (args: Record<string, unknown> = {}, as = adminToken) => callTool(as, "get_report_status", args);

describe("start_sales_report", () => {
  // A whole run (12 months, then publish): under the full suite's load it can pass the 30-second default.
  it("answers at once with a report id, and the Workflow builds the report in the background", { timeout: 90_000 }, async () => {
    const watcher = await introspectWorkflow(env.SALES_REPORTS);
    try {
      const started = await start({ year: 2026 });
      expect(started.isError).toBeFalsy();
      const reportId: string = started.structuredContent.report_id;
      expect(started.structuredContent).toEqual({ report_id: reportId, year: 2026, period: "2026", months: 12, status: "running" });
      expect(started.content[0].text).toContain(`get_report_status with report_id ${reportId}`);

      // The run the tool created, with the tenant envelope and the report as its params.
      // It saves the report, then waits for an admin's decision.
      const [run] = await watcher.get();
      await run.waitForStepResult({ name: "save report" });

      const done = await status({ report_id: reportId });
      expect(done.isError).toBeFalsy();
      expect(done.structuredContent).toMatchObject({
        report_id: reportId,
        status: "awaiting_approval",
        finished: false,
        current_step: "wait for decision",
        months_read: 12,
        error: null,
        started_by_you: true,
        summary: { year: 2026, revenue: 4000, orders: 3, units: 19 },
      });
      const text = done.content[0].text;
      expect(text).toContain("ready and waiting for an admin's approval");
      expect(text).toContain("Revenue 4,000.00 from 3 order(s)");
      expect(text).toContain("Best month: 2026-01 (2,800.00)");
      expect(text).toContain("Top products: Green Tea 2,000.00, Crisps 1,500.00, Black Tea 500.00.");
      expect(text).toContain("approve_report");

      // The admin approves it through the tool; the waiting run wakes and publishes it.
      const approved = await callTool(adminToken, "approve_report", { report_id: reportId, decision: "approve" });
      expect(approved.isError).toBeFalsy();
      expect(approved.structuredContent).toEqual({ report_id: reportId, decision: "approve", sent: true });
      await run.waitForStatus("complete");
      expect((await status({ report_id: reportId })).structuredContent).toMatchObject({ status: "published", finished: true, current_step: null });
    } finally {
      await watcher.dispose();
    }
  });

  // A whole run too, so the same limit as the test above.
  it("reports on the current year when no year is given, and refuses a year that hasn't started", { timeout: 90_000 }, async () => {
    const watcher = await introspectWorkflow(env.SALES_REPORTS);
    try {
      const thisYear = new Date().getUTCFullYear();
      const started = await start({}, memberToken);
      expect(started.structuredContent.year).toBe(thisYear);
      await (await watcher.get())[0].waitForStepResult({ name: "save report" });
    } finally {
      await watcher.dispose();
    }
    const future = await start({ year: new Date().getUTCFullYear() + 1 });
    expect(future.isError).toBe(true);
    expect(future.content[0].text).toContain("hasn't started yet");
  });

  it(`refuses a person's ${MAX_RUNNING_REPORTS + 1}th running report, and records nothing`, async () => {
    const person = await joinAsMember("report-busy");
    for (let i = 0; i < MAX_RUNNING_REPORTS; i++) await seedReport({ createdBy: person.userId });
    const refused = await start({ year: 2026 }, person.token);
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toContain(`already have ${MAX_RUNNING_REPORTS} reports in progress`);
    const n = await asOwnerFor(orgId, async (client) =>
      (await client.query<{ n: number }>(`select count(*)::int as n from sales_reports where created_by = $1`, [person.userId])).rows[0].n,
    );
    expect(n).toBe(MAX_RUNNING_REPORTS);
  });

  it("takes no company or person: an extra argument is refused by its schema", async () => {
    const result = await start({ year: 2026, org_id: "org_someone_else" });
    expect(result.isError).toBe(true);
  });
});

describe("get_report_status", () => {
  it("shows a running report's step and progress, and what to do next", async () => {
    const reportId = await seedReport({ createdBy: memberId, monthsRead: 2 });
    const result = await status({ report_id: reportId }, memberToken);
    expect(result.structuredContent).toMatchObject({ status: "running", finished: false, current_step: "read 2026-03", months_read: 2, error: null });
    expect(result.content[0].text).toContain('2 of 12 months read, now on "read 2026-03"');
    expect(result.structuredContent.next_step).toContain("Check again");
  });

  it("shows a failed report's reason and says to start a new one", async () => {
    const reason = 'The report couldn\'t be finished: the step "read 2026-03" kept failing after 4 tries. Start a new report.';
    const reportId = await seedReport({ createdBy: memberId, status: "failed", monthsRead: 2, reason });
    const result = await status({ report_id: reportId }, memberToken);
    expect(result.structuredContent).toMatchObject({ status: "failed", finished: true, current_step: null, error: reason });
    expect(result.structuredContent.next_step).toContain("start_sales_report");
  });

  it("shows the caller's latest report when no id is given", async () => {
    const person = await joinAsMember("report-latest");
    await seedReport({ createdBy: person.userId, ageSeconds: 60 });
    const latest = await seedReport({ createdBy: person.userId, status: "refused", reason: "stopped for a test" });
    expect((await status({}, person.token)).structuredContent.report_id).toBe(latest);
  });

  it("says when someone has no report yet", async () => {
    const person = await joinAsMember("report-none");
    const result = await status({}, person.token);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("haven't started a sales report yet");
  });

  it("lets an admin see a member's report, but not another member", async () => {
    const reportId = await seedReport({ createdBy: memberId, monthsRead: 5 });
    const asAdmin = await status({ report_id: reportId }, adminToken);
    expect(asAdmin.structuredContent).toMatchObject({ report_id: reportId, started_by_you: false });

    const asOther = await status({ report_id: reportId }, otherMemberToken);
    const unknown = await status({ report_id: crypto.randomUUID() }, otherMemberToken);
    expect(asOther.isError).toBe(true);
    // Exactly the answer for an id that doesn't exist, apart from the id itself.
    expect(asOther.content[0].text.replace(reportId, "<id>")).toBe(unknown.content[0].text.replace(/[0-9a-f-]{36}/, "<id>"));
  });

  it("an admin's 'latest' is their own report, not the latest in the company", async () => {
    const secondAdmin = await joinAsMember("report-second-admin");
    await env.DB.prepare(`update "member" set "role" = 'admin' where "userId" = ?`).bind(secondAdmin.userId).run();
    await seedReport({ createdBy: memberId });
    const result = await status({}, secondAdmin.token);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("haven't started a sales report yet");
  });

  it("finds another company's report like an unknown id, even for an admin", async () => {
    const outsider = await signUp("report-outsider");
    const outsiderToken = await connect(outsider.cookie);
    const reportId = await seedReport({ createdBy: adminId, monthsRead: 3 });
    const result = await status({ report_id: reportId }, outsiderToken);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain(`No report ${reportId} that you can see`);
    expect(result.content[0].text).not.toContain(orgId);
  });

  it("says the run stopped when the report says running but its run errored", async () => {
    const reportId = await seedReport({ createdBy: adminId });
    // A run whose params are not a report's: it ends with an error without touching the row.
    // The status is read before the watcher is disposed: disposing clears the run's local state.
    const watcher = await introspectWorkflow(env.SALES_REPORTS);
    let result;
    try {
      await env.SALES_REPORTS.create({ id: reportId, params: { reportId } });
      await (await watcher.get())[0].waitForStatus("errored");
      result = await status({ report_id: reportId });
    } finally {
      await watcher.dispose();
    }
    expect(result.structuredContent.status).toBe("running");
    expect(result.structuredContent.current_step).toBeNull();
    expect(result.structuredContent.error).toContain("stopped with an error");
    expect(result.structuredContent.next_step).toContain("Start a new report");
  });

  it("refuses an id that isn't a report id, before reading anything", async () => {
    const result = await status({ report_id: "not-an-id" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("A report_id looks like");
  });
});

describe("the report tools' annotations", () => {
  it("marks get_report_status read-only and start_sales_report as a write that adds, not destroys", async () => {
    const listed = (await (await mcp(adminToken, "tools/list", {})).json()) as {
      result: { tools: { name: string; annotations?: Record<string, boolean> }[] };
    };
    const find = (name: string) => listed.result.tools.find((t) => t.name === name)?.annotations;
    expect(find("get_report_status")).toMatchObject({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    expect(find("start_sales_report")).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
    expect(find("approve_report")).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false });
  });
});

describe("approve_report", () => {
  const approve = (reportId: string, as = adminToken, decision = "approve") => callTool(as, "approve_report", { report_id: reportId, decision });

  it("refuses a member who isn't an admin, and sends nothing", async () => {
    const reportId = await seedReport({ createdBy: memberId, status: "running" });
    const result = await approve(reportId, memberToken);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("403 Forbidden: only company admins can approve or reject sales reports");
  });

  it("refuses a report that is still being built", async () => {
    const reportId = await seedReport({ createdBy: memberId, monthsRead: 4 });
    const result = await approve(reportId);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("still being built");
  });

  it("refuses a report that is already decided or stopped, and changes nothing", async () => {
    const reportId = await seedReport({ createdBy: memberId, status: "expired", reason: "No admin decided in time." });
    const result = await approve(reportId, adminToken, "reject");
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("already expired");
    expect((await status({ report_id: reportId })).structuredContent.status).toBe("expired");
  });

  it("finds another company's report like an unknown id, for an admin of another company", async () => {
    const outsider = await signUp("approve-outsider");
    const outsiderToken = await connect(outsider.cookie);
    const reportId = await seedReport({ createdBy: memberId, status: "running" });
    const result = await approve(reportId, outsiderToken);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain(`No report ${reportId} that you can see`);
  });

  it("says so when the report's run isn't waiting any more", async () => {
    // A report row that says it waits, with no run behind it (as after Cloudflare forgot an old run).
    const reportId = crypto.randomUUID();
    await asOwnerFor(orgId, (client) =>
      client.query(
        `insert into sales_reports (org_id, report_id, created_by, year, from_month, status, months_read, summary) values ($1, $2, $3, 2026, '2026-01-01', 'awaiting_approval', 12, $4::jsonb)`,
        [orgId, reportId, memberId, JSON.stringify({ year: 2026, revenue: 0, orders: 0, units: 0, months: [], topProducts: [], topCustomers: [], productsSold: 0, customersWhoBought: 0 })],
      ),
    );
    // It asks first (step 16): one call alone decides nothing.
    const asked = await callOnce(adminToken, "approve_report", { report_id: reportId, decision: "approve" });
    expect(asked.content[0].text).toContain("The decision can't be changed afterwards");
    const result = await approve(reportId);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("isn't waiting any more");
  });

  // A whole run (12 months) plus a 10-second retry delay: longer than the 30-second default.
  it("does not publish when the approver is demoted between approval and publish", { timeout: 90_000 }, async () => {
    // A second admin approves a member's report, then loses the admin role before the publish step runs.
    const starter = await joinAsMember("approve-starter");
    const approver = await joinAsMember("approve-demoted");
    await env.DB.prepare(`update "member" set "role" = 'admin' where "userId" = ?`).bind(approver.userId).run();
    const watcher = await introspectWorkflow(env.SALES_REPORTS);
    try {
      // The publish step's first try fails, so it runs again 10 seconds later: after the demotion.
      await watcher.modifyAll(async (m) => {
        await m.mockStepError({ name: "publish" }, new Error("Neon timeout"), 1);
      });
      const started = await start({ year: 2026 }, starter.token);
      const reportId: string = started.structuredContent.report_id;
      const [run] = await watcher.get();
      await run.waitForStepResult({ name: "save report" });

      const approved = await approve(reportId, approver.token);
      expect(approved.isError).toBeFalsy();
      await env.DB.prepare(`update "member" set "role" = 'member' where "userId" = ?`).bind(approver.userId).run();

      await run.waitForStatus("complete");
      const after = await status({ report_id: reportId }, starter.token);
      expect(after.structuredContent).toMatchObject({ status: "refused", finished: true });
      expect(after.structuredContent.error).toContain("no longer an admin of the company, so it was not published");
    } finally {
      await watcher.dispose();
    }
  });
});
