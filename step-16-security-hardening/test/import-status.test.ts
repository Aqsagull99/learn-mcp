// get_import_status (step 12, instruction 6): progress, failed rows with
// reasons, whether the import is finished, a summary when many rows failed,
// and only the caller's own imports.
//
// The imports are recorded straight in Neon here, in the states the consumers
// leave them in; test/import-consumer.test.ts tests the consumers themselves.
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { seedSales } from "./fixture";
import { callTool, companyOf, connect, mcp, signUp } from "./oauth";
import { asOwnerFor } from "./test-env";

let orgId = "";
let userId = "";
let token = "";

beforeAll(async () => {
  const admin = await signUp("status-admin");
  userId = admin.userId;
  orgId = await companyOf(userId);
  await seedSales(orgId);
  token = await connect(admin.cookie);
});

interface Seeded {
  createdBy?: string;
  totalRows: number;
  status?: "queued" | "refused";
  reason?: string;
  /** Row numbers imported (as order 1) and failed, with the failure's reason. */
  imported?: number[];
  failed?: [number, string][];
  /** Seconds ago it started, so "latest" has an order. */
  age?: number;
}

/** Records an import and its outcomes as the consumers would leave them. */
async function seedImport(s: Seeded): Promise<string> {
  const importId = crypto.randomUUID();
  await asOwnerFor(orgId, async (client) => {
    await client.query(
      `insert into imports (org_id, import_id, created_by, total_rows, total_orders, status, refused_reason, created_at)
       values ($1, $2, $3, $4, 1, $5, $6, now() - make_interval(secs => $7))`,
      [orgId, importId, s.createdBy ?? userId, s.totalRows, s.status ?? "queued", s.reason ?? null, s.age ?? 0],
    );
    for (const row of s.imported ?? []) {
      await client.query(`insert into import_rows (org_id, import_id, row_no, order_ref, outcome, order_id) values ($1, $2, $3, 'A', 'imported', 1)`, [
        orgId, importId, row,
      ]);
    }
    for (const [row, reason] of s.failed ?? []) {
      await client.query(`insert into import_rows (org_id, import_id, row_no, order_ref, outcome, reason) values ($1, $2, $3, 'B', 'failed', $4)`, [
        orgId, importId, row, `row ${row}: ${reason}`,
      ]);
    }
  });
  return importId;
}

const status = (args: Record<string, unknown> = {}, as = token) => callTool(as, "get_import_status", args);

describe("get_import_status", () => {
  it("says a new person has no imports yet", async () => {
    const other = await signUp("status-nobody");
    const result = await status({}, await connect(other.cookie));
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("haven't started any order import");
  });

  it("reports a finished import, with every failed row and its reason", async () => {
    const importId = await seedImport({ totalRows: 3, imported: [2, 3], failed: [[4, "no customer called 'Nobody' in your company."]], age: 300 });
    const result = await status({ import_id: importId });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      import_id: importId,
      state: "finished",
      finished: true,
      rows_total: 3,
      rows_imported: 2,
      rows_failed: 1,
      rows_pending: 0,
      orders_imported: 1,
      refused_reason: null,
      failures: [{ row: 4, reason: "row 4: no customer called 'Nobody' in your company." }],
      failure_summary: [],
    });
    expect(result.content[0].text).toContain("is finished");
    expect(result.content[0].text).toContain("row 4: no customer called 'Nobody'");
  });

  it("reports a running import, with the rows still to go", async () => {
    const importId = await seedImport({ totalRows: 5, imported: [2], age: 200 });
    const result = await status({ import_id: importId });
    expect(result.structuredContent).toMatchObject({ state: "running", finished: false, rows_pending: 4 });
    expect(result.content[0].text).toContain("still running");
  });

  it("reports a refused import as stopped, with the reason, and finished", async () => {
    const reason = "Stopped: the person who started this import is no longer a company admin.";
    const importId = await seedImport({ totalRows: 4, status: "refused", reason, imported: [2], age: 100 });
    const result = await status({ import_id: importId });
    expect(result.structuredContent).toMatchObject({ state: "refused", finished: true, refused_reason: reason, rows_imported: 1, rows_pending: 3 });
    expect(result.content[0].text).toContain("was stopped");
  });

  it("summarizes many failures by reason instead of listing them all", async () => {
    const failed: [number, string][] = [
      ...Array.from({ length: 25 }, (_, i): [number, string] => [i + 2, "no product called 'Moon Rock' in your company."]),
      ...Array.from({ length: 10 }, (_, i): [number, string] => [i + 27, "no customer called 'Nobody' in your company."]),
    ];
    const importId = await seedImport({ totalRows: 35, failed, age: 50 });
    const result = await status({ import_id: importId });
    expect(result.structuredContent.rows_failed).toBe(35);
    expect(result.structuredContent.failures).toHaveLength(10);
    expect(result.structuredContent.failure_summary).toEqual([
      { reason: "no product called 'Moon Rock' in your company.", rows: 25, first_row: 2 },
      { reason: "no customer called 'Nobody' in your company.", rows: 10, first_row: 27 },
    ]);
    // Small: the text names each reason once, not each row.
    expect(result.content[0].text.split("\n")).toHaveLength(5);
  });

  it("shows the latest import when no id is given", async () => {
    const latest = await seedImport({ totalRows: 1, imported: [2], age: 0 });
    const result = await status();
    expect(result.structuredContent.import_id).toBe(latest);
  });

  it("shows only the caller's own imports: another admin's, in the same company, reads like an unknown id", async () => {
    const someoneElses = await seedImport({ createdBy: "another-admin-of-this-company", totalRows: 1, failed: [[2, "secret reason"]], age: 0 });
    const theirs = await status({ import_id: someoneElses });
    const unknownId = crypto.randomUUID();
    const unknown = await status({ import_id: unknownId });
    expect(theirs.isError).toBe(true);
    expect(theirs.content[0].text.replace(someoneElses, "ID")).toBe(unknown.content[0].text.replace(unknownId, "ID"));
    expect(JSON.stringify(theirs)).not.toContain("secret reason");
    // Nor is it "the latest" for the caller.
    expect((await status()).structuredContent.import_id).not.toBe(someoneElses);
  });

  it("refuses an id that isn't an import id, before reading anything", async () => {
    const result = await status({ import_id: "1 or 1=1" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("import_id");
  });

  it("is marked read-only", async () => {
    const listed = (await (await mcp(token, "tools/list", {})).json()) as {
      result: { tools: { name: string; annotations: Record<string, boolean> }[] };
    };
    const tool = listed.result.tools.find((t) => t.name === "get_import_status");
    expect(tool?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
  });
});

describe("get_import_status for a member who isn't an admin", () => {
  it("works, but finds no import, because only admins can start one", async () => {
    const member = await signUp("status-member");
    await env.DB.prepare(`delete from "member" where "userId" = ?`).bind(member.userId).run();
    await env.DB.prepare(`insert into "member" ("id", "organizationId", "userId", "role", "createdAt") values (?, ?, ?, 'member', ?)`)
      .bind(crypto.randomUUID(), orgId, member.userId, Date.now())
      .run();
    const result = await status({}, await connect(member.cookie));
    expect(result.content[0].text).toContain("haven't started any order import");
  });
});
