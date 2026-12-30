// The data matrix (book lesson 19.12): act as one company against every
// company table and every tool, and find nothing of another company's.
//
// Two companies:
//   victim  has rows full of a random marker ("Leakmark1a2b3c4d...") in every
//           table, so any leak of its data shows up as the marker in a reply.
//   actor   has the ordinary fixture sales, and does all the probing.
//
// Tables are found from the database (every table with an org_id column), and
// tools from tools/list, so a table or tool added later is in the matrix
// without anyone remembering to add it.
//
// Each test also has a positive control (the victim does see its own marker),
// so a matrix that passes because nothing works at all can't pass.
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import type { Client } from "pg";
import { withClient } from "../src/db";
import { COMPARISON_NAMES, QUESTION_NAMES } from "../src/questions";
import { seedSales } from "./fixture";
import { TEST_MODEL, testEmbed, toVectorLiteral } from "../scripts/retrieval-lib.mjs";
import { callTool, companyOf, connect, mcp, signUp } from "./oauth";
import { asOwnerFor, connectorUrl, ownerUrl } from "./test-env";

const MARKER = `Leakmark${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
const hasMarker = (value: unknown) => JSON.stringify(value).toLowerCase().includes(MARKER.toLowerCase());

let victim = "";
let actor = "";
let victimToken = "";
let actorToken = "";
let tables: string[] = [];

/** The victim's rows: the marker in every name, email, city and product. */
async function seedMarked(orgId: string) {
  await asOwnerFor(orgId, async (client) => {
    const m = MARKER;
    await client.query(`insert into categories (org_id, category_id, name) values ($1, 1, $2)`, [orgId, `${m} category`]);
    await client.query(`insert into customers (org_id, customer_id, name, email, city) values ($1, 1, $2, $3, $4)`, [
      orgId, `${m} customer`, `${m.toLowerCase()}@leak.example`, `${m} city`,
    ]);
    // The description is embedded with the test embedder, so find_products can really reach it.
    await client.query(
      `insert into products (org_id, product_id, category_id, name, list_price, description, description_embedding, description_embedding_model)
       values ($1, 1, 1, $2, 100, $3, $4::vector, $5)`,
      [orgId, `${m} product`, `${m} description`, toVectorLiteral(testEmbed(`${m} description`)), TEST_MODEL],
    );
    await client.query(`insert into orders (org_id, order_id, customer_id, order_date) values ($1, 1, 1, '2026-03-03')`, [orgId]);
    await client.query(`insert into order_items (org_id, order_id, line_no, product_id, quantity, unit_price) values ($1, 1, 1, 1, 2, 100)`, [orgId]);
    // A policy document and one passage (step 8), embedded with the test embedder,
    // so a search for the marker would find it if it could see it.
    await client.query(`insert into policy_documents (org_id, document_id, title, updated_by) values ($1, 'leak', $2, 'test')`, [orgId, `${m} policy`]);
    await client.query(
      `insert into policy_passages (org_id, document_id, line, content, embedding, embedding_model)
       values ($1, 'leak', 1, $2, $3::vector, $4)`,
      [orgId, `${m} rule`, toVectorLiteral(testEmbed(`${m} rule`)), TEST_MODEL],
    );
    await client.query(`insert into staging.flat_sales values ($1, 1, 1, '2026-03-03', $2, $3, $4, $5, $6, '2', '100.00')`, [
      orgId, `${m} customer`, `${m.toLowerCase()}@leak.example`, `${m} city`, `${m} product`, `${m} category`,
    ]);
    // A playbook (step 10), which the server renders into the victim's own company-playbook skill.
    await client.query(
      `insert into company_playbook (org_id, monthly_sales_target, product_terms, signoff_steps, updated_by) values ($1, 4242, $2, $3, 'test')`,
      [orgId, `${m} terms`, [`${m} step`]],
    );
    // An import (step 12) whose ledger row made the victim's order.
    const importId = VICTIM_IMPORT_ID;
    await client.query(
      `insert into imports (org_id, import_id, created_by, total_rows, total_orders, status, refused_reason) values ($1, $2, 'test', 1, 1, 'refused', $3)`,
      [orgId, importId, `${m} reason`],
    );
    await client.query(`insert into import_rows (org_id, import_id, row_no, order_ref, outcome, order_id) values ($1, $2, 2, $3, 'imported', 1)`, [
      orgId, importId, `${m} ref`,
    ]);
    // A saved sales report (step 13), with the marker in its summary.
    await client.query(
      `insert into sales_reports (org_id, report_id, created_by, year, from_month, status, months_read, summary) values ($1, $2, 'test', 2026, '2026-01-01', 'awaiting_approval', 12, $3::jsonb)`,
      [orgId, VICTIM_REPORT_ID, JSON.stringify({ note: `${m} report` })],
    );
    // An event (step 15) that names the victim's customer.
    await client.query(
      `insert into event_outbox (org_id, event_id, name, payload, user_id, request_id) values ($1, $2, 'order.created', $3::jsonb, 'test', 'test')`,
      [orgId, crypto.randomUUID(), JSON.stringify({ order_id: 1, order_date: "2026-03-03", customer: `${m} customer`, total: 200 })],
    );
  });
}

/**
 * Runs work as the test-only matrix_probe role (no BYPASSRLS, rights on every
 * table), acting as one company, or as no company at all. Always rolled back,
 * so nothing the probes write survives.
 */
function asProbe<T>(company: string | null, work: (client: Client) => Promise<T>): Promise<T> {
  return withClient(ownerUrl, async (client) => {
    await client.query("begin");
    try {
      await client.query("set local role matrix_probe");
      if (company) await client.query("select set_config('app.tenant_id', $1, true)", [company]);
      return await work(client);
    } finally {
      await client.query("rollback");
    }
  });
}

/** Runs one statement inside a savepoint: "ok", or Postgres's error message. */
async function attempt(client: Client, sql: string, values: unknown[] = []): Promise<string> {
  await client.query("savepoint attempt");
  try {
    await client.query(sql, values);
    await client.query("release savepoint attempt");
    return "ok";
  } catch (error) {
    await client.query("rollback to savepoint attempt");
    return (error as Error).message;
  }
}

const count = async (client: Client, sql: string, values: unknown[] = []) =>
  (await client.query<{ n: number }>(sql, values)).rows[0].n;

beforeAll(async () => {
  const v = await signUp("matrix-victim");
  const a = await signUp("matrix-actor");
  victim = await companyOf(v.userId);
  actor = await companyOf(a.userId);
  await seedMarked(victim);
  await seedSales(actor);
  victimToken = await connect(v.cookie);
  actorToken = await connect(a.cookie);
  // The actor (an admin of its own company) tries to remove the victim's admin by email.
  const victimEmail = await env.DB.prepare('select "email" from "user" where "id" = ?').bind(v.userId).first<string>("email");
  TOOL_CALLS.remove_member[0].email = victimEmail;
  tables = await withClient(ownerUrl, async (client) =>
    (
      await client.query<{ t: string }>(
        `select table_schema || '.' || table_name as t from information_schema.columns
         where column_name = 'org_id' and table_schema in ('public', 'staging') order by 1`,
      )
    ).rows.map((r) => r.t),
  );
});

describe("data matrix: the database", () => {
  it("finds the company tables to test", () => {
    // 5 business tables, the 5 tables of the spreadsheet's normalization (step 5),
    // company_settings (step 7), policy_documents and policy_passages (step 8), company_playbook (step 10),
    // imports and import_rows (step 12), sales_reports (step 13), and event_outbox (step 15).
    expect(tables).toHaveLength(18);
  });

  it("has row-level security enabled and forced on every company table, checking reads and writes", async () => {
    const rows = await withClient(ownerUrl, async (client) =>
      (
        await client.query(
          `select n.nspname || '.' || c.relname as t, c.relrowsecurity as enabled, c.relforcerowsecurity as forced,
                  (select json_agg(json_build_object('cmd', p.cmd, 'roles', p.roles, 'using', p.qual, 'check', p.with_check))
                   from pg_policies p where p.schemaname = n.nspname and p.tablename = c.relname) as policies
           from pg_class c join pg_namespace n on n.oid = c.relnamespace
           where n.nspname || '.' || c.relname = any($1::text[])`,
          [tables],
        )
      ).rows,
    );
    const rule = "(org_id = current_setting('app.tenant_id'::text, true))";
    for (const row of rows) {
      expect(row, row.t).toMatchObject({ enabled: true, forced: true });
      expect(row.policies, row.t).toEqual([{ cmd: "ALL", roles: ["public"], using: rule, check: rule }]);
    }
  });

  it("shows a company none of another company's rows, in any table", async () => {
    const leaks = await asProbe(actor, async (client) => {
      const found: string[] = [];
      for (const t of tables) {
        const n = await count(client, `select count(*)::int as n from ${t} where org_id <> $1`, [actor]);
        if (n > 0) found.push(`${t}: ${n} row(s) of another company`);
      }
      return found;
    });
    expect(leaks).toEqual([]);

    // Positive control: the victim sees its own rows where it has some.
    const own = await asProbe(victim, (client) => count(client, "select count(*)::int as n from public.customers"));
    expect(own).toBe(1);
  });

  it("shows no rows at all when no company is set (fails closed)", async () => {
    const seen = await asProbe(null, async (client) => {
      const found: string[] = [];
      for (const t of tables) {
        const n = await count(client, `select count(*)::int as n from ${t}`);
        if (n > 0) found.push(`${t}: ${n}`);
      }
      return found;
    });
    expect(seen).toEqual([]);
    // The connector, with no company set, sees nothing either.
    const connectorSees = await withClient(connectorUrl, (client) => count(client, "select count(*)::int as n from public.orders"));
    expect(connectorSees).toBe(0);
  });

  it("refuses, in every table, to write a row for another company", async () => {
    const problems = await asProbe(actor, async (client) => {
      const found: string[] = [];
      for (const t of tables) {
        // WITH CHECK runs before NOT NULL and the other constraints, so a correct
        // policy refuses this row for its company before anything else does.
        const inserted = await attempt(client, `insert into ${t} (org_id) values ($1)`, [victim]);
        if (!inserted.includes("row-level security")) found.push(`${t} insert: ${inserted}`);
        // Moving the actor's own rows to the victim must be refused too.
        if ((await count(client, `select count(*)::int as n from ${t}`)) > 0) {
          const moved = await attempt(client, `update ${t} set org_id = $1`, [victim]);
          if (!moved.includes("row-level security")) found.push(`${t} update: ${moved}`);
        }
      }
      return found;
    });
    expect(problems).toEqual([]);
  });

  it("holds the connector role to the same rules", async () => {
    const results = await withClient(connectorUrl, async (client) => {
      await client.query("begin");
      try {
        await client.query("select set_config('app.tenant_id', $1, true)", [actor]);
        return {
          seen: await count(client, "select count(*)::int as n from orders where org_id = $1", [victim]),
          order: await attempt(client, "insert into orders (org_id, customer_id, order_date) values ($1, 1, '2026-01-01')", [victim]),
          line: await attempt(client, "insert into order_items (org_id, order_id, line_no, product_id, quantity, unit_price) values ($1, 1, 9, 1, 1, 1)", [victim]),
        };
      } finally {
        await client.query("rollback");
      }
    });
    expect(results.seen).toBe(0);
    expect(results.order).toContain("row-level security");
    expect(results.line).toContain("row-level security");
  });

  it("gives neither role TRUNCATE, which row-level security doesn't cover", async () => {
    const granted = await withClient(ownerUrl, async (client) =>
      (
        await client.query<{ who: string; t: string }>(
          `select r.who, t.t from unnest($1::text[]) as t(t)
           cross join unnest(array['neondb_owner', 'stockroom_connector']) as r(who)
           where has_table_privilege(r.who, t.t, 'TRUNCATE')`,
          [tables],
        )
      ).rows,
    );
    expect(granted).toEqual([]);
  });

  it("lets the connector reach no SECURITY DEFINER function, no unsafe view and no materialized view", async () => {
    const reachable = await withClient(ownerUrl, async (client) => ({
      // A SECURITY DEFINER function runs with its owner's rights, past the policies.
      functions: (
        await client.query(
          `select n.nspname || '.' || p.proname as f from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where p.prosecdef and n.nspname not in ('pg_catalog', 'information_schema')
             and has_function_privilege('stockroom_connector', p.oid, 'EXECUTE')`,
        )
      ).rows,
      // A view reads its tables as the view's owner unless it is security_invoker;
      // a materialized view is a stored copy with no row-level security at all.
      views: (
        await client.query(
          `select n.nspname || '.' || c.relname as v, c.relkind from pg_class c join pg_namespace n on n.oid = c.relnamespace
           where c.relkind in ('v', 'm') and n.nspname not in ('pg_catalog', 'information_schema')
             and has_table_privilege('stockroom_connector', c.oid, 'SELECT')
             and (c.relkind = 'm' or not coalesce('security_invoker=true' = any(c.reloptions), false))`,
        )
      ).rows,
    }));
    expect(reachable).toEqual({ functions: [], views: [] });
  });
});

// Every tool, and the arguments that make it read as widely as it can.
/** The victim company's import (step 12), so get_import_status can be aimed at it by id. */
const VICTIM_IMPORT_ID = crypto.randomUUID();
/** The victim company's sales report (step 13), so the report tools (instruction 4) can be aimed at it by id. */
const VICTIM_REPORT_ID = crypto.randomUUID();

const TOOL_CALLS: Record<string, Record<string, unknown>[]> = {
  who_am_i: [{}],
  list_company_members: [{}],
  describe_schema: [{}],
  answer_business_question: QUESTION_NAMES.map((question) => ({ question, limit: 20 })),
  compare_designs: COMPARISON_NAMES.map((comparison) => ({ comparison })),
  list_orders: [{ limit: 50 }, { customer: MARKER, limit: 50 }, { product: MARKER, limit: 50 }],
  get_sales_summary: [
    { group_by: "month", limit: 24 },
    { group_by: "product", limit: 24 },
    { group_by: "customer", limit: 24 },
  ],
  create_order: [{ customer: `${MARKER} customer`, items: [{ product: `${MARKER} product`, quantity: 1 }] }],
  // Lists every customer and product the caller's company has: none of the victim's may appear.
  open_order_form: [{}],
  list_my_companies: [{}],
  get_company_settings: [{}],
  update_company_settings: [{ currency: "PKR", fiscal_year_start_month: 7, sales_threshold: 5000 }],
  // Writes the actor's own playbook: the victim's must not appear in the reply.
  update_company_playbook: [{ monthly_sales_target: 1000, product_terms: "Actor terms.", signoff_steps: ["Actor step."] }],
  invite_member: [{ email: "matrix-invitee@example.com" }],
  // The email is filled in by beforeAll: the victim's admin.
  remove_member: [{ email: "" }],
  // The victim's own words: the closest any question can get to its passage and product.
  search_sales_policy: [{ question: `${MARKER} rule` }, { question: "What is the discount limit?" }],
  // The draft order lives in the actor's own UserState Durable Object, never in a shared table.
  add_to_draft: [{ customer: "Actor customer", items: [{ product: "Actor product", quantity: 1 }] }],
  view_draft: [{}],
  clear_draft: [{}],
  submit_draft: [{}],
  find_products: [{ description: `${MARKER} description`, limit: 10 }],
  // The victim's document id ("leak"): the actor may replace only its own document of that name.
  add_policy_document: [{ document_id: "leak", text: ["# Actor's own", "", "1. A rule of the actor's company."].join("\n") }],
  // The victim's customer and product names: the import is the actor's own, and its reply names neither.
  bulk_import_orders: [{ csv: `order_ref,order_date,customer,product,quantity,unit_price\nM-1,2026-03-03,${MARKER} customer,${MARKER} product,1,` }],
  // The actor's own latest import, then the victim's import by its id: "no import", like any unknown id.
  get_import_status: [{}, { import_id: VICTIM_IMPORT_ID }],
  // Sales reports (step 13): the actor's own report of its own sales, then the victim's report by its id.
  start_sales_report: [{ year: 2026 }],
  // Step 14: the same report as a task tool; without the Tasks extension it answers like start_sales_report.
  generate_sales_report: [{ year: 2026 }],
  get_report_status: [{}, { report_id: VICTIM_REPORT_ID }],
  // The victim's waiting report, by its id: the actor is an admin, but only of its own company.
  approve_report: [{ report_id: VICTIM_REPORT_ID, decision: "approve" }],
  // Events (step 15): as many as the tool gives, of both kinds.
  list_recent_events: [{ limit: 50 }, { name: "order.created", limit: 50 }, { name: "sales.threshold_reached", limit: 50 }],
};

describe("data matrix: the tools", () => {
  it("covers every tool the server lists", async () => {
    const response = await mcp(actorToken, "tools/list", {});
    const { result } = (await response.json()) as { result: { tools: { name: string }[] } };
    expect(result.tools.map((t) => t.name).sort()).toEqual(Object.keys(TOOL_CALLS).sort());
  });

  it("never shows one company another company's data, through any tool", async () => {
    const leaks: string[] = [];
    for (const [tool, calls] of Object.entries(TOOL_CALLS)) {
      for (const args of calls) {
        const result = await callTool(actorToken, tool, args);
        if (tool === "create_order") {
          // Its error repeats the name typed in, so check the answer instead:
          // the victim's customer is "not found", like any missing one.
          if (!result.isError || !result.content[0].text.startsWith("No customer called")) leaks.push(`${tool}: ${result.content[0].text}`);
        } else if (tool === "remove_member" && !result.isError) {
          // Removing another company's member must fail, with the same reply as for an unknown email.
          leaks.push(`${tool}: removed a member of another company`);
        } else if (hasMarker(result)) {
          leaks.push(`${tool} ${JSON.stringify(args)}`);
        }
      }
    }
    expect(leaks).toEqual([]);
    // Many tool calls one after another: about 25 seconds alone, more when every
    // test file runs at once, so this one test gets more than the 30-second default.
  }, 60_000);

  it("never shows one company another company's playbook, through skills/list, skills/get or resources/read", async () => {
    const uri = "skill://company-playbook/SKILL.md";
    for (const [method, params] of [
      ["skills/list", {}],
      ["skills/get", { uri }],
      ["resources/read", { uri }],
    ] as const) {
      const body = await (await mcp(actorToken, method, params, "uri" in params ? params.uri : undefined)).text();
      expect(hasMarker(body), method).toBe(false);
    }
  });

  it("shows each company its own data, through every data tool (positive control)", async () => {
    const own = async (tool: string, args: Record<string, unknown>) => {
      const result = await callTool(victimToken, tool, args);
      return !result.isError && hasMarker(result.structuredContent);
    };
    expect(await own("list_orders", {})).toBe(true);
    expect(await own("get_sales_summary", { group_by: "customer" })).toBe(true);
    expect(await own("get_sales_summary", { group_by: "product" })).toBe(true);
    expect(await own("answer_business_question", { question: "best_customers" })).toBe(true);
    expect(await own("compare_designs", { comparison: "customer_cities" })).toBe(true);
    expect(await own("search_sales_policy", { question: `${MARKER} rule` })).toBe(true);
    expect(await own("find_products", { description: `${MARKER} description` })).toBe(true);
    expect(await own("list_recent_events", { limit: 50 })).toBe(true);
    // The victim's own playbook skill holds its own marker.
    const listed = await (await mcp(victimToken, "skills/list", {})).text();
    expect(listed).toContain("skill://company-playbook/SKILL.md");
    const read = await (await mcp(victimToken, "resources/read", { uri: "skill://company-playbook/SKILL.md" }, "skill://company-playbook/SKILL.md")).text();
    expect(hasMarker(read)).toBe(true);
    const schema = await callTool(victimToken, "describe_schema");
    expect(schema.structuredContent.tables.find((t: { table: string }) => t.table === "orders").rowsInMyCompany).toBe(1);
    // And the write path: the victim can record an order for its own customer.
    const created = await callTool(victimToken, "create_order", TOOL_CALLS.create_order[0]);
    expect(created.isError).toBeFalsy();
  });
});
