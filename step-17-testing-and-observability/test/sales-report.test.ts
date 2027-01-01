// The sales report Workflow (step 13, instruction 3): the year read month by
// month, the summary saved in sales_reports, every step safe to repeat, a
// retried step, a step that keeps failing, and authority re-checked at run time.
//
// Each test records a report row as start_sales_report will (instruction 4),
// starts a real run of the Workflow with env.SALES_REPORTS.create(), and
// watches it with introspectWorkflowInstance from cloudflare:test, which can
// also make a step fail on purpose (mockStepError) and skip retry delays.
import { introspectWorkflowInstance } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { CONFIRM_EVENT, DECISION_EVENT, lastMonthOf, type MonthTotals, mergeMonths, monthAt, periodText, readStepName } from "../src/report-shapes";
import { DECIDER_NOT_ADMIN, STARTER_GONE, STARTER_GONE_BEFORE_PUBLISH, STARTER_GONE_WHILE_WAITING, WRONG_ANSWERER } from "../src/sales-report-workflow";
import { seedSales } from "./fixture";
import { companyOf, signUp } from "./oauth";
import { asDedicatedOwnerFor, asOwnerFor } from "./test-env";

type Owner = typeof asOwnerFor;

interface Company {
  orgId: string;
  userId: string;
  owner: Owner;
}

interface ReportRow {
  status: string;
  months_read: number;
  summary: Record<string, unknown> | null;
  reason: string | null;
  decided_by: string | null;
}

async function newCompany(name: string, where: "shared" | "dedicated" = "shared"): Promise<Company> {
  const user = await signUp(name);
  const orgId = await companyOf(user.userId);
  if (where === "dedicated") {
    await env.DB.prepare(`insert into "tenants" ("org_id", "tier", "database_binding") values (?, 'enterprise', 'HYPERDRIVE_ACME')`).bind(orgId).run();
  }
  await seedSales(orgId, where);
  return { orgId, userId: user.userId, owner: where === "shared" ? asOwnerFor : asDedicatedOwnerFor };
}

/** Records a running report, as start_sales_report will. */
async function recordReport(company: Company, year = 2026, createdBy = company.userId): Promise<string> {
  const reportId = crypto.randomUUID();
  await company.owner(company.orgId, (client) =>
    client.query(`insert into sales_reports (org_id, report_id, created_by, year, from_month) values ($1, $2, $3, $4, make_date($4, 1, 1))`, [company.orgId, reportId, createdBy, year]),
  );
  return reportId;
}

async function reportOf(company: Company, reportId: string): Promise<ReportRow> {
  let row: ReportRow | undefined;
  await company.owner(company.orgId, async (client) => {
    row = (await client.query<ReportRow>(`select status, months_read, summary, reason, decided_by from sales_reports where report_id = $1`, [reportId])).rows[0];
  });
  return row!;
}

const paramsFor = (company: Company, reportId: string, year = 2026, userId = company.userId) => ({
  envelope: { orgId: company.orgId, userId, requestId: `req_${reportId}` },
  reportId,
  year,
});

/**
 * Starts a run and waits for it to end. `prepare` can change the run first
 * (make a step fail, skip retry delays); `during` runs while it is going.
 * `decision` is the event the run gets while it waits: by default the
 * starter (an admin of their own company) approves; "timeout" makes the wait
 * time out at once, as if 3 days passed.
 */
async function runReport(
  company: Company,
  reportId: string,
  options: {
    params?: unknown;
    prepare?: Parameters<Awaited<ReturnType<typeof introspectWorkflowInstance>>["modify"]>[0];
    during?: (instance: Awaited<ReturnType<typeof introspectWorkflowInstance>>) => Promise<void>;
    expect?: "complete" | "errored";
    instanceId?: string;
    decision?: Record<string, unknown> | "timeout";
  } = {},
) {
  const instanceId = options.instanceId ?? reportId;
  const instance = await introspectWorkflowInstance(env.SALES_REPORTS, instanceId);
  try {
    const decision = options.decision ?? { decidedBy: company.userId, decision: "approve", requestId: `req_decide_${reportId}` };
    await instance.modify(async (m) => {
      if (decision === "timeout") await m.forceEventTimeout({ name: "wait for decision" });
      else await m.mockEvent({ type: DECISION_EVENT, payload: decision });
    });
    if (options.prepare) await instance.modify(options.prepare);
    await env.SALES_REPORTS.create({ id: instanceId, params: options.params ?? paramsFor(company, reportId) });
    if (options.during) await options.during(instance);
    await instance.waitForStatus(options.expect ?? "complete");
    return options.expect === "errored" ? null : ((await instance.getOutput()) as { reportId: string; status: string });
  } finally {
    await instance.dispose();
  }
}

// The fixture's sales (test/fixture.ts), worked out by hand:
//   January:  order 1 (Shop A) 2300, order 2 (Shop B) 500  → 2800, 2 orders, 13 units
//   February: order 3 (Shop A) 1200                        → 1200, 1 order,  6 units
//   Green Tea 3 units 2000, Crisps 15 units 1500, Black Tea 1 unit 500. Shop A 2 orders 3500, Shop B 1 order 500.
const EXPECTED = {
  year: 2026,
  revenue: 4000,
  orders: 3,
  units: 19,
  productsSold: 3,
  customersWhoBought: 2,
  topProducts: [
    { productId: 1, name: "Green Tea", units: 3, revenue: 2000 },
    { productId: 3, name: "Crisps", units: 15, revenue: 1500 },
    { productId: 2, name: "Black Tea", units: 1, revenue: 500 },
  ],
  topCustomers: [
    { customerId: 1, name: "Shop A", orders: 2, revenue: 3500 },
    { customerId: 2, name: "Shop B", orders: 1, revenue: 500 },
  ],
};

describe("mergeMonths: twelve months into one year", () => {
  const month = (label: string, revenueCents: number, products: MonthTotals["products"], customers: MonthTotals["customers"]): MonthTotals => ({
    month: label, revenueCents, orders: customers.reduce((n, c) => n + c.orders, 0), units: products.reduce((n, p) => n + p.units, 0), products, customers,
  });

  it("adds products and customers across months, in cents, so amounts stay exact", () => {
    const merged = mergeMonths(2026, [
      month("2026-01", 30, [{ productId: 7, units: 1, revenueCents: 10 }, { productId: 8, units: 1, revenueCents: 20 }], [{ customerId: 1, orders: 1, revenueCents: 30 }]),
      month("2026-02", 20, [{ productId: 7, units: 2, revenueCents: 20 }], [{ customerId: 1, orders: 1, revenueCents: 20 }]),
    ]);
    // 0.10 + 0.20 + 0.20 in floating point would not be exactly 0.5.
    expect(merged.revenue).toBe(0.5);
    expect(merged.topProducts).toEqual([{ productId: 7, units: 3, revenueCents: 30 }, { productId: 8, units: 1, revenueCents: 20 }]);
    expect(merged.topCustomers).toEqual([{ customerId: 1, orders: 2, revenueCents: 50 }]);
  });

  it("orders ties by id and keeps five, so the same months always give the same summary", () => {
    const products = [9, 3, 7, 1, 5, 2].map((id) => ({ productId: id, units: 1, revenueCents: 100 }));
    const a = mergeMonths(2026, [month("2026-01", 600, products, [])]);
    const b = mergeMonths(2026, [month("2026-01", 600, [...products].reverse(), [])]);
    expect(a.topProducts.map((p) => p.productId)).toEqual([1, 2, 3, 5, 7]);
    expect(b).toEqual(a);
  });

  it("names its steps from the year and month only", () => {
    expect(readStepName(2026, 3)).toBe("read 2026-03");
    expect(readStepName(2026, 12)).toBe("read 2026-12");
  });
});

describe("the sales report Workflow", () => {
  let shop: Company;
  let enterprise: Company;

  beforeAll(async () => {
    shop = await newCompany("report-shop");
    enterprise = await newCompany("report-enterprise", "dedicated");
  });

  it("reads the year month by month and saves the summary in the report's row", async () => {
    const reportId = await recordReport(shop);
    const output = await runReport(shop, reportId);
    expect(output).toEqual({ reportId, status: "published" });

    const row = await reportOf(shop, reportId);
    expect(row.status).toBe("published");
    expect(row.months_read).toBe(12);
    expect(row.reason).toBeNull();
    expect(row.summary).toMatchObject(EXPECTED);
    const months = row.summary!.months as { month: string; revenue: number; orders: number; units: number }[];
    expect(months).toHaveLength(12);
    expect(months[0]).toEqual({ month: "2026-01", revenue: 2800, orders: 2, units: 13 });
    expect(months[1]).toEqual({ month: "2026-02", revenue: 1200, orders: 1, units: 6 });
    expect(months.slice(2).every((m) => m.revenue === 0 && m.orders === 0)).toBe(true);
  });

  it("reads an enterprise company's own database through the tenant router", async () => {
    const reportId = await recordReport(enterprise);
    await runReport(enterprise, reportId);
    const row = await reportOf(enterprise, reportId);
    expect(row.status).toBe("published");
    expect(row.summary).toMatchObject(EXPECTED);
  });

  // Whole runs (12 months): under the full suite's load they can pass the 30-second default.
  it("counts only its own company: another company's sales never enter the totals", { timeout: 90_000 }, async () => {
    // The demo company from the migrations and every other test company have sales in 2026 too.
    const reportId = await recordReport(shop);
    await runReport(shop, reportId);
    expect((await reportOf(shop, reportId)).summary).toMatchObject({ revenue: 4000, orders: 3 });
  });

  it("a year with no sales gives an empty, but finished, report", { timeout: 90_000 }, async () => {
    const reportId = await recordReport(shop, 2019);
    await runReport(shop, reportId, { params: paramsFor(shop, reportId, 2019) });
    const row = await reportOf(shop, reportId);
    expect(row.status).toBe("published");
    expect(row.summary).toMatchObject({ revenue: 0, orders: 0, topProducts: [], topCustomers: [] });
  });

  // One or two whole runs, with a retry delay: longer than the 30-second default.
  it("retries a step that fails once and still saves exactly one report", { timeout: 90_000 }, async () => {
    const reportId = await recordReport(shop);
    await runReport(shop, reportId, {
      prepare: async (m) => {
        await m.disableRetryDelays();
        await m.mockStepError({ name: readStepName(2026, 3) }, new Error("Neon timeout"), 1);
      },
    });
    const row = await reportOf(shop, reportId);
    expect(row.status).toBe("published");
    expect(row.summary).toMatchObject(EXPECTED);
    let rows = 0;
    await shop.owner(shop.orgId, async (client) => {
      rows = (await client.query(`select 1 from sales_reports where report_id = $1`, [reportId])).rowCount ?? 0;
    });
    expect(rows).toBe(1);
  });

  it("records a step that keeps failing as failed, with which step and what to do next", async () => {
    const reportId = await recordReport(shop);
    const output = await runReport(shop, reportId, {
      prepare: async (m) => {
        await m.disableRetryDelays();
        await m.mockStepError({ name: readStepName(2026, 3) }, new Error("Neon timeout"));
      },
    });
    expect(output?.status).toBe("failed");
    const row = await reportOf(shop, reportId);
    expect(row.status).toBe("failed");
    expect(row.reason).toContain('"read 2026-03"');
    expect(row.reason).toContain("Start a new report");
    // Two months were read before it stopped; no summary was saved.
    expect(row.months_read).toBe(2);
    expect(row.summary).toBeNull();
  });

  // One or two whole runs, with a retry delay: longer than the 30-second default.
  it("a second run for a report that is already saved changes nothing", { timeout: 90_000 }, async () => {
    const reportId = await recordReport(shop);
    await runReport(shop, reportId);
    const before = await reportOf(shop, reportId);
    // A different instance with the same params, as if the work were started twice.
    const output = await runReport(shop, reportId, { instanceId: `again-${reportId}` });
    expect(output?.status).toBe("refused");
    expect(await reportOf(shop, reportId)).toEqual(before);
  });

  it("refuses a report whose starter was removed before it began, and reads nothing", async () => {
    const member = await newCompany("report-removed");
    const reportId = await recordReport(member);
    await env.DB.prepare(`delete from "member" where "userId" = ? and "organizationId" = ?`).bind(member.userId, member.orgId).run();
    const output = await runReport(member, reportId);
    expect(output?.status).toBe("refused");
    const row = await reportOf(member, reportId);
    expect(row).toMatchObject({ status: "refused", reason: STARTER_GONE, months_read: 0, summary: null });
  });

  it("stops part-way when the starter is removed during the run, and saves no summary", async () => {
    const member = await newCompany("report-removed-midway");
    const reportId = await recordReport(member);
    const output = await runReport(member, reportId, {
      // February fails once, so its retry waits 10 seconds: time to remove the starter.
      prepare: async (m) => {
        await m.mockStepError({ name: readStepName(2026, 2) }, new Error("Neon timeout"), 1);
      },
      during: async (instance) => {
        await instance.waitForStepResult({ name: readStepName(2026, 1) });
        await env.DB.prepare(`delete from "member" where "userId" = ? and "organizationId" = ?`).bind(member.userId, member.orgId).run();
      },
    });
    expect(output?.status).toBe("refused");
    const row = await reportOf(member, reportId);
    expect(row).toMatchObject({ status: "refused", reason: STARTER_GONE, months_read: 1, summary: null });
  });

  it("does nothing for a report that belongs to someone else", async () => {
    const other = await signUp("report-intruder");
    const reportId = await recordReport(shop);
    // An envelope naming another person: the report isn't theirs, so nothing is read or written.
    const output = await runReport(shop, reportId, { params: paramsFor(shop, reportId, 2026, other.userId), instanceId: `intruder-${reportId}` });
    expect(output?.status).toBe("refused");
    expect(await reportOf(shop, reportId)).toMatchObject({ status: "running", months_read: 0, summary: null, reason: null });
  });

  it("does nothing for a report id that isn't in the envelope's company", async () => {
    const reportId = await recordReport(shop);
    // The shop's report id, but the enterprise company's envelope.
    const output = await runReport(enterprise, reportId, { instanceId: `wrong-company-${reportId}` });
    expect(output?.status).toBe("refused");
    expect(await reportOf(shop, reportId)).toMatchObject({ status: "running", months_read: 0 });
  });

  it("ends with an error, and writes nothing, when the params are not a report's", async () => {
    const reportId = await recordReport(shop);
    await runReport(shop, reportId, { params: { reportId, year: "2026" }, expect: "errored" });
    expect(await reportOf(shop, reportId)).toMatchObject({ status: "running", months_read: 0 });
  });
});

describe("the sales report Workflow: waiting for a decision and publishing", () => {
  let company: Company;
  /** A second admin and a plain member in the same company. */
  let otherAdmin = "";
  let member = "";

  /** Puts a newly signed-up person into the company with a role. */
  async function join(name: string, role: "admin" | "member") {
    const person = await signUp(name);
    await env.DB.prepare(`delete from "member" where "userId" = ?`).bind(person.userId).run();
    await env.DB.prepare(`insert into "member" ("id", "organizationId", "userId", "role", "createdAt") values (?, ?, ?, ?, ?)`)
      .bind(crypto.randomUUID(), company.orgId, person.userId, role, Date.now())
      .run();
    return person.userId;
  }

  const setRole = (userId: string, role: "admin" | "member") =>
    env.DB.prepare(`update "member" set "role" = ? where "userId" = ? and "organizationId" = ?`).bind(role, userId, company.orgId).run();
  const decisionBy = (decidedBy: string, decision: "approve" | "reject" = "approve") => ({ decidedBy, decision, requestId: `req_${crypto.randomUUID()}` });

  beforeAll(async () => {
    company = await newCompany("report-decisions");
    otherAdmin = await join("report-other-admin", "admin");
    member = await join("report-plain-member", "member");
  });

  it("publishes when an admin approves, and records who decided", async () => {
    const reportId = await recordReport(company);
    const output = await runReport(company, reportId, { decision: decisionBy(otherAdmin) });
    expect(output?.status).toBe("published");
    expect(await reportOf(company, reportId)).toMatchObject({ status: "published", decided_by: otherAdmin, reason: null });
  });

  it("lets an admin approve their own report", async () => {
    const reportId = await recordReport(company);
    await runReport(company, reportId, { decision: decisionBy(company.userId) });
    expect(await reportOf(company, reportId)).toMatchObject({ status: "published", decided_by: company.userId });
  });

  it("ends as rejected when an admin rejects, keeping the summary", async () => {
    const reportId = await recordReport(company);
    const output = await runReport(company, reportId, { decision: decisionBy(otherAdmin, "reject") });
    expect(output?.status).toBe("rejected");
    const row = await reportOf(company, reportId);
    expect(row).toMatchObject({ status: "rejected", decided_by: otherAdmin });
    expect(row.summary).toMatchObject({ revenue: 4000 });
  });

  it("expires when no decision comes in time, and says what to do", async () => {
    const reportId = await recordReport(company);
    const output = await runReport(company, reportId, { decision: "timeout" });
    expect(output?.status).toBe("expired");
    const row = await reportOf(company, reportId);
    expect(row.status).toBe("expired");
    expect(row.reason).toContain("within 3 days");
    expect(row.decided_by).toBeNull();
  });

  it("refuses to publish when the decision comes from someone who isn't an admin", async () => {
    const reportId = await recordReport(company);
    const output = await runReport(company, reportId, { decision: decisionBy(member) });
    expect(output?.status).toBe("refused");
    expect(await reportOf(company, reportId)).toMatchObject({ status: "refused", reason: DECIDER_NOT_ADMIN, decided_by: null });
  });

  it("refuses a decision event that isn't valid", async () => {
    const reportId = await recordReport(company);
    const output = await runReport(company, reportId, { decision: { decidedBy: otherAdmin, decision: "maybe" } });
    expect(output?.status).toBe("refused");
    expect((await reportOf(company, reportId)).status).toBe("refused");
  });

  // A whole run (12 months) plus a 10-second retry delay: longer than the 30-second default.
  it("does not publish when the approver is demoted between approval and publish", { timeout: 90_000 }, async () => {
    const approver = await join("report-demoted-admin", "admin");
    const reportId = await recordReport(company);
    const output = await runReport(company, reportId, {
      decision: decisionBy(approver),
      // The approval is in (the event), and the publish step's first try fails, so it is
      // tried again 10 seconds later: the approver is demoted in between.
      prepare: async (m) => {
        await m.mockStepError({ name: "publish" }, new Error("Neon timeout"), 1);
      },
      during: async (instance) => {
        await instance.waitForStepResult({ name: "save report" });
        await setRole(approver, "member");
      },
    });
    expect(output?.status).toBe("refused");
    expect(await reportOf(company, reportId)).toMatchObject({ status: "refused", reason: DECIDER_NOT_ADMIN, decided_by: null });
  });

  // A whole run (12 months) plus a 10-second retry delay: longer than the 30-second default.
  it("does not publish when the starter left the company before the publish step", { timeout: 90_000 }, async () => {
    const starter = await join("report-leaving-starter", "member");
    const reportId = await recordReport(company, 2026, starter);
    const output = await runReport(company, reportId, {
      params: paramsFor(company, reportId, 2026, starter),
      decision: decisionBy(otherAdmin),
      prepare: async (m) => {
        await m.mockStepError({ name: "publish" }, new Error("Neon timeout"), 1);
      },
      during: async (instance) => {
        await instance.waitForStepResult({ name: "save report" });
        await env.DB.prepare(`delete from "member" where "userId" = ?`).bind(starter).run();
      },
    });
    expect(output?.status).toBe("refused");
    expect(await reportOf(company, reportId)).toMatchObject({ status: "refused", reason: STARTER_GONE_BEFORE_PUBLISH, decided_by: null });
  });

  // A whole run (12 months) plus a 10-second retry delay: longer than the 30-second default.
  it("still lets an admin reject the report of someone who has left", { timeout: 90_000 }, async () => {
    const starter = await join("report-left-starter", "member");
    const reportId = await recordReport(company, 2026, starter);
    const output = await runReport(company, reportId, {
      params: paramsFor(company, reportId, 2026, starter),
      decision: decisionBy(otherAdmin, "reject"),
      prepare: async (m) => {
        await m.mockStepError({ name: "reject" }, new Error("Neon timeout"), 1);
      },
      during: async (instance) => {
        await instance.waitForStepResult({ name: "save report" });
        await env.DB.prepare(`delete from "member" where "userId" = ?`).bind(starter).run();
      },
    });
    expect(output?.status).toBe("rejected");
  });
});

// Step 14, instruction 4: a report over a range of months, and a report longer
// than a year that waits (step.waitForEvent) for its starter to confirm its size.
describe("the sales report Workflow: ranges and confirming a large report", () => {
  let company: Company;
  // 2025-03 to 2026-08: 18 months, more than a year, and the fixture's three orders fall inside it.
  const FROM = "2025-03";
  const MONTHS = 18;

  async function joinMember(name: string) {
    const person = await signUp(name);
    await env.DB.prepare(`delete from "member" where "userId" = ?`).bind(person.userId).run();
    await env.DB.prepare(`insert into "member" ("id", "organizationId", "userId", "role", "createdAt") values (?, ?, ?, 'member', ?)`)
      .bind(crypto.randomUUID(), company.orgId, person.userId, Date.now())
      .run();
    return person.userId;
  }

  /** Records a report over a range, as start_sales_report does from step 14. */
  async function recordRange(createdBy: string, from = FROM, months = MONTHS): Promise<string> {
    const reportId = crypto.randomUUID();
    await company.owner(company.orgId, (client) =>
      client.query(`insert into sales_reports (org_id, report_id, created_by, year, from_month, months_total) values ($1, $2, $3, $4, $5::date, $6)`, [
        company.orgId,
        reportId,
        createdBy,
        Number(from.slice(0, 4)),
        `${from}-01`,
        months,
      ]),
    );
    return reportId;
  }

  const rangeParams = (reportId: string, userId: string, extra: { from?: string; months?: number; confirmed?: boolean } = {}) => ({
    envelope: { orgId: company.orgId, userId, requestId: `req_${reportId}` },
    reportId,
    year: Number((extra.from ?? FROM).slice(0, 4)),
    from: extra.from ?? FROM,
    months: extra.months ?? MONTHS,
    ...(extra.confirmed === undefined ? {} : { confirmed: extra.confirmed }),
  });

  const answer = (answeredBy: string, decision: "confirm" | "decline", orgId = company.orgId) => ({ orgId, answeredBy, decision, requestId: `req_${crypto.randomUUID()}` });

  async function confirmation(reportId: string) {
    let row: { confirmed_by: string | null; months_total: number } | undefined;
    await company.owner(company.orgId, async (client) => {
      row = (await client.query(`select confirmed_by, months_total from sales_reports where report_id = $1`, [reportId])).rows[0];
    });
    return row!;
  }

  beforeAll(async () => {
    company = await newCompany("report-ranges");
  });

  it("names a range's months and its period", () => {
    expect(monthAt("2025-03", 0)).toEqual({ year: 2025, month: 3 });
    expect(monthAt("2025-03", 10)).toEqual({ year: 2026, month: 1 });
    expect(lastMonthOf("2025-03", 18)).toBe("2026-08");
    expect(periodText("2026-01", 12)).toBe("2026");
    expect(periodText("2025-03", 18)).toBe("2025-03 to 2026-08");
  });

  it("reads a short range month by month and saves its own length as the progress", { timeout: 90_000 }, async () => {
    const starter = await joinMember("range-short");
    const reportId = await recordRange(starter, "2026-01", 6);
    const output = await runReport(company, reportId, { params: rangeParams(reportId, starter, { from: "2026-01", months: 6 }), decision: "timeout" });
    expect(output?.status).toBe("expired");
    const row = await reportOf(company, reportId);
    expect(row.months_read).toBe(6);
    expect(row.summary).toMatchObject({ from: "2026-01", to: "2026-06", revenue: 4000, orders: 3 });
  });

  it("waits for its starter to confirm a report longer than a year, then reads every month", { timeout: 120_000 }, async () => {
    const starter = await joinMember("range-confirm");
    const reportId = await recordRange(starter);
    const output = await runReport(company, reportId, {
      params: rangeParams(reportId, starter),
      decision: "timeout",
      prepare: async (m) => {
        await m.mockEvent({ type: CONFIRM_EVENT, payload: answer(starter, "confirm") });
      },
      during: async (instance) => {
        // The question is asked before any month is read.
        await instance.waitForStepResult({ name: "ask for confirmation" });
      },
    });
    expect(output?.status).toBe("expired"); // no admin decided; the report itself was built
    const row = await reportOf(company, reportId);
    expect(row.months_read).toBe(MONTHS);
    expect(row.summary).toMatchObject({ from: FROM, to: "2026-08", revenue: 4000, orders: 3 });
    expect((await confirmation(reportId)).confirmed_by).toBe(starter);
  });

  it("cancels the report, reading nothing, when the starter declines", async () => {
    const starter = await joinMember("range-decline");
    const reportId = await recordRange(starter);
    const output = await runReport(company, reportId, {
      params: rangeParams(reportId, starter),
      prepare: async (m) => {
        await m.mockEvent({ type: CONFIRM_EVENT, payload: answer(starter, "decline") });
      },
    });
    expect(output?.status).toBe("cancelled");
    const row = await reportOf(company, reportId);
    expect(row).toMatchObject({ status: "cancelled", months_read: 0, summary: null });
    expect(row.reason).toContain("You chose not to run this 18-month report (2025-03 to 2026-08)");
  });

  it("cancels the report when the answer names someone other than its starter", async () => {
    const starter = await joinMember("range-starter");
    const someoneElse = await joinMember("range-someone-else");
    const reportId = await recordRange(starter);
    const output = await runReport(company, reportId, {
      params: rangeParams(reportId, starter),
      prepare: async (m) => {
        await m.mockEvent({ type: CONFIRM_EVENT, payload: answer(someoneElse, "confirm") });
      },
    });
    expect(output?.status).toBe("cancelled");
    expect(await reportOf(company, reportId)).toMatchObject({ status: "cancelled", reason: WRONG_ANSWERER, months_read: 0 });
  });

  it("cancels the report when the answer names another company", async () => {
    const starter = await joinMember("range-other-company");
    const reportId = await recordRange(starter);
    const output = await runReport(company, reportId, {
      params: rangeParams(reportId, starter),
      prepare: async (m) => {
        await m.mockEvent({ type: CONFIRM_EVENT, payload: answer(starter, "confirm", "org_somewhere_else") });
      },
    });
    expect(output?.status).toBe("cancelled");
    expect(await reportOf(company, reportId)).toMatchObject({ status: "cancelled", reason: WRONG_ANSWERER });
  });

  it("cancels the report with a clear reason when its starter was removed while it waited, even if their yes arrives", async () => {
    const starter = await joinMember("range-removed");
    const reportId = await recordRange(starter);
    const output = await runReport(company, reportId, {
      params: rangeParams(reportId, starter),
      during: async (instance) => {
        await instance.waitForStepResult({ name: "ask for confirmation" });
        // Removed while the report waits; then their earlier "yes" reaches the run.
        await env.DB.prepare(`delete from "member" where "userId" = ?`).bind(starter).run();
        await (await env.SALES_REPORTS.get(reportId)).sendEvent({ type: CONFIRM_EVENT, payload: answer(starter, "confirm") });
      },
    });
    expect(output?.status).toBe("cancelled");
    expect(await reportOf(company, reportId)).toMatchObject({ status: "cancelled", reason: STARTER_GONE_WHILE_WAITING, months_read: 0, summary: null });
  });

  it("expires when no one answers in time, and is cancelled instead if the starter was removed meanwhile", async () => {
    const waiting = await joinMember("range-unanswered");
    const unanswered = await recordRange(waiting);
    const expired = await runReport(company, unanswered, {
      params: rangeParams(unanswered, waiting),
      prepare: async (m) => {
        await m.forceEventTimeout({ name: "wait for confirmation" });
      },
    });
    expect(expired?.status).toBe("expired");
    expect((await reportOf(company, unanswered)).reason).toContain("No one confirmed this report's size");

    const removed = await joinMember("range-removed-unanswered");
    const gone = await recordRange(removed);
    const cancelled = await runReport(company, gone, {
      params: rangeParams(gone, removed),
      during: async (instance) => {
        await instance.waitForStepResult({ name: "ask for confirmation" });
        await env.DB.prepare(`delete from "member" where "userId" = ?`).bind(removed).run();
      },
      prepare: async (m) => {
        await m.forceEventTimeout({ name: "wait for confirmation" });
      },
    });
    expect(cancelled?.status).toBe("cancelled");
    expect((await reportOf(company, gone)).reason).toBe(STARTER_GONE_WHILE_WAITING);
  });

  it("doesn't ask again when the starter already confirmed with the two-call fallback", { timeout: 120_000 }, async () => {
    const starter = await joinMember("range-preconfirmed");
    const reportId = await recordRange(starter);
    const output = await runReport(company, reportId, { params: rangeParams(reportId, starter, { confirmed: true }), decision: "timeout" });
    expect(output?.status).toBe("expired");
    expect((await reportOf(company, reportId)).months_read).toBe(MONTHS);
    expect((await confirmation(reportId)).confirmed_by).toBeNull();
  });
});
