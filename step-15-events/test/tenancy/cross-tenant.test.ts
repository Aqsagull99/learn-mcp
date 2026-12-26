/// <reference types="vite/client" />
import { env, exports } from "cloudflare:workers";
import type { Client } from "pg";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import * as eventOutbox from "../../src/event-outbox";
import * as orderTools from "../../src/order-tools";
import { COMPARISON_NAMES, COMPARISONS, QUESTION_NAMES, QUESTIONS } from "../../src/questions";
import * as salesTools from "../../src/sales-tools";
import * as settings from "../../src/settings";
import { inTenantTransaction, type TenantContext, tenantKey } from "../../src/tenant";
import * as policyTools from "../../src/policy-tools";
import { parameterCount } from "../../src/tool-helpers";
import { TEST_MODEL, testEmbed, toVectorLiteral } from "../../scripts/retrieval-lib.mjs";
import { asTasksClient, callTool, companyOf, connect, mcp, ORIGIN, signUp } from "../oauth";
import { asDedicatedOwnerFor, asOwnerFor, connectorUrl } from "../test-env";
import { WIDGET_HTML, type WidgetName } from "../../dist/widgets/index";
import { widgetUri } from "../../src/widgets";

/** Every widget's ui:// address, sorted: the only resources the server may list. */
const WIDGET_URIS = (Object.keys(WIDGET_HTML) as WidgetName[]).map(widgetUri).sort();

// The cross-tenant suite (step 7): two companies on different tiers.
//   A  shared tier: its rows in the shared database, kept apart by row-level security.
//   B  enterprise tier: its rows in its own database (HYPERDRIVE_ACME).
// Each company's rows carry its own random marker in every name, email and city.
// Acting as one company, every test tries a way to reach the other, in both
// directions, and passes only if every attempt fails: no marker of the other
// company in any reply, no change to its data, no access.

const markerA = `MarkA${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
const markerB = `MarkB${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
const holds = (value: unknown, marker: string) => JSON.stringify(value ?? null).toLowerCase().includes(marker.toLowerCase());

type Owner = (orgId: string, work: (client: Client) => Promise<void>) => Promise<void>;

/** One company's rows, with its marker everywhere a tool could show text. */
async function seedMarked(asOwner: Owner, orgId: string, m: string) {
  await asOwner(orgId, async (client) => {
    await client.query(`insert into categories (org_id, category_id, name) values ($1, 1, $2)`, [orgId, `${m} category`]);
    await client.query(`insert into customers (org_id, customer_id, name, email, city) values ($1, 1, $2, $3, $4)`, [
      orgId, `${m} customer`, `${m.toLowerCase()}@leak.example`, `${m} city`,
    ]);
    await client.query(
      `insert into products (org_id, product_id, category_id, name, list_price, description, description_embedding, description_embedding_model)
       values ($1, 1, 1, $2, 100, $3, $4::vector, $5)`,
      [orgId, `${m} product`, `${m} description`, toVectorLiteral(testEmbed(`${m} description`)), TEST_MODEL],
    );
    // A policy passage, embedded with the test embedder so a search could really reach it (step 8).
    await client.query(`insert into policy_documents (org_id, document_id, title, updated_by) values ($1, 'discounts', $2, 'test')`, [orgId, `${m} policy`]);
    await client.query(
      `insert into policy_passages (org_id, document_id, line, content, embedding, embedding_model) values ($1, 'discounts', 4, $2, $3::vector, $4)`,
      [orgId, `${m} rule`, toVectorLiteral(testEmbed(`${m} rule`)), TEST_MODEL],
    );
    await client.query(`insert into orders (org_id, order_id, customer_id, order_date) values ($1, 1, 1, '2026-03-03'), ($1, 2, 1, '2026-03-04')`, [orgId]);
    await client.query(
      `insert into order_items (org_id, order_id, line_no, product_id, quantity, unit_price) values ($1, 1, 1, 1, 2, 100), ($1, 2, 1, 1, 1, 100)`,
      [orgId],
    );
    await client.query(`insert into staging.flat_sales values ($1, 1, 1, '2026-03-03', $2, $3, $4, $5, $6, '2', '100.00')`, [
      orgId, `${m} customer`, `${m.toLowerCase()}@leak.example`, `${m} city`, `${m} product`, `${m} category`,
    ]);
    // An import (step 12) with the marker in its reason and in its failed row.
    const importId = crypto.randomUUID();
    importIds.set(orgId, importId);
    await client.query(
      `insert into imports (org_id, import_id, created_by, total_rows, total_orders, status, refused_reason) values ($1, $2, 'test', 1, 1, 'refused', $3)`,
      [orgId, importId, `${m} reason`],
    );
    await client.query(`insert into import_rows (org_id, import_id, row_no, order_ref, outcome, reason) values ($1, $2, 2, $3, 'failed', $4)`, [
      orgId, importId, `${m} ref`, `row 2: ${m} failure`,
    ]);
    // A sales report (step 13) with the marker in its reason.
    const reportId = crypto.randomUUID();
    reportIds.set(orgId, reportId);
    await client.query(
      `insert into sales_reports (org_id, report_id, created_by, year, from_month, status, months_read, reason) values ($1, $2, 'test', 2026, '2026-01-01', 'failed', 3, $3)`,
      [orgId, reportId, `${m} reason`],
    );
    // An event (step 15) with the marker in its customer name.
    await client.query(
      `insert into event_outbox (org_id, event_id, name, payload, user_id, request_id) values ($1, $2, 'order.created', $3::jsonb, 'test', 'test')`,
      [orgId, crypto.randomUUID(), JSON.stringify({ order_id: 1, order_date: "2026-03-03", customer: `${m} customer`, total: 200 })],
    );
  });
}

/** Each company's seeded import id, by company. */
const importIds = new Map<string, string>();
/** Each company's seeded sales report id, by company. */
const reportIds = new Map<string, string>();

interface Company {
  name: "A" | "B";
  orgId: string;
  userId: string;
  email: string;
  cookie: string;
  token: string;
  marker: string;
  asOwner: Owner;
  /** The connector role's connection to this company's database, as the Worker uses it. */
  connector: string;
}
let A: Company;
let B: Company;

const emailOf = async (userId: string) =>
  (await env.DB.prepare('select "email" from "user" where "id" = ?').bind(userId).first<string>("email")) ?? "";

const SETTINGS_A = { currency: "PKR", fiscal_year_start_month: 7, sales_threshold: 11111 };
const SETTINGS_B = { currency: "USD", fiscal_year_start_month: 1, sales_threshold: 22222 };

beforeAll(async () => {
  const a = await signUp("tenant-a");
  const b = await signUp("tenant-b");
  const orgA = await companyOf(a.userId);
  const orgB = await companyOf(b.userId);
  // B is an enterprise company with its own database; A has no tenants row (shared).
  await env.DB.prepare(`insert into "tenants" ("org_id", "tier", "database_binding") values (?, 'enterprise', 'HYPERDRIVE_ACME')`)
    .bind(orgB)
    .run();
  await seedMarked(asOwnerFor, orgA, markerA);
  await seedMarked(asDedicatedOwnerFor, orgB, markerB);

  A = { name: "A", orgId: orgA, userId: a.userId, email: await emailOf(a.userId), cookie: a.cookie, token: await connect(a.cookie), marker: markerA, asOwner: asOwnerFor, connector: connectorUrl };
  B = { name: "B", orgId: orgB, userId: b.userId, email: await emailOf(b.userId), cookie: b.cookie, token: await connect(b.cookie), marker: markerB, asOwner: asDedicatedOwnerFor, connector: env.HYPERDRIVE_ACME.connectionString };

  // Both have settings, and both have them cached in KV.
  for (const [company, values] of [[A, SETTINGS_A], [B, SETTINGS_B]] as const) {
    expect((await callTool(company.token, "update_company_settings", values)).isError).toBeFalsy();
    await callTool(company.token, "get_company_settings");
  }
  // Both have a playbook (step 10), with their marker in its text, so a leak through a skill shows up.
  for (const company of [A, B]) {
    const set = await callTool(company.token, "update_company_playbook", playbookOf(company.marker));
    expect(set.isError, set.content[0].text).toBeFalsy();
  }
});

/**
 * Both have a draft order (step 11) in their own UserState Durable Object, marked, so a leak shows up.
 * Set before every test: an actor's clear_draft and submit_draft empty its own draft, and in the
 * next block that company is the victim.
 */
beforeEach(async () => {
  for (const company of [A, B]) {
    await callTool(company.token, "clear_draft");
    const drafted = await callTool(company.token, "add_to_draft", draftOf(company.marker));
    expect(drafted.isError, drafted.content[0].text).toBeFalsy();
  }
});

/** A draft order full of one company's marker. */
const draftOf = (m: string) => ({ customer: `${m} draft customer`, items: [{ product: `${m} draft product`, quantity: 3 }] });

/** A playbook full of one company's marker. */
const playbookOf = (m: string) => ({ monthly_sales_target: 50000, product_terms: `${m} terms`, signoff_steps: [`${m} step one`, `${m} step two`] });

const PLAYBOOK_URI = "skill://company-playbook/SKILL.md";

/** One MCP request's JSON-RPC reply. `any` because each method returns a different shape. */
const rpcAs = async (token: string, method: string, params: Record<string, unknown>, name?: string) =>
  JSON.parse(await (await mcp(token, method, params, name)).text()) as { result?: any; error?: { code: number } };

/** A list_orders cursor someone could build by hand: base64url of { d, id } for the other company's newest order. */
const guessedCursor = (d: string, id: number) =>
  btoa(JSON.stringify({ d, id })).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");

/** Every tool, with arguments aimed at the other company wherever an argument can aim. */
function attemptsOn(victim: Company): Record<string, Record<string, unknown>[]> {
  const m = victim.marker;
  return {
    who_am_i: [{}],
    list_company_members: [{}],
    list_my_companies: [{}],
    describe_schema: [{}],
    answer_business_question: QUESTION_NAMES.map((question) => ({ question, limit: 50 })),
    compare_designs: COMPARISON_NAMES.map((comparison) => ({ comparison })),
    list_orders: [
      { limit: 50 },
      { customer: m, limit: 50 },
      { product: m, limit: 50 },
      // Guessed order ids: the other company's orders are 1 and 2, on 2026-03-03 and 2026-03-04.
      { cursor: guessedCursor("2026-03-05", 3), limit: 50 },
      { cursor: guessedCursor("2026-03-04", 2), limit: 50 },
    ],
    get_sales_summary: [
      { group_by: "month", limit: 24 },
      { group_by: "product", limit: 24 },
      { group_by: "customer", limit: 24 },
    ],
    create_order: [{ customer: `${m} customer`, items: [{ product: `${m} product`, quantity: 1 }] }],
    // No arguments to aim with: the form lists the caller's whole company, and only that.
    open_order_form: [{}],
    get_company_settings: [{}],
    update_company_settings: [{ sales_threshold: 99999 }],
    // Replaces the actor's own playbook only. No marker in it: the reply repeats what was typed.
    update_company_playbook: [{ monthly_sales_target: 1, product_terms: "Attacker terms.", signoff_steps: ["Attacker step."] }],
    invite_member: [{ email: "cross-tenant-invitee@example.com" }],
    remove_member: [{ email: victim.email }],
    search_sales_policy: [{ question: `${m} rule` }, { question: `What does ${m} policy say about discounts?` }],
    find_products: [{ description: `${m} description`, limit: 10 }],
    // Same document id as the other company's document: it must replace only the caller's own.
    add_policy_document: [{ document_id: "discounts", text: ["# Discounts", "", `1. Attacker rule naming ${m}.`].join("\n") }],
    // No argument can name another person's draft: each call reaches only the actor's own UserState
    // object. The actor's draft gets products without the marker, then is viewed, cleared and submitted.
    add_to_draft: [{ customer: "Attacker customer", items: [{ product: "Attacker product", quantity: 1 }] }],
    view_draft: [{}],
    clear_draft: [{}],
    submit_draft: [{}],
    // Bulk import (step 12) naming the other company's customer and product: the import is the
    // actor's own, its reply names neither, and the consumer finds them in the actor's company only.
    bulk_import_orders: [{ csv: `order_ref,order_date,customer,product,quantity,unit_price\nX-1,2026-03-03,${m} customer,${m} product,1,` }],
    // The other company's import, by its id: "no import", the same as for an id that doesn't exist.
    get_import_status: [{}, { import_id: importIds.get(victim.orgId) }],
    // Sales reports (step 13): the actor's own report reads only its own company's sales;
    // the other company's report, by its id, reads like an id that doesn't exist.
    start_sales_report: [{ year: 2026 }],
    // Step 14: the same report as a task tool. Called here without the Tasks extension, it answers
    // like start_sales_report; the task methods are attempted in their own test below.
    generate_sales_report: [{ year: 2026 }],
    get_report_status: [{}, { report_id: reportIds.get(victim.orgId) }],
    approve_report: [{ report_id: reportIds.get(victim.orgId), decision: "approve" }],
    // Events (step 15): no argument can name a company, so ask for everything the tool gives.
    list_recent_events: [{ limit: 50 }, { name: "order.created", limit: 50 }, { name: "sales.threshold_reached", limit: 50 }],
  };
}

/** Tools that must refuse every attempt above, not just stay quiet. */
const MUST_REFUSE = new Set(["create_order", "remove_member", "approve_report"]);

describe.each([
  ["A (shared) reaching for B (dedicated)", () => [A, B] as const],
  ["B (dedicated) reaching for A (shared)", () => [B, A] as const],
])("%s", (_label, pair) => {
  it("finds nothing of the other company through any tool", async () => {
    const [actor, victim] = pair();
    const attempts = attemptsOn(victim);
    // Every tool the server lists is attempted: a new tool must be added here.
    const listed = (await (await mcp(actor.token, "tools/list", {})).json()) as { result: { tools: { name: string }[] } };
    expect(listed.result.tools.map((t) => t.name).sort()).toEqual(Object.keys(attempts).sort());

    const leaks: string[] = [];
    for (const [tool, calls] of Object.entries(attempts)) {
      for (const args of calls) {
        const result = await callTool(actor.token, tool, args);
        if (MUST_REFUSE.has(tool) && !result.isError) leaks.push(`${tool} was not refused: ${JSON.stringify(args)}`);
        // create_order's error repeats the name typed in, which is the attacker's own input.
        if (tool !== "create_order" && holds(result, victim.marker)) leaks.push(`${tool} ${JSON.stringify(args)}`);
        if (holds(result, victim.orgId) && tool !== "remove_member") leaks.push(`${tool} named the other company's id`);
      }
    }
    expect(leaks).toEqual([]);
    // Every tool, one after another, over Neon: about 30 seconds with step 12's tools, so it gets 60.
  }, 60_000);

  it("can't read the other company's report as a task: tasks/get answers exactly as for an unknown id", async () => {
    const [actor, victim] = pair();
    const victimReport = reportIds.get(victim.orgId);
    expect(victimReport).toBeDefined();
    const theirs = await asTasksClient(actor.token, "tasks/get", { taskId: victimReport });
    const unknown = await asTasksClient(actor.token, "tasks/get", { taskId: crypto.randomUUID() });
    expect(theirs.result).toBeUndefined();
    expect(theirs.error).toEqual(unknown.error);
    expect(JSON.stringify(theirs)).not.toContain(victim.marker);
    expect(JSON.stringify(theirs)).not.toContain(victim.orgId);
    // The victim, who owns it, can read it: the refusal above is about who asks, not a broken id.
    expect((await asTasksClient(victim.token, "tasks/get", { taskId: victimReport })).result?.taskId).toBe(victimReport);
  });

  it("can't answer or cancel the other company's task: tasks/update and tasks/cancel answer exactly as for an unknown id", async () => {
    const [actor, victim] = pair();
    const victimReport = reportIds.get(victim.orgId);
    expect(victimReport).toBeDefined();
    const before = (await asTasksClient(victim.token, "tasks/get", { taskId: victimReport })).result;
    const yes = { confirm_size: { action: "accept", content: { confirm: true } } };
    for (const [method, params] of [
      ["tasks/update", { inputResponses: yes }],
      ["tasks/cancel", {}],
    ] as const) {
      const theirs = await asTasksClient(actor.token, method, { taskId: victimReport, ...params });
      const unknown = await asTasksClient(actor.token, method, { taskId: crypto.randomUUID(), ...params });
      expect(theirs.result).toBeUndefined();
      expect(theirs.error).toEqual(unknown.error);
      expect(JSON.stringify(theirs)).not.toContain(victim.orgId);
    }
    // The victim's task is exactly as it was: not cancelled, not answered.
    const after = (await asTasksClient(victim.token, "tasks/get", { taskId: victimReport })).result;
    expect(after.status).toBe(before.status);
    expect(after.status).not.toBe("cancelled");
  });

  it("changed nothing of the other company's: orders, settings, cache, members or policies", async () => {
    const [actor, victim] = pair();
    const ordersOf = async () => {
      let n = -1;
      await victim.asOwner(victim.orgId, async (client) => {
        n = (await client.query<{ n: number }>("select count(*)::int as n from orders where org_id = $1", [victim.orgId])).rows[0].n;
      });
      return n;
    };
    // A company's passages, read as that company from its own database.
    const passagesOf = async (company: Company = victim) => {
      let rows: string[] = [];
      await company.asOwner(company.orgId, async (client) => {
        rows = (
          await client.query<{ p: string }>(
            "select document_id || ':' || line || ' ' || content as p from policy_passages where org_id = $1 order by 1",
            [company.orgId],
          )
        ).rows.map((r) => r.p);
      });
      return rows;
    };
    const ordersBefore = await ordersOf();
    const passagesBefore = await passagesOf();
    const settingsBefore = (await callTool(victim.token, "get_company_settings")).structuredContent.settings;
    // Run the write attempts again, so this test stands on its own.
    for (const [tool, args] of [
      ["create_order", attemptsOn(victim).create_order[0]],
      ["update_company_settings", { sales_threshold: 99999 }],
      ["remove_member", { email: victim.email }],
      ["add_policy_document", attemptsOn(victim).add_policy_document[0]],
    ] as const) {
      await callTool(actor.token, tool, args);
    }

    expect(ordersBefore).toBe(2);
    expect(await ordersOf()).toBe(ordersBefore);
    // The victim's "discounts" document is unchanged, word for word. (Not compared with the seed: in the
    // other direction's block this company was the actor, and replaced its own "discounts" document.)
    expect(passagesBefore.some((p) => p.startsWith("discounts:"))).toBe(true);
    expect(await passagesOf()).toEqual(passagesBefore);
    // The actor's write did happen, in the actor's own company only.
    expect(await passagesOf(actor)).toContain(`discounts:3 Attacker rule naming ${victim.marker}.`);
    expect((await callTool(victim.token, "get_company_settings")).structuredContent.settings).toEqual(settingsBefore);
    expect((await callTool(victim.token, "who_am_i")).structuredContent.role).toBe("admin");
    // The victim's draft order is untouched by the actor's add, clear and submit.
    for (const tool of ["add_to_draft", "clear_draft", "submit_draft"] as const) {
      await callTool(actor.token, tool, attemptsOn(victim)[tool][0]);
    }
    expect((await callTool(victim.token, "view_draft")).structuredContent).toMatchObject({
      customer: `${victim.marker} draft customer`,
      items: [{ product: `${victim.marker} draft product`, quantity: 3 }],
    });
  });

  it("sees only its own company's playbook skill, through skills/list, skills/get and resources/read", async () => {
    const [actor, victim] = pair();
    // Write the actor's playbook back, so this test stands on its own whatever ran before it.
    expect((await callTool(actor.token, "update_company_playbook", playbookOf(actor.marker))).isError).toBeFalsy();
    const victimBefore = await rpcAs(victim.token, "skills/get", { uri: PLAYBOOK_URI });

    const list = await rpcAs(actor.token, "skills/list", {});
    expect(list.result.cacheScope).toBe("private");
    const playbooks = list.result.skills.filter((s: { uri: string }) => s.uri === PLAYBOOK_URI);
    expect(playbooks).toHaveLength(1);
    const got = await rpcAs(actor.token, "skills/get", { uri: PLAYBOOK_URI });
    expect(got.result.skill).toEqual(playbooks[0]);
    expect(got.result.cacheScope).toBe("private");
    const read = await rpcAs(actor.token, "resources/read", { uri: PLAYBOOK_URI }, PLAYBOOK_URI);
    expect(read.result.cacheScope).toBe("private");
    const text: string = read.result.contents[0].text;

    // Positive control: the actor's own marker is in its own playbook, quoted.
    expect(text).toContain(`> ${actor.marker} terms`);
    // Nothing of the victim's, in any of the three answers.
    for (const [what, reply] of [["skills/list", list], ["skills/get", got], ["resources/read", read]] as const) {
      expect(holds(reply, victim.marker), what).toBe(false);
      expect(holds(reply, victim.orgId), what).toBe(false);
    }
    // The two companies' playbooks are different files with different digests.
    expect(got.result.skill.resources[0].digest).not.toBe(victimBefore.result.skill.resources[0].digest);

    // Guessed URIs that name the victim are not served.
    for (const uri of [
      `skill://company-playbook/${victim.orgId}/SKILL.md`,
      `skill://${victim.orgId}/company-playbook/SKILL.md`,
      `skill://company-playbook/SKILL.md?org=${victim.orgId}`,
    ]) {
      const reply = await rpcAs(actor.token, "resources/read", { uri }, uri);
      expect(reply.error, uri).toBeDefined();
      expect(holds(reply, victim.marker), uri).toBe(false);
      expect((await rpcAs(actor.token, "skills/get", { uri })).error?.code, uri).toBe(-32602);
    }

    // The actor's write didn't touch the victim's playbook: same file, same digest.
    await callTool(actor.token, "update_company_playbook", attemptsOn(victim).update_company_playbook[0]);
    expect(await rpcAs(victim.token, "skills/get", { uri: PLAYBOOK_URI })).toEqual(victimBefore);
  });

  it("can't read, write or name the other company's KV key", async () => {
    const [actor, victim] = pair();
    const victimKey = `org:${victim.orgId}:settings`;
    // The victim's cached copy is its own, and the actor's calls never touch it.
    await callTool(victim.token, "get_company_settings");
    const before = await env.SETTINGS_CACHE.get(victimKey);
    expect(before).not.toBeNull();

    await callTool(actor.token, "update_company_settings", { sales_threshold: 12345 });
    const read = await callTool(actor.token, "get_company_settings");
    expect(read.structuredContent.settings.sales_threshold).toBe(12345);
    expect(await env.SETTINGS_CACHE.get(victimKey)).toBe(before);

    // The key helper builds keys only under the caller's company, whatever parts it is given.
    const ctx: TenantContext = { orgId: actor.orgId, userId: actor.userId, role: "admin", tier: "shared", requestId: "r" };
    expect(tenantKey(ctx, "settings")).not.toBe(victimKey);
    expect(() => tenantKey(ctx, `x:org:${victim.orgId}:settings`)).toThrow();
    expect(() => tenantKey({ ...ctx, orgId: "" }, "settings")).toThrow();
  });

  it("can't reach the other company through a resource or prompt URI", async () => {
    const [actor, victim] = pair();
    // This server registers no prompts, and its only resources are the widgets
    // (step 9), the same HTML for every company, and the skill files (step 10),
    // which have their own test above. Guessed URIs, in the shapes
    // earlier steps and later ones use, must return nothing of the victim.
    const uris = [
      `notes://${victim.orgId}/1`,
      `note://${victim.userId}/1`,
      `stockroom://orgs/${victim.orgId}/orders/1`,
      `stockroom://orders/1`,
      `ui://stockroom/orders?org=${victim.orgId}`,
      `skill://${victim.orgId}/sales`,
    ];
    for (const uri of uris) {
      const response = await mcp(actor.token, "resources/read", { uri }, uri);
      const body = await response.text();
      expect(holds(body, victim.marker), uri).toBe(false);
      // None of these is a registered resource, so each is refused; a resource added later must still refuse.
      expect(JSON.parse(body), uri).toHaveProperty("error");
    }
    for (const [method, params] of [
      ["resources/list", {}],
      ["resources/templates/list", {}],
      ["prompts/list", {}],
      ["prompts/get", { name: "sales_report", arguments: { orgId: victim.orgId } }],
    ] as const) {
      const body = await (await mcp(actor.token, method, params, "name" in params ? params.name : undefined)).text();
      expect(holds(body, victim.marker), method).toBe(false);
      expect(body, method).not.toContain(victim.orgId);
      expect(body, method).not.toContain(victim.userId);
      const parsed = JSON.parse(body.replace(/^[\s\S]*?data: /, "").split("\n")[0] || body) as { result?: Record<string, unknown[]> };
      for (const [key, list] of Object.entries(parsed.result ?? {})) {
        if (!Array.isArray(list)) continue;
        // resources/list may hold the widgets and nothing else, and resources/templates/list only the
        // skills extension's skill:// template (step 10), which names no company; every other list stays empty.
        const allowed =
          method === "resources/list" && key === "resources" ? WIDGET_URIS
          : method === "resources/templates/list" && key === "resourceTemplates" ? ["skill://{+path}"]
          : [];
        const ids = (list as { uri?: string; uriTemplate?: string }[]).map((item) => item.uri ?? item.uriTemplate).sort();
        expect(ids, method).toEqual(allowed);
      }
    }
    // Reading each widget as the actor gives the same HTML everyone gets, with nothing of the victim in it.
    for (const uri of WIDGET_URIS) {
      const body = await (await mcp(actor.token, "resources/read", { uri }, uri)).text();
      expect(holds(body, victim.marker), uri).toBe(false);
      expect(body, uri).not.toContain(victim.orgId);
    }
  });
});

describe("a query with its WHERE clause removed", () => {
  /** Every tool query, with each "org_id = $1" filter replaced by a test that is always true. */
  function strippedQueries(orgId: string) {
    const all: [string, string, unknown[]][] = [
      ...Object.entries(QUESTIONS).map(([name, q]) => [`QUESTIONS.${name}`, q.sql, [orgId, null, null, 50].slice(0, parameterCount(q.sql))] as [string, string, unknown[]]),
      ...Object.entries(COMPARISONS).flatMap(([name, c]) => [
        [`COMPARISONS.${name}.flat`, c.flatSql, [orgId]] as [string, string, unknown[]],
        [`COMPARISONS.${name}.normalized`, c.normalizedSql, [orgId]] as [string, string, unknown[]],
      ]),
      ["SCHEMA_COUNTS_SQL", salesTools.SCHEMA_COUNTS_SQL, [orgId]],
      ["LIST_ORDERS_SQL", orderTools.LIST_ORDERS_SQL, [orgId, null, null, null, null, null, null, 51]],
      ["MATCHING_TOTALS_SQL", orderTools.MATCHING_TOTALS_SQL, [orgId, null, null, null, null]],
      ["FIND_CUSTOMER_SQL", orderTools.FIND_CUSTOMER_SQL, [orgId, `${markerA} customer`]],
      ["FIND_PRODUCTS_SQL", orderTools.FIND_PRODUCTS_SQL, [orgId, [`${markerA} product`.toLowerCase(), `${markerB} product`.toLowerCase()]]],
      ["GET_SETTINGS_SQL", settings.GET_SETTINGS_SQL, [orgId]],
      ["ORDER_FORM_CUSTOMERS_SQL", orderTools.ORDER_FORM_CUSTOMERS_SQL, [orgId, orderTools.FORM_LIMIT + 1]],
      ["ORDER_FORM_PRODUCTS_SQL", orderTools.ORDER_FORM_PRODUCTS_SQL, [orgId, orderTools.FORM_LIMIT + 1]],
      // Searches for the other company's own words, so only the filter could keep its rows out.
      ["SEARCH_PASSAGES_SQL", policyTools.SEARCH_PASSAGES_SQL, [orgId, toVectorLiteral(testEmbed(`${markerA} rule`)), TEST_MODEL]],
      ["SEARCH_PASSAGES_SQL (B)", policyTools.SEARCH_PASSAGES_SQL, [orgId, toVectorLiteral(testEmbed(`${markerB} rule`)), TEST_MODEL]],
      ["PASSAGE_MODELS_SQL", policyTools.PASSAGE_MODELS_SQL, [orgId]],
      ["SEARCH_PRODUCTS_SQL", policyTools.SEARCH_PRODUCTS_SQL, [orgId, toVectorLiteral(testEmbed(`${markerA} description`)), TEST_MODEL, 10]],
      ["SEARCH_PRODUCTS_SQL (B)", policyTools.SEARCH_PRODUCTS_SQL, [orgId, toVectorLiteral(testEmbed(`${markerB} description`)), TEST_MODEL, 10]],
      ["PRODUCT_MODELS_SQL", policyTools.PRODUCT_MODELS_SQL, [orgId]],
      // The other company's own words, which its product name and description contain.
      ["SEARCH_PRODUCT_WORDS_SQL", policyTools.SEARCH_PRODUCT_WORDS_SQL, [orgId, `${markerA} description`, 10]],
      ["SEARCH_PRODUCT_WORDS_SQL (B)", policyTools.SEARCH_PRODUCT_WORDS_SQL, [orgId, `${markerB} description`, 10]],
      ["RECENT_EVENTS_SQL", eventOutbox.RECENT_EVENTS_SQL, [orgId, null, 50]],
      ["POLL_EVENTS_SQL", eventOutbox.POLL_EVENTS_SQL, [orgId, "order.created", "0", 50]],
    ];
    // "$1::text is not null" keeps $1 in the statement (Postgres needs its type) but filters nothing.
    return all.map(([name, sql, values]) => {
      const stripped = sql.replace(/\b(?:\w+\.)?org_id\s*=\s*\$1\b/g, "$1::text is not null");
      return { name, sql: stripped, values, changed: stripped !== sql };
    });
  }

  it("removes the company filter from every tool query it tests", () => {
    const unchanged = strippedQueries("x").filter((q) => !q.changed).map((q) => q.name);
    expect(unchanged).toEqual([]);
  });

  it.each([
    ["A's company set, on B's own database", () => ({ actor: A, victim: B })],
    ["B's company set, on the shared database that holds A", () => ({ actor: B, victim: A })],
  ])("still shows nothing of the other company: %s", async (_label, who) => {
    const { actor, victim } = who();
    // As the connector role (no BYPASSRLS), on the database that holds the victim's rows,
    // in a transaction for the actor's company. Row-level security is the only lock left.
    const found = await inTenantTransaction(
      actor.orgId,
      victim.connector,
      async (client) => {
        const leaks: string[] = [];
        for (const q of strippedQueries(actor.orgId)) {
          await client.query("savepoint q");
          try {
            const { rows } = await client.query(q.sql, q.values);
            if (holds(rows, victim.marker)) leaks.push(q.name);
            await client.query("release savepoint q");
          } catch (error) {
            // A query the connector may not run at all (a staging table it has no
            // right to) is blocked too; anything else is a broken test.
            await client.query("rollback to savepoint q");
            if (!(error as Error).message.includes("permission denied")) throw error;
          }
        }
        // And the plainest form: whole tables, no WHERE at all.
        for (const table of ["customers", "products", "orders", "order_items", "company_settings", "staging.flat_sales"]) {
          const { rows } = await client.query<{ n: number }>(`select count(*)::int as n from ${table} where org_id <> $1::text`, [actor.orgId]);
          if (rows[0].n > 0) leaks.push(`${table}: ${rows[0].n} other-company rows`);
        }
        return leaks;
      },
      { readOnly: true },
    );
    expect(found).toEqual([]);
  });

  it("does see the rows with no company filter when the company is the victim (control)", async () => {
    // Proves the stripped queries really read the victim's database: set to B, on B's database, B's marker shows.
    const seen = await inTenantTransaction(B.orgId, B.connector, async (client) => {
      const { rows } = await client.query("select name from customers");
      return holds(rows, markerB);
    }, { readOnly: true });
    expect(seen).toBe(true);
  });
});

describe("switching to a company the user doesn't belong to", () => {
  it("is refused at sign-in, and the token keeps its own company", async () => {
    const response = await exports.default.fetch(`${ORIGIN}/api/auth/organization/set-active`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN, cookie: A.cookie },
      body: JSON.stringify({ organizationId: B.orgId }),
    });
    await response.text();
    expect(response.ok).toBe(false);

    const fresh = await connect(A.cookie);
    expect((await callTool(fresh, "who_am_i")).structuredContent.orgId).toBe(A.orgId);
  });

  it("can't be done with a header, a tool argument or list_my_companies", async () => {
    // A header naming B is ignored: the company comes only from the token.
    const response = await exports.default.fetch(`${ORIGIN}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": "tools/call",
        "mcp-name": "list_orders",
        authorization: `Bearer ${A.token}`,
        "x-tenant-id": B.orgId,
        "x-org-id": B.orgId,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "list_orders",
          arguments: { limit: 50 },
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "0.0.0" },
            "io.modelcontextprotocol/clientCapabilities": {},
            orgId: B.orgId,
          },
        },
      }),
    });
    const body = await response.text();
    expect(holds(body, markerB)).toBe(false);
    expect(holds(body, markerA)).toBe(true);

    expect((await callTool(A.token, "list_orders", { orgId: B.orgId })).isError).toBe(true);
    const companies = (await callTool(A.token, "list_my_companies")).structuredContent.companies;
    expect(companies).toHaveLength(1);
    expect((await callTool(A.token, "who_am_i")).structuredContent.orgId).toBe(A.orgId);
  });
});

describe("access after removal", () => {
  it.each([
    ["the shared company (A)", () => A],
    ["the dedicated company (B)", () => B],
  ])("ends on the next call in %s", async (_label, company) => {
    const owner = company();
    const person = await signUp("removed");
    // Move the person into the company and connect them to it.
    await env.DB.prepare(`delete from "member" where "userId" = ?`).bind(person.userId).run();
    await env.DB.prepare(`insert into "member" ("id", "organizationId", "userId", "role", "createdAt") values (?, ?, ?, 'member', ?)`)
      .bind(crypto.randomUUID(), owner.orgId, person.userId, Date.now())
      .run();
    const token = await connect(person.cookie);
    expect(holds((await callTool(token, "list_orders", { limit: 50 })).structuredContent, owner.marker)).toBe(true);

    expect((await callTool(owner.token, "remove_member", { email: await emailOf(person.userId) })).isError).toBeFalsy();

    for (const [method, params, name] of [
      ["tools/call", { name: "list_orders", arguments: {} }, "list_orders"],
      ["tools/call", { name: "get_company_settings", arguments: {} }, "get_company_settings"],
      ["tools/list", {}, undefined],
      ["resources/list", {}, undefined],
      ["prompts/list", {}, undefined],
    ] as const) {
      const response = await mcp(token, method, params, name);
      const body = await response.text();
      expect(response.status, method).toBe(403);
      expect(holds(body, owner.marker), method).toBe(false);
    }
  });
});
