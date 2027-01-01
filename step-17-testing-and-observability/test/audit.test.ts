import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { readRpc } from "../src/audit";
import { EVENTS_QUEUE, type EventQueueMessage, sweepOutbox } from "../src/event-outbox";
import { IMPORT_QUEUE } from "../src/import-consumer";
import { planImport, toMessages } from "../src/import-shapes";
import worker from "../src/index";
import { SCOPES } from "../src/scopes";
import { DEFAULT_CALLS_PER_MINUTE, MAX_WEBHOOKS_PER_PERSON, ownerOf, userStateFor } from "../src/user-state";
import { seedSales } from "./fixture";
import { callOnce, callTool, companyOf, mcp, ORIGIN, signToken, signUp } from "./oauth";
import { asOwnerFor } from "./test-env";
import { withWillingEndpoint } from "./webhook-endpoint";

// The audit log and the limit on every request (step 16, risks 5, 6 and 7 in SECURITY.md).

let admin = "";
let member = "";
let orgId = "";
let adminId = "";
let memberId = "";

beforeAll(async () => {
  adminId = (await signUp("audit-admin")).userId;
  orgId = await companyOf(adminId);
  await seedSales(orgId);
  memberId = (await signUp("audit-member")).userId;
  await env.DB.prepare(`update "member" set "organizationId" = ?, "role" = 'member' where "userId" = ?`).bind(orgId, memberId).run();
  admin = await signToken({ sub: adminId, org_id: orgId });
  member = await signToken({ sub: memberId, org_id: orgId });
});
afterEach(() => vi.restoreAllMocks());

type Line = Record<string, unknown>;

/** Runs the work and returns the audit lines it wrote. */
async function auditOf(work: () => Promise<unknown>): Promise<Line[]> {
  const written = vi.spyOn(console, "log").mockImplementation(() => {});
  await work();
  const lines = written.mock.calls.map(([text]) => String(text)).filter((text) => text.startsWith("{")).map((text) => JSON.parse(text) as Line);
  written.mockRestore();
  return lines.filter((line) => line.event === "audit");
}

describe("the audit log", () => {
  it("records who called which tool, when and with what result, and nothing else", async () => {
    const lines = await auditOf(() => callOnce(admin, "list_orders", { customer: "Shop A" }));
    expect(lines).toEqual([
      {
        event: "audit",
        at: expect.stringMatching(/^\d{4}-\d\d-\d\dT.*Z$/),
        orgId,
        userId: adminId,
        via: "mcp",
        action: "list_orders",
        result: "ok",
        requestId: expect.stringMatching(/^[0-9a-f-]{36}$/),
        app: "test-client",
        ms: expect.any(Number),
      },
    ]);
  });

  it("says how each call ended, also when nothing ran", async () => {
    const readOnly = await signToken({ sub: adminId, org_id: orgId, scope: SCOPES.read });
    const cases: [string, () => Promise<unknown>][] = [
      ["asked_to_confirm", () => callOnce(admin, "invite_member", { email: "new@example.com" })],
      ["forbidden", () => callOnce(member, "invite_member", { email: "new@example.com" })],
      ["refused", () => callOnce(admin, "list_orders", { from: "not a date" })],
      ["missing_scope", () => mcp(readOnly, "tools/call", { name: "clear_draft", arguments: {} }, "clear_draft")],
      ["asked_to_confirm", () => mcp(admin, "tools/call", { name: "invite_member", arguments: { email: "new@example.com" } }, "invite_member", { elicitation: { form: {} } })],
      ["error_-32602", () => mcp(admin, "tools/call", { name: "no_such_tool", arguments: {} }, "no_such_tool")],
    ];
    for (const [result, call] of cases) {
      const lines = await auditOf(call);
      expect(lines.map((line) => line.result), result).toEqual([result]);
    }
  });

  it("never holds an argument, an email or text the client chose", async () => {
    const lines = await auditOf(async () => {
      await callOnce(admin, "invite_member", { email: "private.person@example.com" });
      await callOnce(admin, "list_orders", { customer: "Secret Customer" });
      await mcp(admin, "tools/call", { name: "Ali <ali@example.com> 0300-1234567", arguments: {} }, "x");
    });
    expect(lines).toHaveLength(3);
    expect(JSON.stringify(lines)).not.toMatch(/private|@example|Secret Customer|0300/);
    expect(readRpc({ method: "ali@example.com", id: {} })).toEqual({ id: null, method: "unknown" });
  });

  it("records a removed person who is still trying, and an invitation that was refused", async () => {
    const gone = await signToken({ sub: "user_gone", org_id: orgId });
    expect(await auditOf(() => mcp(gone, "tools/list", {}))).toMatchObject([{ orgId, userId: "user_gone", action: "connect", result: "not_a_member" }]);

    const { userId, cookie } = await signUp("audit-invitee");
    const accept = () =>
      exports.default.fetch(`${ORIGIN}/accept-invitation`, { method: "POST", headers: { origin: ORIGIN, cookie, "content-type": "application/json" }, body: JSON.stringify({ invitationId: "nope" }) });
    expect(await auditOf(accept)).toMatchObject([{ userId, via: "web", action: "accept_invitation", result: "refused" }]);
  });
});

describe("the audit log of work in the background", () => {
  /** Hands messages to the Worker's own queue handler. */
  async function deliver(queue: string, bodies: unknown[]) {
    const batch = createMessageBatch(queue, bodies.map((body, i) => ({ id: `m-${i}-${crypto.randomUUID()}`, timestamp: new Date(), attempts: 1, body })));
    await worker.queue(batch as MessageBatch<never>, env);
    await getQueueResult(batch, createExecutionContext());
  }

  it("names the person an import runs for, and says when their right was gone", async () => {
    const plan = planImport("order_ref,order_date,customer,product,quantity,unit_price\nAU-1,2026-03-01,Shop A,Green Tea,1,");
    const run = async (userId: string) => {
      const importId = crypto.randomUUID();
      await asOwnerFor(orgId, (client) =>
        client.query("insert into imports (org_id, import_id, created_by, total_rows, total_orders) values ($1, $2, $3, 1, 1)", [orgId, importId, userId]),
      );
      return { importId, lines: await auditOf(() => deliver(IMPORT_QUEUE, toMessages(plan.orders, importId, { orgId, userId, requestId: "req_audit" }))) };
    };
    const allowed = await run(adminId);
    expect(allowed.lines).toMatchObject([
      { orgId, userId: adminId, via: "background", action: "import_orders", result: "ok", requestId: "req_audit", importId: allowed.importId, imported: 1, failed: 0 },
    ]);
    expect(JSON.stringify(allowed.lines)).not.toContain("Shop A");
    // A plain member, as an admin is after a demotion.
    expect((await run(memberId)).lines).toMatchObject([{ userId: memberId, action: "import_orders", result: "forbidden", imported: 0 }]);
  });

  it("records a webhook being added, the data that left for it, and the sweep under its own identity", async () => {
    // The queue is down for this order, so its event waits for the scheduled sweep.
    const sent: EventQueueMessage[] = [];
    const send = vi.spyOn(env.EVENTS, "send").mockRejectedValue(new Error("queue down"));
    const url = "https://hooks.example.com/path-with-a-key";
    const secret = `whsec_${btoa("audit-test-signing-key-012345678")}`;
    const subscribed = await auditOf(() =>
      withWillingEndpoint(() => mcp(admin, "events/subscribe", { name: "order.created", arguments: {}, delivery: { mode: "webhook", url, secret }, cursor: null })),
    );
    expect(subscribed).toMatchObject([{ userId: adminId, action: "events/subscribe", result: "ok" }]);
    expect((await callTool(admin, "create_order", { customer: "Shop A", items: [{ product: "Cake", quantity: 1 }] })).isError).toBeFalsy();

    send.mockImplementation(async (body) => {
      sent.push(body as EventQueueMessage);
      return { metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } } as never;
    });
    const swept = (await auditOf(() => sweepOutbox(env.DB))).filter((line) => line.orgId === orgId);
    expect(swept).toMatchObject([{ userId: "service:events", via: "background", action: "republish_events", result: "ok" }]);

    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 200 }));
    const delivered = await auditOf(() => deliver(EVENTS_QUEUE, sent.filter((message) => message.tenant.orgId === orgId)));
    expect(delivered).toMatchObject([{ orgId, userId: adminId, via: "background", action: "webhook_delivery", result: "delivered", host: "hooks.example.com" }]);
    expect(JSON.stringify([...subscribed, ...delivered])).not.toMatch(/path-with-a-key|whsec|Shop A/);
  });

  it("keeps the id of a member who was removed, and not their email", async () => {
    const { userId } = await signUp("audit-removed");
    await env.DB.prepare(`update "member" set "organizationId" = ?, "role" = 'member' where "userId" = ?`).bind(orgId, userId).run();
    const email = await env.DB.prepare('select "email" from "user" where "id" = ?').bind(userId).first<string>("email");
    const written = vi.spyOn(console, "log").mockImplementation(() => {});
    expect((await callTool(admin, "remove_member", { email })).isError).toBeFalsy();
    const text = written.mock.calls.map(([line]) => String(line)).join("\n");
    expect(text).toContain('"event":"member_removed"');
    expect(text).toContain(`"removedUserId":"${userId}"`);
    expect(text).not.toContain(String(email));
  });
});

describe("the limit on every request", () => {
  const person = (user: string) => ({ orgId, userId: user, role: "member", tier: "shared", requestId: "req_limit" }) as const;

  /** Uses up one person's allowance. */
  async function useUp(user: string) {
    const ctx = person(user);
    let calls = 0;
    while ((await userStateFor(ctx).takeCallSlot(ownerOf(ctx))) === 0) if (++calls > 1000) throw new Error("The limiter never said no.");
  }

  it("allows exactly the limit in a minute, then says how long to wait, also when calls arrive together", async () => {
    expect(Number(env.CALLS_PER_MINUTE)).toBe(DEFAULT_CALLS_PER_MINUTE);
    const ctx = person("user_exact");
    const start = Date.UTC(2026, 11, 31, 10, 0, 0);
    const take = (at: number) => userStateFor(ctx).takeCallSlot(ownerOf(ctx), at);
    const together = await Promise.all(Array.from({ length: DEFAULT_CALLS_PER_MINUTE + 30 }, () => take(start)));
    expect(together.filter((wait) => wait === 0)).toHaveLength(DEFAULT_CALLS_PER_MINUTE);
    expect(await take(start + 20_000)).toBe(40);
    expect(await take(start + 60_000)).toBe(0);
  });

  it("refuses reads, polls and listings past the limit, records it, and leaves other people alone", async () => {
    await useUp(memberId);
    const lines = await auditOf(async () => {
      const read = await callOnce(member, "list_orders");
      expect(read.isError).toBe(true);
      expect(read.content[0].text).toMatch(/^Rate limit reached/);
      for (const [method, params] of [["events/poll", { name: "order.created" }], ["tools/list", {}]] as const) {
        const response = await mcp(member, method, params);
        expect(response.status, method).toBe(429);
        expect(response.headers.get("retry-after")).toMatch(/^[1-6]?\d$/);
        expect(await response.json()).toMatchObject({ id: 1, error: { code: -32025 } });
      }
    });
    expect(lines.map((line) => line.result)).toEqual(["rate_limited", "rate_limited", "rate_limited"]);
    expect((await callOnce(admin, "list_orders")).isError).toBeFalsy();
  });

  it("can't be passed by sending several calls in one request", async () => {
    const response = await exports.default.fetch(`${ORIGIN}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${admin}` },
      body: JSON.stringify([1, 2].map((id) => ({ jsonrpc: "2.0", id, method: "tools/list", params: {} }))),
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { message: "Send one request at a time." } });
  });
});

describe("the cap on webhook subscriptions", () => {
  it("refuses one more than the cap, still renews an old one, and frees a place when one is removed or expires", async () => {
    const person = { orgId, userId: "user_webhooks", role: "member", tier: "shared", requestId: "req_cap" } as const;
    const state = userStateFor(person);
    const now = Date.now();
    const add = (id: string, at = now) =>
      state.subscribeWebhook(ownerOf(person), { id, name: "order.created", argumentsJson: "{}", url: `https://hooks.example.com/${id}`, secret: "test", startCursor: "0", refreshBefore: at + 60_000 }, at);
    for (let i = 0; i < MAX_WEBHOOKS_PER_PERSON; i++) expect(await add(`sub_${i}`)).not.toBeNull();
    expect(await add("sub_extra")).toBeNull();
    expect(await add("sub_0")).not.toBeNull();
    await state.removeWebhook(ownerOf(person), "sub_1");
    expect(await add("sub_extra")).not.toBeNull();
    expect(await add("sub_later")).toBeNull();
    expect(await add("sub_later", now + 61_000)).not.toBeNull();
  });
});
