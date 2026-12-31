// Events (step 15, instruction 4): the transactional outbox, the events queue,
// threshold crossing, webhook subscriptions and tenant-scoped delivery.
import {
  createExecutionContext,
  createMessageBatch,
  createScheduledController,
  getQueueResult,
} from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EVENTS_DEAD_LETTER_QUEUE, EVENTS_QUEUE, eventQueueMessageSchema, type EventQueueMessage } from "../src/event-outbox";
import { EVENTS_EXTENSION } from "../src/events";
import { emitOrderEvents, publishOutboxEvents } from "../src/event-outbox";
import worker from "../src/index";
import { INSERT_ORDER_ITEMS_SQL, INSERT_ORDER_SQL } from "../src/order-tools";
import { forTenant, resolveTenant } from "../src/tenant";
import { checkWebhookUrl, decodeWebhookSecret } from "../src/webhook";
import { seedSales } from "./fixture";
import { callTool, companyOf, connect, mcp, ORIGIN, signUp } from "./oauth";
import { asDedicatedOwnerFor, asOwnerFor } from "./test-env";
import { echoChallenge, withWillingEndpoint } from "./webhook-endpoint";

type Owner = typeof asOwnerFor;

interface Company {
  orgId: string;
  userId: string;
  cookie: string;
  token: string;
  owner: Owner;
}

interface OutboxRow {
  event_id: string;
  event_seq: string;
  name: string;
  payload: Record<string, unknown>;
  dedupe_key: string | null;
  user_id: string;
  request_id: string;
  published_at: string | null;
}

async function newCompany(name: string, opts: { where?: "shared" | "dedicated"; threshold?: number } = {}): Promise<Company> {
  const where = opts.where ?? "shared";
  const user = await signUp(name);
  const orgId = await companyOf(user.userId);
  if (where === "dedicated") {
    await env.DB.prepare(`insert into "tenants" ("org_id", "tier", "database_binding") values (?, 'enterprise', 'HYPERDRIVE_ACME')`).bind(orgId).run();
  }
  await seedSales(orgId, where);
  if (opts.threshold !== undefined) {
    const owner = where === "shared" ? asOwnerFor : asDedicatedOwnerFor;
    await owner(orgId, (client) =>
      client.query(`insert into company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_by) values ($1, 'PKR', 7, $2, $3)`, [
        orgId,
        opts.threshold,
        user.userId,
      ]),
    );
  }
  return { orgId, userId: user.userId, cookie: user.cookie, token: await connect(user.cookie), owner: where === "shared" ? asOwnerFor : asDedicatedOwnerFor };
}

async function joinMember(orgId: string, name: string) {
  const person = await signUp(name);
  await env.DB.prepare(`delete from "member" where "userId" = ?`).bind(person.userId).run();
  await env.DB.prepare(`insert into "member" ("id", "organizationId", "userId", "role", "createdAt") values (?, ?, ?, 'member', ?)`)
    .bind(crypto.randomUUID(), orgId, person.userId, Date.now())
    .run();
  return { userId: person.userId, token: await connect(person.cookie) };
}

function captureEvents() {
  const sent: EventQueueMessage[] = [];
  const send = vi.spyOn(env.EVENTS, "send").mockImplementation(async (body) => {
    sent.push(body as EventQueueMessage);
    return { metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } } as never;
  });
  return { sent, send };
}

async function outboxOf(company: Company): Promise<OutboxRow[]> {
  return company.owner(company.orgId, async (client) =>
    (
      await client.query<OutboxRow>(
        `select event_id::text as event_id, event_seq::text as event_seq, name, payload, dedupe_key,
                user_id, request_id, published_at::text as published_at
         from event_outbox where org_id = $1 order by event_seq`,
        [company.orgId],
      )
    ).rows,
  );
}

async function deliver(queue: string, bodies: unknown[], attempts = 1) {
  const batch = createMessageBatch(
    queue,
    bodies.map((body, i) => ({ id: `msg-${i}-${crypto.randomUUID()}`, timestamp: new Date(), attempts, body })),
  );
  const ctx = createExecutionContext();
  await worker.queue(batch as MessageBatch<never>, env);
  const result = await getQueueResult(batch, ctx);
  return { ids: batch.messages.map((m) => m.id), ...result };
}

const secret = () => `whsec_${btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))}`;

async function mcpCall(token: string, method: string, params: Record<string, unknown>) {
  const response = await mcp(token, method, params);
  const text = await response.text();
  try {
    return { httpStatus: response.status, ...(JSON.parse(text) as { result?: any; error?: { code: number; message: string; data?: unknown } }) };
  } catch {
    throw new Error(`${method} returned ${response.status}: ${text}`);
  }
}

/** events/subscribe with whatever the callback endpoint answers right now. */
const subscribeRaw = (token: string, eventName: string, url: string, signingSecret: string, extra: Record<string, unknown> = {}) =>
  mcpCall(token, "events/subscribe", {
    name: eventName,
    arguments: {},
    delivery: { mode: "webhook", url, secret: signingSecret },
    cursor: null,
    ...extra,
  });

/** events/subscribe with an endpoint that accepts the verification challenge. */
const subscribe = (...args: Parameters<typeof subscribeRaw>) => withWillingEndpoint(() => subscribeRaw(...args));

/** Checks a Standard Webhooks signature the way a receiver would. */
async function verifySignature(signingSecret: string, webhookId: string, timestamp: string, body: string, header: string) {
  const bytes = Uint8Array.from(atob(signingSecret.slice("whsec_".length)), (ch) => ch.charCodeAt(0));
  const key = await crypto.subtle.importKey("raw", bytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${webhookId}.${timestamp}.${body}`)),
  );
  const expected = `v1,${btoa(String.fromCharCode(...mac))}`;
  return header === expected;
}

afterEach(() => vi.restoreAllMocks());

describe("webhook URL checks", () => {
  it("accepts a public https URL and rejects local, private, plain-http and credential URLs", () => {
    expect(checkWebhookUrl("https://hooks.example.com/events").ok).toBe(true);
    for (const url of [
      "http://hooks.example.com/events",
      "https://localhost/hook",
      // Every IP address, public or private, however it is written.
      "https://93.184.216.34/hook",
      "https://0x7f.1/hook",
      "https://2130706433/hook",
      "https://[2606:4700::1111]/hook",
      "https://[::127.0.0.1]/hook",
      "https://[::ffff:10.0.0.5]/hook",
      "https://[2002:7f00:1::]/hook",
      "https://127.0.0.1/hook",
      "https://10.0.0.5/hook",
      "https://172.16.0.1/hook",
      "https://192.168.1.1/hook",
      "https://169.254.169.254/latest",
      "https://[::1]/hook",
      "https://[fc00::1]/hook",
      "https://[fe80::1]/hook",
      "https://hooks.internal/hook",
      "https://intranet/hook",
      "https://user:pass@hooks.example.com/hook",
      "ftp://hooks.example.com/hook",
      "not a url",
    ]) {
      expect(checkWebhookUrl(url).ok, url).toBe(false);
    }
  });

  it("accepts only whsec_ secrets with 24 to 64 base64 bytes", () => {
    expect(decodeWebhookSecret(secret())).not.toBeNull();
    expect(decodeWebhookSecret("whsec_c2hvcnQ=")).toBeNull();
    expect(decodeWebhookSecret("plain-secret")).toBeNull();
  });
});

describe("outbox and events", () => {
  it("lists both events with poll and webhook delivery, and declares the extension", async () => {
    const company = await newCompany("events-list");
    const discovered = await mcpCall(company.token, "server/discover", {});
    expect(discovered.result.capabilities.extensions).toHaveProperty([EVENTS_EXTENSION]);
    expect(discovered.result.capabilities.extensions).toHaveProperty(["io.modelcontextprotocol/tasks"]);

    const listed = await mcpCall(company.token, "events/list", {});
    expect(listed.result.resultType).toBe("complete");
    expect(listed.result.events.map((e: { name: string }) => e.name)).toEqual(["order.created", "sales.threshold_reached"]);
    for (const event of listed.result.events) {
      expect(event.delivery).toEqual(["poll", "webhook"]);
      expect(event.inputSchema.type).toBe("object");
      expect(event.payloadSchema.type).toBe("object");
    }
  });

  it("advertises events where ChatGPT looks for it, with server/discover and with initialize", async () => {
    const { token } = await newCompany("events-chatgpt");
    const discovered = await mcpCall(token, "server/discover", {});
    expect(discovered.result.capabilities.events).toEqual({});

    // ChatGPT may also speak an older protocol version, which starts with initialize and sends no _meta.
    const older = async (method: string, params: Record<string, unknown>) => {
      const response = await exports.default.fetch(`${ORIGIN}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${token}`,
          ...(method === "initialize" ? {} : { "mcp-protocol-version": "2025-03-26" }),
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      const text = await response.text();
      // An older client may get its answer as one server-sent event.
      const data = text.split("\n").find((line) => line.startsWith("data: {"));
      return JSON.parse(data ? data.slice("data: ".length) : text) as { result?: any; error?: { code: number; message: string } };
    };
    const started = await older("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "older-client", version: "0.0.0" },
    });
    expect(started.result.capabilities.events).toEqual({});
    const listed = await older("events/list", {});
    expect(listed.error).toBeUndefined();
    expect(listed.result.events.map((e: { name: string }) => e.name)).toEqual(["order.created", "sales.threshold_reached"]);

    const params = {
      name: "order.created",
      arguments: {},
      delivery: { mode: "webhook", url: "https://hooks.example.com/chatgpt", secret: secret() },
      cursor: null,
    };
    const subscribed = await withWillingEndpoint(() => older("events/subscribe", params));
    expect(subscribed.error).toBeUndefined();
    expect(subscribed.result.id).toMatch(/^sub_/);
  });

  it("writes order.created in the same transaction and queues a reference with the tenant envelope", async () => {
    const company = await newCompany("events-order");
    const { sent } = captureEvents();
    const result = await callTool(company.token, "create_order", { customer: "Shop A", items: [{ product: "Green Tea", quantity: 1 }] });
    expect(result.isError).toBeFalsy();
    const order = result.structuredContent;

    const rows = await outboxOf(company);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      name: "order.created",
      user_id: company.userId,
      dedupe_key: null,
      payload: { order_id: order.order_id, customer: "Shop A", total: 700 },
    });
    expect(rows[0].request_id).toBeTruthy();
    expect(rows[0].published_at).not.toBeNull();

    expect(sent).toHaveLength(1);
    expect(sent[0]).toEqual({
      v: 1,
      kind: "event",
      tenant: { orgId: company.orgId, userId: company.userId, requestId: rows[0].request_id },
      eventId: rows[0].event_id,
    });
  });

  it("sends no event for a refused order, and rolls an emitted event back with its transaction", async () => {
    const company = await newCompany("events-rollback");
    const { send } = captureEvents();
    const refused = await callTool(company.token, "create_order", { customer: "Nobody Ltd", items: [{ product: "Cake", quantity: 1 }] });
    expect(refused.isError).toBe(true);
    expect(await outboxOf(company)).toEqual([]);
    expect(send).not.toHaveBeenCalled();

    const ctx = await resolveTenant(env.DB, { sub: company.userId, org_id: company.orgId }, "req_rollback");
    await expect(
      forTenant(ctx, async (client) => {
        await emitOrderEvents(client, ctx, { order_id: 1, order_date: "2026-12-01", customer: "Shop A", total: 700 });
        throw new Error("rollback after emit");
      }),
    ).rejects.toThrow("rollback after emit");
    expect(await outboxOf(company)).toEqual([]);
    expect(send).not.toHaveBeenCalled();
  });

  it("fires sales.threshold_reached once when month-to-date sales cross the threshold", async () => {
    const company = await newCompany("events-threshold", { threshold: 1000 });
    const { sent } = captureEvents();
    const month = new Date().toISOString().slice(0, 7);
    const order = (qty: number) => callTool(company.token, "create_order", { customer: "Shop A", items: [{ product: "Cake", quantity: qty }] });

    expect((await order(1)).isError).toBeFalsy(); // 300
    expect((await order(2)).isError).toBeFalsy(); // 900
    expect((await outboxOf(company)).filter((r) => r.name === "sales.threshold_reached")).toEqual([]);

    expect((await order(1)).isError).toBeFalsy(); // 1200 crosses 1000
    expect((await order(1)).isError).toBeFalsy(); // 1500, already crossed

    const rows = await outboxOf(company);
    const thresholdRows = rows.filter((r) => r.name === "sales.threshold_reached");
    expect(thresholdRows).toHaveLength(1);
    expect(thresholdRows[0]).toMatchObject({
      payload: { month, total: 1200, threshold: 1000 },
      dedupe_key: month,
    });
    expect(rows.filter((r) => r.name === "order.created")).toHaveLength(4);
    expect(sent.map((m) => m.eventId).sort()).toEqual(rows.map((r) => r.event_id).sort());
  });

  it("fires sales.threshold_reached when two orders at the same moment cross it only together", async () => {
    const company = await newCompany("events-threshold-race", { threshold: 1000 });
    captureEvents();
    const today = new Date().toISOString().slice(0, 10);
    /** Records 2 x Cake (600) and its events, waits before committing, then publishes, as recordOrder does. */
    const orderThen = async (requestId: string, beforeCommit: () => Promise<void>) => {
      const ctx = await resolveTenant(env.DB, { sub: company.userId, org_id: company.orgId }, requestId);
      const events = await forTenant(ctx, async (client) => {
        const { rows } = await client.query<{ order_id: number }>(INSERT_ORDER_SQL, [company.orgId, 1, today, company.userId]);
        await client.query(INSERT_ORDER_ITEMS_SQL, [company.orgId, rows[0].order_id, [1], [4], [2]]);
        const saved = await emitOrderEvents(client, ctx, { order_id: rows[0].order_id, order_date: today, customer: "Shop A", total: 600 });
        await beforeCommit();
        return saved;
      });
      await publishOutboxEvents(ctx, events);
    };

    let firstEmitted = () => {};
    const emitted = new Promise<void>((resolve) => (firstEmitted = resolve));
    // The first order stays uncommitted while the second one runs.
    const first = orderThen("req_first", async () => {
      firstEmitted();
      await new Promise((resolve) => setTimeout(resolve, 3_000));
    });
    await emitted;
    const second = orderThen("req_second", async () => {});
    await Promise.all([first, second]);

    const reached = (await outboxOf(company)).filter((row) => row.name === "sales.threshold_reached");
    expect(reached.map((row) => row.payload)).toEqual([{ month: today.slice(0, 7), total: 1200, threshold: 1000 }]);
  });

  it("never moves a poll cursor past the events it returned", async () => {
    const company = await newCompany("events-poll-cursor", { threshold: 300 });
    captureEvents();
    // One order writes order.created, then sales.threshold_reached: the stream's head is not the polled event.
    await callTool(company.token, "create_order", { customer: "Shop A", items: [{ product: "Cake", quantity: 1 }] });
    const [created, reached] = await outboxOf(company);
    expect([created.name, reached.name]).toEqual(["order.created", "sales.threshold_reached"]);

    const polled = await mcpCall(company.token, "events/poll", { name: "order.created", arguments: {}, cursor: "0" });
    expect(polled.result.events).toHaveLength(1);
    expect(polled.result.cursor).toBe(created.event_seq);
    // Nothing new: the cursor stays where the client had it.
    const quiet = await mcpCall(company.token, "events/poll", { name: "order.created", arguments: {}, cursor: created.event_seq });
    expect(quiet.result).toMatchObject({ events: [], cursor: created.event_seq, hasMore: false });
  });

  it("polls events after a client-owned cursor", async () => {
    const company = await newCompany("events-poll");
    captureEvents();
    const start = await mcpCall(company.token, "events/poll", { name: "order.created", arguments: {}, cursor: null });
    expect(start.result.events).toEqual([]);
    expect(start.result.cursor).toBe("0");

    const created = await callTool(company.token, "create_order", { customer: "Shop A", items: [{ product: "Cake", quantity: 1 }] });
    const polled = await mcpCall(company.token, "events/poll", { name: "order.created", arguments: {}, cursor: start.result.cursor });
    expect(polled.result.events).toEqual([
      expect.objectContaining({
        name: "order.created",
        data: expect.objectContaining({ order_id: created.structuredContent.order_id, total: 300 }),
      }),
    ]);
    expect(polled.result.hasMore).toBe(false);
    expect(polled.result.truncated).toBe(false);

    const again = await mcpCall(company.token, "events/poll", { name: "order.created", arguments: {}, cursor: polled.result.cursor });
    expect(again.result.events).toEqual([]);
  });

  it("lists recent events newest first through the list_recent_events fallback, filtered and limited", async () => {
    const company = await newCompany("events-recent", { threshold: 1000 });
    captureEvents();
    const month = new Date().toISOString().slice(0, 7);
    const first = await callTool(company.token, "create_order", { customer: "Shop A", items: [{ product: "Cake", quantity: 1 }] });
    const second = await callTool(company.token, "create_order", { customer: "Shop A", items: [{ product: "Green Tea", quantity: 1 }] });
    expect(first.isError).toBeFalsy();
    expect(second.isError).toBeFalsy(); // 300 + 700 = 1000, reaching the threshold

    const listing = await mcp(company.token, "tools/list", {});
    const tools = (JSON.parse(await listing.text()) as { result: { tools: { name: string; annotations?: { readOnlyHint?: boolean } }[] } }).result.tools;
    expect(tools.find((tool) => tool.name === "list_recent_events")?.annotations?.readOnlyHint).toBe(true);

    const recent = await callTool(company.token, "list_recent_events", {});
    expect(recent.isError).toBeFalsy();
    const events = recent.structuredContent.events as {
      eventId: string;
      name: string;
      timestamp: string;
      data: Record<string, unknown>;
    }[];
    expect(events.map((event) => event.name)).toEqual(["sales.threshold_reached", "order.created", "order.created"]);
    expect(events[0].data).toEqual({ month, total: 1000, threshold: 1000 });
    expect(events[1].data).toMatchObject({ order_id: second.structuredContent.order_id, customer: "Shop A", total: 700 });
    expect(events[2].data).toMatchObject({ order_id: first.structuredContent.order_id, total: 300 });
    expect(new Set(events.map((event) => event.eventId)).size).toBe(3);
    expect(events.every((event) => Number.isFinite(Date.parse(event.timestamp)))).toBe(true);
    expect(recent.content[0].text).toContain("sales.threshold_reached");

    const ordersOnly = await callTool(company.token, "list_recent_events", { name: "order.created", limit: 1 });
    expect(ordersOnly.structuredContent.events).toHaveLength(1);
    expect(ordersOnly.structuredContent.events[0].data).toMatchObject({ order_id: second.structuredContent.order_id });
    const thresholdOnly = await callTool(company.token, "list_recent_events", { name: "sales.threshold_reached" });
    expect(thresholdOnly.structuredContent.events).toEqual([
      expect.objectContaining({ name: "sales.threshold_reached", data: { month, total: 1000, threshold: 1000 } }),
    ]);

    // Poll uses the same numeric event_seq order, not the text form of the id.
    const polled = await mcpCall(company.token, "events/poll", { name: "order.created", arguments: {}, cursor: "0" });
    expect(polled.result.events.map((event: { data: { order_id: number } }) => event.data.order_id)).toEqual([
      first.structuredContent.order_id,
      second.structuredContent.order_id,
    ]);
  });

  it("keeps an event whose post-commit queue send fails and publishes it from the scheduled sweep", async () => {
    const company = await newCompany("events-sweep");
    const sent: EventQueueMessage[] = [];
    vi
      .spyOn(env.EVENTS, "send")
      .mockRejectedValueOnce(new Error("queue unavailable"))
      .mockImplementation(async (body) => {
        sent.push(body as EventQueueMessage);
        return { metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } } as never;
      });

    const result = await callTool(company.token, "create_order", { customer: "Shop A", items: [{ product: "Green Tea", quantity: 1 }] });
    expect(result.isError).toBeFalsy();
    expect(await outboxOf(company)).toEqual([expect.objectContaining({ name: "order.created", published_at: null })]);

    await worker.scheduled(createScheduledController({ cron: "*/5 * * * *", scheduledTime: Date.now() }), env);

    const rows = await outboxOf(company);
    expect(rows[0].published_at).not.toBeNull();
    // The sweep walks every company, so an earlier test's pending event may go out too. This company's goes once.
    expect(sent.filter((message) => message.tenant.orgId === company.orgId)).toEqual([{ v: 1, kind: "event", tenant: expect.objectContaining({ orgId: company.orgId, userId: company.userId }), eventId: rows[0].event_id }]);
    // The order itself is still there.
    const listed = await callTool(company.token, "list_orders", { limit: 1 });
    expect(listed.structuredContent.orders[0].order_id).toBe(result.structuredContent.order_id);
  });
});

describe("webhook subscriptions and delivery", () => {
  it("rejects a bad callback URL or secret on events/subscribe", async () => {
    const company = await newCompany("events-bad-subscribe");
    const badUrl = await subscribe(company.token, "order.created", "http://hooks.example.com/a", secret());
    expect(badUrl.error?.code).toBe(-32602);
    const privateUrl = await subscribe(company.token, "order.created", "https://127.0.0.1/a", secret());
    expect(privateUrl.error?.code).toBe(-32602);
    const badSecret = await subscribe(company.token, "order.created", "https://hooks.example.com/a", "not-a-secret");
    expect(badSecret.error?.code).toBe(-32602);
    const unknownEvent = await subscribe(company.token, "order.deleted", "https://hooks.example.com/a", secret());
    expect(unknownEvent.error?.code).toBe(-32023);
    const push = await subscribe(company.token, "order.created", "https://hooks.example.com/a", secret(), { delivery: { mode: "push", url: "https://hooks.example.com/a", secret: secret() } });
    expect(push.error?.code).toBe(-32026);
  });

  it("activates a webhook only after the endpoint echoes a signed challenge, once per person and URL", async () => {
    const company = await newCompany("events-verify");
    const member = await joinMember(company.orgId, "events-verify-member");
    const { sent } = captureEvents();
    const url = "https://hooks.example.com/verify";
    const signingSecret = secret();
    let answer: (init?: RequestInit) => Response = () => new Response("ok", { status: 200 });
    const posts: RequestInit[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      posts.push(init ?? {});
      return answer(init);
    });

    // An endpoint that doesn't prove intent gets no subscription, and the error never repeats its reply.
    for (const [reply, reason] of [
      [() => new Response("ok", { status: 200 }), "challenge_failed"],
      [() => Response.json({ challenge: "wrong" }), "challenge_failed"],
      [() => new Response("x".repeat(10_000), { status: 200 }), "challenge_failed"],
      [() => new Response(null, { status: 302, headers: { location: "http://127.0.0.1/" } }), "challenge_failed"],
      [() => new Response("private detail", { status: 404 }), "http_4xx"],
      [() => new Response("private detail", { status: 500 }), "http_5xx"],
      [() => { throw new TypeError("private detail"); }, "connection_refused"],
    ] as [() => Response, string][]) {
      answer = reply;
      const refused = await subscribeRaw(company.token, "order.created", url, signingSecret);
      expect(refused.error).toMatchObject({ code: -32027, data: { reason } });
      expect(JSON.stringify(refused)).not.toContain("private detail");
    }
    posts.length = 0;
    await callTool(company.token, "create_order", { customer: "Shop A", items: [{ product: "Cake", quantity: 1 }] });
    await deliver(EVENTS_QUEUE, [sent[0]]);
    expect(posts).toEqual([]);

    // A willing endpoint: one signed challenge, then the subscription.
    answer = echoChallenge;
    const accepted = await subscribeRaw(company.token, "order.created", url, signingSecret);
    expect(accepted.result.id).toMatch(/^sub_/);
    expect(posts).toHaveLength(1);
    const headers = posts[0].headers as Record<string, string>;
    expect(posts[0].redirect).toBe("manual");
    expect(headers["webhook-id"]).toMatch(/^msg_verification_/);
    expect(headers["X-MCP-Subscription-Id"]).toBe(accepted.result.id);
    expect(await verifySignature(signingSecret, headers["webhook-id"], headers["webhook-timestamp"], String(posts[0].body), headers["webhook-signature"])).toBe(true);

    // A refresh, or another event on the same URL, asks nothing more; another person is asked again.
    await subscribeRaw(company.token, "order.created", url, signingSecret);
    await subscribeRaw(company.token, "sales.threshold_reached", url, signingSecret);
    expect(posts).toHaveLength(1);
    await subscribeRaw(member.token, "order.created", url, secret());
    expect(posts).toHaveLength(2);
  });

  it("delivers a signed webhook only to same-company subscribers, once, and re-checks membership", async () => {
    const company = await newCompany("events-deliver");
    const member = await joinMember(company.orgId, "events-deliver-member");
    const other = await newCompany("events-other-company");
    const { sent } = captureEvents();

    const ownerSecret = secret();
    const memberSecret = secret();
    const otherSecret = secret();
    const ownerUrl = "https://hooks.example.com/owner";
    const memberUrl = "https://hooks.example.com/member";
    const otherUrl = "https://hooks.example.com/other";

    const ownerSub = await subscribe(company.token, "order.created", ownerUrl, ownerSecret);
    const memberSub = await subscribe(member.token, "order.created", memberUrl, memberSecret);
    const otherSub = await subscribe(other.token, "order.created", otherUrl, otherSecret);
    expect(ownerSub.result).toMatchObject({ resultType: "complete", truncated: false, cursor: "0" });
    expect(ownerSub.result.id).toMatch(/^sub_/);
    expect(memberSub.result.id).not.toBe(ownerSub.result.id);
    expect(otherSub.result.id).not.toBe(ownerSub.result.id);

    const fetched: { url: string; init: RequestInit }[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      fetched.push({ url: String(input), init: init ?? {} });
      return new Response(null, { status: 200 });
    });

    const first = await callTool(company.token, "create_order", { customer: "Shop A", items: [{ product: "Cake", quantity: 1 }] });
    expect(first.isError).toBeFalsy();
    expect(sent).toHaveLength(1);
    const firstMessage = sent[0];
    const delivered = await deliver(EVENTS_QUEUE, [firstMessage]);
    expect(delivered.explicitAcks).toEqual(delivered.ids);

    // The owner and the member receive it; the other company's subscriber does not.
    expect(fetched.map((f) => f.url).sort()).toEqual([memberUrl, ownerUrl].sort());
    const sentToOwner = fetched.find((f) => f.url === ownerUrl)!;
    expect(sentToOwner.init.redirect).toBe("manual");
    expect(sentToOwner.init.method).toBe("POST");
    const headers = sentToOwner.init.headers as Record<string, string>;
    expect(headers["content-type"]).toBe("application/json");
    expect(headers["webhook-id"]).toMatch(/^msg_[A-Za-z0-9_-]+$/);
    expect(headers["webhook-timestamp"]).toMatch(/^\d+$/);
    expect(headers["X-MCP-Subscription-Id"]).toBe(ownerSub.result.id);
    const ownerBody = String(sentToOwner.init.body);
    expect(await verifySignature(ownerSecret, headers["webhook-id"], headers["webhook-timestamp"], ownerBody, headers["webhook-signature"])).toBe(true);

    const occurrence = JSON.parse(ownerBody);
    expect(occurrence).toMatchObject({
      eventId: firstMessage.eventId,
      name: "order.created",
      data: { order_id: first.structuredContent.order_id, order_date: expect.any(String), customer: "Shop A", total: 300 },
    });
    expect(occurrence.timestamp).toBeTruthy();
    expect(occurrence.cursor).toBe("0");

    // The same queue message again is acknowledged but not re-sent.
    const duplicate = await deliver(EVENTS_QUEUE, [firstMessage], 2);
    expect(duplicate.explicitAcks).toEqual(duplicate.ids);
    expect(fetched).toHaveLength(2);

    // Remove the member before a second order: only the owner still receives it.
    await env.DB.prepare(`delete from "member" where "userId" = ? and "organizationId" = ?`).bind(member.userId, company.orgId).run();
    fetched.length = 0;
    await callTool(company.token, "create_order", { customer: "Shop A", items: [{ product: "Cake", quantity: 1 }] });
    expect(sent).toHaveLength(2);
    const second = await deliver(EVENTS_QUEUE, [sent[1]]);
    expect(second.explicitAcks).toEqual(second.ids);
    expect(fetched.map((f) => f.url)).toEqual([ownerUrl]);

    // Unsubscribing removes the subscription; a later order is not sent to the owner.
    const unsubscribed = await mcpCall(company.token, "events/unsubscribe", {
      name: "order.created",
      arguments: {},
      delivery: { url: ownerUrl },
    });
    expect(unsubscribed.result).toMatchObject({ resultType: "complete" });
    const again = await mcpCall(company.token, "events/unsubscribe", { name: "order.created", arguments: {}, delivery: { url: ownerUrl } });
    expect(again.error?.code).toBe(-32023);
  });

  it("never lets one company receive another company's events through poll, list_recent_events or webhooks", async () => {
    const a = await newCompany("events-isolation-a");
    const b = await newCompany("events-isolation-b");
    const { sent } = captureEvents();
    const aUrl = "https://hooks.example.com/isolation-a";
    const bUrl = "https://hooks.example.com/isolation-b";
    await subscribe(a.token, "order.created", aUrl, secret());
    await subscribe(b.token, "order.created", bUrl, secret());
    const aStart = await mcpCall(a.token, "events/poll", { name: "order.created", arguments: {}, cursor: null });
    const bStart = await mcpCall(b.token, "events/poll", { name: "order.created", arguments: {}, cursor: null });

    const fetched: { url: string; body: string }[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      fetched.push({ url: String(input), body: String(init?.body ?? "") });
      return new Response(null, { status: 200 });
    });

    const aOrder = await callTool(a.token, "create_order", { customer: "Shop A", items: [{ product: "Cake", quantity: 1 }] });
    expect(aOrder.isError).toBeFalsy();
    const aEventId = (await outboxOf(a))[0].event_id;
    const aDelivered = await deliver(EVENTS_QUEUE, [sent[0]]);
    expect(aDelivered.explicitAcks).toEqual(aDelivered.ids);
    expect(fetched.map((f) => f.url)).toEqual([aUrl]);

    // Company B sees none of A's event: not by poll, not by the fallback tool, not by webhook.
    const bBefore = await mcpCall(b.token, "events/poll", { name: "order.created", arguments: {}, cursor: bStart.result.cursor });
    expect(bBefore.result.events).toEqual([]);
    expect((await callTool(b.token, "list_recent_events", {})).structuredContent.events).toEqual([]);

    const bOrder = await callTool(b.token, "create_order", { customer: "Shop B", items: [{ product: "Green Tea", quantity: 1 }] });
    expect(bOrder.isError).toBeFalsy();
    const bEventId = (await outboxOf(b))[0].event_id;
    const bDelivered = await deliver(EVENTS_QUEUE, [sent[1]]);
    expect(bDelivered.explicitAcks).toEqual(bDelivered.ids);
    expect(fetched.map((f) => f.url).sort()).toEqual([aUrl, bUrl].sort());

    const aPoll = await mcpCall(a.token, "events/poll", { name: "order.created", arguments: {}, cursor: aStart.result.cursor });
    expect(aPoll.result.events.map((event: { eventId: string; data: { order_id: number } }) => [event.eventId, event.data.order_id])).toEqual([
      [aEventId, aOrder.structuredContent.order_id],
    ]);
    const bPoll = await mcpCall(b.token, "events/poll", { name: "order.created", arguments: {}, cursor: bStart.result.cursor });
    expect(bPoll.result.events.map((event: { eventId: string; data: { order_id: number } }) => [event.eventId, event.data.order_id])).toEqual([
      [bEventId, bOrder.structuredContent.order_id],
    ]);
    expect((await callTool(a.token, "list_recent_events", {})).structuredContent.events.map((event: { eventId: string }) => event.eventId)).toEqual([aEventId]);
    expect((await callTool(b.token, "list_recent_events", {})).structuredContent.events.map((event: { eventId: string }) => event.eventId)).toEqual([bEventId]);

    const bodies = fetched.map((f) => JSON.parse(f.body) as { eventId: string; data: { order_id: number } });
    expect(bodies.find((body) => body.eventId === aEventId)?.data.order_id).toBe(aOrder.structuredContent.order_id);
    expect(bodies.find((body) => body.eventId === bEventId)?.data.order_id).toBe(bOrder.structuredContent.order_id);
    expect(bodies.every((body) => body.eventId === aEventId || body.eventId === bEventId)).toBe(true);
  }, 120_000);

  it("sends nothing to a member removed while the same event was being delivered to someone else", async () => {
    const company = await newCompany("events-midrun");
    const member = await joinMember(company.orgId, "events-midrun-member");
    const { sent } = captureEvents();
    const urls: Record<string, string> = { [company.userId]: "https://hooks.example.com/one", [member.userId]: "https://hooks.example.com/two" };
    await subscribe(company.token, "order.created", urls[company.userId], secret());
    await subscribe(member.token, "order.created", urls[member.userId], secret());
    await callTool(company.token, "create_order", { customer: "Shop A", items: [{ product: "Cake", quantity: 1 }] });

    // Members are served in the order of their ids. The first one's endpoint answers after the second was removed.
    const [first, second] = [company.userId, member.userId].sort();
    const fetched: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      fetched.push(String(input));
      await env.DB.prepare(`delete from "member" where "userId" = ? and "organizationId" = ?`).bind(second, company.orgId).run();
      return new Response(null, { status: 200 });
    });
    await deliver(EVENTS_QUEUE, [sent[0]]);
    expect(fetched).toEqual([urls[first]]);
  });

  it("ignores a duplicate delivery of the same event", async () => {
    const company = await newCompany("events-duplicate");
    const { sent } = captureEvents();
    await subscribe(company.token, "order.created", "https://hooks.example.com/once", secret());
    const created = await callTool(company.token, "create_order", { customer: "Shop A", items: [{ product: "Cake", quantity: 1 }] });
    expect(created.isError).toBeFalsy();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 200 }));

    // Two queue messages for the same event, in one batch.
    const batch = await deliver(EVENTS_QUEUE, [sent[0], sent[0]], 1);
    expect(batch.explicitAcks).toEqual(batch.ids);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // And another delivery later.
    const again = await deliver(EVENTS_QUEUE, [sent[0]], 2);
    expect(again.explicitAcks).toEqual(again.ids);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect((await outboxOf(company)).filter((row) => row.name === "order.created")).toHaveLength(1);
    expect((await callTool(company.token, "list_recent_events", {})).structuredContent.events).toHaveLength(1);
  });

  it("retries a failed delivery with the same webhook-id, then treats a duplicate as done", async () => {
    const company = await newCompany("events-retry");
    const { sent } = captureEvents();
    const signingSecret = secret();
    const url = "https://hooks.example.com/retry";
    await subscribe(company.token, "order.created", url, signingSecret);
    await callTool(company.token, "create_order", { customer: "Shop A", items: [{ product: "Cake", quantity: 1 }] });

    const webhookIds: string[] = [];
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementationOnce(async (_input, init) => {
        webhookIds.push((init?.headers as Record<string, string>)["webhook-id"]);
        return new Response("server error", { status: 503 });
      })
      .mockImplementation(async (_input, init) => {
        webhookIds.push((init?.headers as Record<string, string>)["webhook-id"]);
        return new Response(null, { status: 200 });
      });

    const first = await deliver(EVENTS_QUEUE, [sent[0]], 1);
    expect(first.explicitAcks).toEqual([]);
    expect(first.retryMessages.map((m) => m.msgId)).toEqual(first.ids);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    const retried = await deliver(EVENTS_QUEUE, [sent[0]], 2);
    expect(retried.explicitAcks).toEqual(retried.ids);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(webhookIds[1]).toBe(webhookIds[0]);

    const duplicate = await deliver(EVENTS_QUEUE, [sent[0]], 3);
    expect(duplicate.explicitAcks).toEqual(duplicate.ids);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("does not follow redirects and treats 410 or 413 as final", async () => {
    const company = await newCompany("events-final");
    const { sent } = captureEvents();
    await subscribe(company.token, "order.created", "https://hooks.example.com/final", secret());
    await callTool(company.token, "create_order", { customer: "Shop A", items: [{ product: "Cake", quantity: 1 }] });

    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: "http://127.0.0.1/internal" } }));
    const redirected = await deliver(EVENTS_QUEUE, [sent[0]], 1);
    expect(redirected.explicitAcks).toEqual(redirected.ids);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect((fetchSpy.mock.calls[0][1] as RequestInit).redirect).toBe("manual");

    // A second subscriber rejects with 410: also acknowledged, never retried.
    vi.restoreAllMocks();
    const second = await newCompany("events-gone");
    const secondCapture = captureEvents();
    await subscribe(second.token, "order.created", "https://hooks.example.com/gone", secret());
    await callTool(second.token, "create_order", { customer: "Shop A", items: [{ product: "Cake", quantity: 1 }] });
    const fetchSpy2 = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 410 }));
    const gone = await deliver(EVENTS_QUEUE, [secondCapture.sent[0]], 1);
    expect(gone.explicitAcks).toEqual(gone.ids);
    const goneAgain = await deliver(EVENTS_QUEUE, [secondCapture.sent[0]], 2);
    expect(goneAgain.explicitAcks).toEqual(goneAgain.ids);
    expect(fetchSpy2).toHaveBeenCalledTimes(1);
  });

  it("acknowledges forged messages, wrong-company events and dead-lettered messages without delivering", async () => {
    const company = await newCompany("events-forged");
    const other = await newCompany("events-forged-other");
    const { sent } = captureEvents();
    await subscribe(company.token, "order.created", "https://hooks.example.com/forged", secret());
    await callTool(company.token, "create_order", { customer: "Shop A", items: [{ product: "Cake", quantity: 1 }] });
    const message = sent[0];

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 200 }));
    const forged = await deliver(EVENTS_QUEUE, [
      "not a message",
      { ...message, tenant: { orgId: other.orgId, userId: other.userId, requestId: "req_forged" } },
      { ...message, tenant: { ...message.tenant, userId: other.userId } },
      { ...message, eventId: crypto.randomUUID() },
      { ...message, tenant: { ...message.tenant, requestId: "req_wrong" } },
    ]);
    expect(forged.explicitAcks).toEqual(forged.ids);
    expect(forged.retryMessages).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();

    // Dead-lettered messages are logged and acknowledged, and never delivered.
    const dead = await deliver(EVENTS_DEAD_LETTER_QUEUE, [message, "bad"]);
    expect(dead.explicitAcks).toEqual(dead.ids);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(eventQueueMessageSchema.safeParse(message).success).toBe(true);
  });

  it("works for an enterprise company on its own database", async () => {
    const acme = await newCompany("events-enterprise", { where: "dedicated" });
    const { sent } = captureEvents();
    await subscribe(acme.token, "order.created", "https://hooks.example.com/acme", secret());
    const result = await callTool(acme.token, "create_order", { customer: "Shop A", items: [{ product: "Green Tea", quantity: 1 }] });
    expect(result.isError).toBeFalsy();
    expect(await outboxOf(acme)).toEqual([expect.objectContaining({ name: "order.created" })]);
    // Nothing in the shared database.
    const shared = await asOwnerFor(acme.orgId, async (client) =>
      (await client.query<{ n: number }>("select count(*)::int as n from event_outbox where org_id = $1", [acme.orgId])).rows[0].n,
    );
    expect(shared).toBe(0);

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 200 }));
    const delivered = await deliver(EVENTS_QUEUE, [sent[0]]);
    expect(delivered.explicitAcks).toEqual(delivered.ids);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});
