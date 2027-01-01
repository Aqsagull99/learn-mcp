import { createRequestStateCodec } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { bindingOf } from "../src/confirm";
import { seedSales } from "./fixture";
import { asOwnerFor } from "./test-env";
import { callOnce, callTool, companyOf, mcp, signToken, signUp } from "./oauth";

// Confirmations (step 16, risk 1 in SECURITY.md). Each refusal test changes one
// thing and keeps the rest right, so it can only pass because of that one check.

const FORMS = { elicitation: { form: {} } };
const CHANGE = { sales_threshold: 5000 };
const yes = (typed = "change") => ({ confirm: { action: "accept", content: { typed } } });

let sara: string; // user ids
let bilal: string;
let orgId: string;
let otherOrg: string;
let admin: string; // tokens, all for the same connected app
let secondAdmin: string;
let elsewhere: string;

const join = (userId: string, org: string) =>
  env.DB.prepare(`insert into "member" ("id", "organizationId", "userId", "role", "createdAt") values (?, ?, ?, 'admin', ?)`)
    .bind(crypto.randomUUID(), org, userId, new Date().toISOString())
    .run();

beforeAll(async () => {
  sara = (await signUp("confirm-sara")).userId;
  bilal = (await signUp("confirm-bilal")).userId;
  orgId = await companyOf(sara);
  otherOrg = await companyOf(bilal);
  await seedSales(orgId);
  await join(bilal, orgId);
  await join(sara, otherOrg);
  admin = await signToken({ sub: sara, org_id: orgId });
  secondAdmin = await signToken({ sub: bilal, org_id: orgId });
  elsewhere = await signToken({ sub: sara, org_id: otherOrg });
});

// Both companies start with the same settings, so the message is the same in both.
beforeEach(async () => {
  for (const org of [orgId, otherOrg]) await setThreshold(org, 1000);
});

const setThreshold = (org: string, value: number) =>
  asOwnerFor(org, (client) =>
    client.query(
      `insert into company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_by) values ($1, 'PKR', 7, $2, 'test')
       on conflict (org_id) do update set currency = 'PKR', fiscal_year_start_month = 7, sales_threshold = excluded.sales_threshold`,
      [org, value],
    ),
  );
const threshold = (org = orgId) =>
  asOwnerFor(org, async (client) => Number((await client.query("select sales_threshold from company_settings where org_id = $1", [org])).rows[0].sales_threshold));

/** One tools/call from a client that can show forms. */
async function formCall(token: string, name: string, args: Record<string, unknown>, retry: Record<string, unknown> = {}) {
  const response = await mcp(token, "tools/call", { name, arguments: args, ...retry }, name, FORMS);
  // `any` because the answer is either a tool result or an input_required result.
  return ((await response.json()) as { result: any }).result;
}
const ask = async (token = admin, args: Record<string, unknown> = CHANGE) => (await formCall(token, "update_company_settings", args)).requestState as string;
const retry = (token: string, requestState: string | undefined, args: Record<string, unknown> = CHANGE, inputResponses: unknown = yes()) =>
  formCall(token, "update_company_settings", args, { inputResponses, ...(requestState === undefined ? {} : { requestState }) });
const tokenIn = (result: { content: { text: string }[] }) => result.content[0].text.match(/confirmation_token: (\S+)$/)?.[1] as string;

async function expectRefused(result: any, org = orgId) {
  expect(result.isError).toBe(true);
  expect(result.content[0].text).toContain("that confirmation isn't valid");
  expect(await threshold(org)).toBe(1000);
}

describe("a client that can show forms", () => {
  it("gets a form that says exactly what will happen, and nothing changes yet", async () => {
    const result = await formCall(admin, "update_company_settings", CHANGE);
    expect(result.resultType).toBe("input_required");
    const { method, params } = result.inputRequests.confirm;
    expect(method).toBe("elicitation/create");
    expect(params.mode).toBe("form");
    expect(params.message).toContain("large-sale threshold from 1000 to 5000");
    expect(Object.keys(params.requestedSchema.properties)).toEqual(["typed"]);
    expect(params.requestedSchema.properties.typed.title).toBe("Type change to confirm");
    expect(await threshold()).toBe(1000);
  });

  it("runs the tool once the user types the word", async () => {
    const result = await retry(admin, await ask());
    expect(result.isError).toBeFalsy();
    expect(await threshold()).toBe(5000);
  });

  it("changes nothing when the user declines, cancels or types something else", async () => {
    for (const answer of [{ confirm: { action: "decline" } }, { confirm: { action: "cancel" } }, yes("yes"), {}]) {
      const result = await retry(admin, await ask(), CHANGE, answer);
      expect(result.isError, JSON.stringify(answer)).toBe(true);
      expect(result.content[0].text).toContain("Nothing was changed");
      expect(await threshold()).toBe(1000);
    }
  });
});

describe("a retry is refused when its state", () => {
  it("is missing", async () => expectRefused(await retry(admin, undefined)));

  it("was changed", async () => {
    const [version, body, seal] = (await ask()).split(".");
    const payload = JSON.parse(atob(body.replace(/-/g, "+").replace(/_/g, "/")));
    const later = btoa(JSON.stringify({ ...payload, exp: payload.exp + 3600 })).replace(/=+$/, "");
    await expectRefused(await retry(admin, `${version}.${later}.${seal}`));
    await expectRefused(await retry(admin, "not a state"));
  });

  it("has expired (and the same state, not expired, works)", async () => {
    const message = "This changes your company's settings for every member: large-sale threshold from 1000 to 5000. The old values are not kept.";
    const bind = () => bindingOf({ orgId, userId: sara }, "test-client", "form", { tool: "update_company_settings", args: CHANGE, message });
    const sealed = (ttlSeconds: number) =>
      createRequestStateCodec({ key: env.CONFIRMATION_SECRET, ttlSeconds, bind }).mint({ id: crypto.randomUUID() }, {} as never);
    await expectRefused(await retry(admin, await sealed(-5)));
    expect((await retry(admin, await sealed(60))).isError).toBeFalsy();
  });

  it("was given for other arguments", async () => expectRefused(await retry(admin, await ask(), { sales_threshold: 1 })));

  it("was given for another tool", async () => {
    await callOnce(admin, "add_to_draft", { customer: "Shop A" });
    await expectRefused(await formCall(admin, "clear_draft", {}, { requestState: await ask(), inputResponses: yes("delete") }));
    expect((await callOnce(admin, "view_draft")).structuredContent.customer).toBe("Shop A");
  });

  it("was given to another admin of the same company", async () => expectRefused(await retry(secondAdmin, await ask(admin))));

  it("was given in another company, even to the same person", async () => {
    const state = await ask(admin);
    await expectRefused(await retry(elsewhere, state), otherOrg);
    // The state itself was good: it still works where it was given.
    expect((await retry(admin, state)).isError).toBeFalsy();
  });

  it("was given to another connected app", async () => {
    const otherApp = await signToken({ sub: sara, org_id: orgId, azp: "another-client" });
    await expectRefused(await retry(otherApp, await ask(admin)));
  });

  it("was used already", async () => {
    const state = await ask();
    expect((await retry(admin, state)).isError).toBeFalsy();
    await setThreshold(orgId, 1000);
    await expectRefused(await retry(admin, state));
  });

  it("was given before the thing it changes was changed by someone else", async () => {
    const state = await ask();
    await setThreshold(orgId, 2000);
    expect((await retry(admin, state)).isError).toBe(true);
    expect(await threshold()).toBe(2000);
  });
});

describe("a client that can't show forms", () => {
  it("gets a summary and a token, and the second call must send the token back", async () => {
    const first = await callOnce(admin, "update_company_settings", CHANGE);
    expect(first.isError).toBe(true);
    expect(first.content[0].text).toContain("Not done yet");
    expect(first.content[0].text).toContain("from 1000 to 5000");
    expect(await threshold()).toBe(1000);
    expect((await callOnce(admin, "update_company_settings", { ...CHANGE, confirmation_token: tokenIn(first) })).isError).toBeFalsy();
    expect(await threshold()).toBe(5000);
  });

  it("is refused with a token that was made up, used, for other arguments, or from another user or company", async () => {
    const send = (token: string, sealed: string, args: Record<string, unknown> = CHANGE) =>
      callOnce(token, "update_company_settings", { ...args, confirmation_token: sealed });
    const sealed = tokenIn(await callOnce(admin, "update_company_settings", CHANGE));
    await expectRefused(await send(admin, "v1.made.up"));
    await expectRefused(await send(admin, sealed, { sales_threshold: 1 }));
    await expectRefused(await send(secondAdmin, sealed));
    await expectRefused(await send(elsewhere, sealed), otherOrg);
    expect((await send(admin, sealed)).isError).toBeFalsy();
    await setThreshold(orgId, 1000);
    await expectRefused(await send(admin, sealed));
  });

  it("can't use its token to skip the form in a client that has one", async () => {
    const sealed = tokenIn(await callOnce(admin, "update_company_settings", CHANGE));
    await expectRefused(await formCall(admin, "update_company_settings", { ...CHANGE, confirmation_token: sealed }));
    await expectRefused(await retry(admin, sealed));
  });
});

describe("which tools ask", () => {
  it("is every tool marked destructive, plus the ones that add something permanent", async () => {
    const { result } = (await (await mcp(admin, "tools/list", {})).json()) as {
      result: { tools: { name: string; annotations?: { destructiveHint?: boolean }; inputSchema: { properties?: object } }[] };
    };
    const destructive = result.tools.filter((t) => t.annotations?.destructiveHint).map((t) => t.name);
    const asking = result.tools.filter((t) => "confirmation_token" in (t.inputSchema.properties ?? {})).map((t) => t.name);
    expect(asking.sort()).toEqual([...destructive, "approve_report", "bulk_import_orders", "create_order", "invite_member", "submit_draft"].sort());
  });

  it("asks before each kind of change, naming what will be lost", async () => {
    const playbook = (target: number) => ({ monthly_sales_target: target, product_terms: "Payment in 30 days.", signoff_steps: ["Owner approves."] });
    const policy = (rule: string) => ({ document_id: "returns", text: `# Returns\n1. ${rule}` });
    expect((await callTool(admin, "update_company_playbook", playbook(1))).isError).toBeFalsy();
    expect((await callTool(admin, "add_policy_document", policy("No returns."))).isError).toBeFalsy();
    await callOnce(admin, "add_to_draft", { customer: "Shop A", items: [{ product: "Green Tea", quantity: 2 }] });
    const email = (await env.DB.prepare(`select "email" from "user" where "id" = ?`).bind(bilal).first<{ email: string }>())!.email;

    for (const [tool, args, word, says] of [
      ["update_company_playbook", playbook(2), "replace", "from 1 to 2"],
      ["add_policy_document", policy("Returns within 7 days."), "returns", "1 rule(s) are deleted"],
      ["clear_draft", {}, "delete", "Green Tea x2"],
      ["submit_draft", {}, "record", "an order for Shop A"],
      ["create_order", { customer: "Shop A", items: [{ product: "Crisps", quantity: 3 }] }, "record", "Crisps x3 at"],
      ["remove_member", { email }, email, "confirm-bilal"],
      ["invite_member", { email: "new@example.com", role: "admin" }, "new@example.com", "as an admin"],
      ["bulk_import_orders", { csv: "order_ref,order_date,customer,product,quantity,unit_price\nA-1,2026-03-01,Shop A,Green Tea,1," }, "import", "1 order(s)"],
    ] as const) {
      const { params } = (await formCall(admin, tool, args)).inputRequests.confirm;
      expect(params.message, tool).toContain(says);
      expect(params.requestedSchema.properties.typed.title, tool).toBe(`Type ${word} to confirm`);
    }
    // Asking changed nothing.
    expect((await callOnce(admin, "view_draft")).structuredContent.items).toHaveLength(1);
    expect((await callOnce(secondAdmin, "who_am_i")).structuredContent.role).toBe("admin");
  });

  it("doesn't record an order at a price the user didn't agree to", async () => {
    const args = { customer: "Shop A", items: [{ product: "Crisps", quantity: 3 }] };
    const orders = () =>
      asOwnerFor(orgId, async (client) => (await client.query("select count(*)::int as n from orders where org_id = $1", [orgId])).rows[0].n as number);
    const before = await orders();
    const { requestState } = await formCall(admin, "create_order", args);
    await asOwnerFor(orgId, (client) => client.query("update products set list_price = list_price + 1 where org_id = $1 and name = 'Crisps'", [orgId]));
    const refused = await formCall(admin, "create_order", args, { requestState, inputResponses: yes("record") });
    expect(refused.isError).toBe(true);
    expect(await orders()).toBe(before);
  });

  it("starts one import when the same yes is sent twice at the same moment", async () => {
    const args = { csv: "order_ref,order_date,customer,product,quantity,unit_price\nB-1,2026-03-01,Shop A,Green Tea,1," };
    const { requestState } = await formCall(admin, "bulk_import_orders", args);
    const send = () => formCall(admin, "bulk_import_orders", args, { requestState, inputResponses: yes("import") });
    const results = await Promise.all([send(), send()]);
    expect(results.filter((r) => !r.isError)).toHaveLength(1);
    const count = await asOwnerFor(orgId, async (client) => (await client.query("select count(*)::int as n from imports where org_id = $1", [orgId])).rows[0].n);
    expect(count).toBe(1);
  });
});
