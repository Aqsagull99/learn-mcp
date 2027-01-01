import { type McpServer, ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  EVENT_DEFINITIONS,
  type EventName,
  ORDER_CREATED_EVENT,
  SALES_THRESHOLD_REACHED_EVENT,
} from "./event-shapes";
import { currentEventCursor, pollOutbox, recentOutboxEvents } from "./event-outbox";
import type { TenantContext } from "./tenant";
import { READ_ONLY, safely } from "./tool-helpers";
import { checkWebhookUrl, decodeWebhookSecret, verifyWebhookEndpoint } from "./webhook";
import { MAX_WEBHOOKS_PER_PERSON, ownerOf, userStateFor, type WebhookSubscription } from "./user-state";
import { NEEDS } from "./scopes";

/**
 * The MCP Events extension (io.modelcontextprotocol/events, spec 2026-07-28)
 * for Stockroom (step 15).
 *
 * The SDK (2.4.0) has no runtime for this extension, so it is wired by hand
 * like the Tasks extension in src/report-tasks.ts: a capability and one request
 * handler per method.
 *
 * Delivery modes:
 *   - poll: events/poll reads the company's outbox after an opaque cursor. The
 *     client owns its cursor, so the server holds no poll subscription state.
 *   - webhook: events/subscribe stores a callback URL and the client's whsec_
 *     signing secret in the caller's UserState; the queue consumer POSTs each
 *     matching company event there, signed and without following redirects.
 *     A new URL must first echo a one-time challenge (ensureVerified).
 *
 * Push (events/stream) is intentionally not advertised: this stateless
 * Streamable HTTP handler has no long-lived stream implementation yet, and the
 * spec says an event type lists only modes the server really offers.
 */

export const EVENTS_EXTENSION = "io.modelcontextprotocol/events";
export const EVENT_DELIVERY_MODES = ["poll", "webhook"] as const;
export const NEXT_POLL_MS = 30_000;
export const DEFAULT_MAX_EVENTS = 50;
export const MAX_EVENTS = 100;

export const DEFAULT_WEBHOOK_TTL_MS = 60 * 60 * 1000;
export const MIN_WEBHOOK_TTL_MS = 60 * 1000;
export const MAX_WEBHOOK_TTL_MS = 24 * 60 * 60 * 1000;

const NOT_FOUND = -32023;
const RESOURCE_EXHAUSTED = -32025;
const UNSUPPORTED = -32026;
const CALLBACK_ENDPOINT_ERROR = -32027;

const eventNotFound = () => new ProtocolError(NOT_FOUND, "NotFound", { kind: "event" });
const subscriptionNotFound = () => new ProtocolError(NOT_FOUND, "NotFound", { kind: "subscription" });

function findEvent(name: string) {
  return EVENT_DEFINITIONS.find((definition) => definition.name === name);
}

function requireEvent(name: string) {
  const event = findEvent(name);
  if (!event) throw eventNotFound();
  return event;
}

/** The JSON Schema shown in events/list, without the `$schema` library marker. */
function jsonSchemaOf(schema: z.ZodType): Record<string, unknown> {
  const json = z.toJSONSchema(schema) as Record<string, unknown>;
  delete json.$schema;
  return json;
}

function parseCursor(cursor: string): string {
  if (!/^\d{1,19}$/.test(cursor)) throw new ProtocolError(ProtocolErrorCode.InvalidParams, "InvalidParams: the cursor is not one this server gave out.");
  return cursor;
}

/** Deterministic JSON with sorted object keys, for comparing subscription arguments. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
    .join(",")}}`;
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * The derived subscription id: deterministic over (principal, URL, event name,
 * arguments). It is a routing handle, not a capability, and never accepted as
 * input to unsubscribe.
 */
export async function subscriptionIdFor(
  ctx: Pick<TenantContext, "orgId" | "userId">,
  url: string,
  name: string,
  argumentsJson: string,
): Promise<string> {
  const hash = await sha256Hex(canonicalJson([ctx.orgId, ctx.userId, url, name, argumentsJson]));
  return `sub_${hash.slice(0, 32)}`;
}

/** Finite grant between 1 minute and 24 hours; a null request still gets a finite grant. */
export function grantedWebhookTtl(ttlMs: number | null | undefined): number {
  if (ttlMs == null) return DEFAULT_WEBHOOK_TTL_MS;
  return Math.min(Math.max(ttlMs, MIN_WEBHOOK_TTL_MS), MAX_WEBHOOK_TTL_MS);
}

/**
 * Refuses a callback URL until its endpoint has answered the challenge. Each
 * challenge uses one of the person's write slots, so nobody can use subscribe
 * to flood a stranger's server.
 */
async function ensureVerified(ctx: TenantContext, target: { url: string; secret: string; subscriptionId: string }): Promise<void> {
  const state = userStateFor(ctx);
  const owner = ownerOf(ctx);
  if (await state.isWebhookVerified(owner, target.url)) return;
  const slot = await state.takeWriteSlot(owner);
  if (!slot.ok) {
    throw new ProtocolError(RESOURCE_EXHAUSTED, "ResourceExhausted", { limit: slot.limit, retryAfterSeconds: slot.retryAfterSeconds });
  }
  const reason = await verifyWebhookEndpoint(target);
  if (reason) throw new ProtocolError(CALLBACK_ENDPOINT_ERROR, "CallbackEndpointError", { reason });
  await state.markWebhookVerified(owner, target.url);
}

/** The longest age or lifetime a client may ask for: a year, far above what is granted. */
const MAX_AGE_MS = 366 * 24 * 60 * 60 * 1000;

const listParams = z.object({ cursor: z.string().max(200).optional() }).strict();

const pollParams = z
  .object({
    name: z.string().min(1).max(100),
    arguments: z.record(z.string(), z.unknown()).optional(),
    cursor: z.string().max(200).nullable().optional(),
    maxAgeMs: z.number().int().nonnegative().max(MAX_AGE_MS).optional(),
    maxEvents: z.number().int().min(1).max(MAX_EVENTS).optional(),
  })
  .strict();

const subscribeParams = z
  .object({
    name: z.string().min(1).max(100),
    arguments: z.record(z.string(), z.unknown()).optional(),
    delivery: z
      .object({
        mode: z.string().min(1).max(50).optional(),
        url: z.string().min(1).max(2048),
        secret: z.string().min(1).max(500),
      })
      .strict(),
    cursor: z.string().max(200).nullable().optional(),
    maxAgeMs: z.number().int().nonnegative().max(MAX_AGE_MS).optional(),
    ttlMs: z.number().int().nonnegative().max(MAX_AGE_MS).nullable().optional(),
  })
  .strict();

const unsubscribeParams = z
  .object({
    name: z.string().min(1).max(100),
    arguments: z.record(z.string(), z.unknown()).optional(),
    delivery: z
      .object({
        mode: z.string().min(1).max(50).optional(),
        url: z.string().min(1).max(2048),
      })
      .strict(),
  })
  .strict();

function checkedArguments(event: { inputSchema: z.ZodType }, args: Record<string, unknown> | undefined): Record<string, unknown> {
  const parsed = event.inputSchema.safeParse(args ?? {});
  if (!parsed.success) {
    throw new ProtocolError(ProtocolErrorCode.InvalidParams, `InvalidParams: ${parsed.error.issues[0]?.message ?? "arguments do not match this event."}`);
  }
  return (parsed.data as Record<string, unknown>) ?? {};
}

/** The event occurrence shape shared by poll results and webhook bodies. */
export function occurrenceOf(event: { eventId: string; name: EventName; occurredAt: string; payload: unknown }) {
  return {
    eventId: event.eventId,
    name: event.name,
    timestamp: event.occurredAt,
    data: event.payload,
  };
}

const recentEventsInput = z
  .object({
    name: z
      .enum([ORDER_CREATED_EVENT, SALES_THRESHOLD_REACHED_EVENT])
      .optional()
      .describe("Only events with this name. Leave it out for both kinds."),
    limit: z.number().int().min(1).max(50).default(10).describe("How many recent events to return, 1 to 50. Defaults to 10."),
  })
  .strict();

const recentEventsOutput = z.object({
  events: z.array(
    z.object({
      eventId: z.string(),
      name: z.enum([ORDER_CREATED_EVENT, SALES_THRESHOLD_REACHED_EVENT]),
      timestamp: z.string(),
      data: z.record(z.string(), z.unknown()),
    }),
  ),
});

export function registerEvents(server: McpServer, ctx: TenantContext): void {
  // The spec's place is extensions; ChatGPT follows the earlier draft and reads a
  // top-level "events" (developers.openai.com/plugins/build/mcp-events). Kept in a
  // variable because the SDK's type doesn't know the draft's key.
  const capabilities = { extensions: { [EVENTS_EXTENSION]: {} }, events: {} };
  server.server.registerCapabilities(capabilities);

  // Fallback for clients that don't support the Events extension yet (step 15,
  // instruction 6): the same events the outbox holds, newest first, read in the
  // caller's company only. The payloads are the same shapes poll and webhooks send.
  server.registerTool(
    "list_recent_events",
    {
      scopeChallenge: NEEDS.read,
      title: "List recent business events (fallback for clients without Events)",
      description:
        "Shows the signed-in user's company's most recent business events, newest first: order.created and " +
        "sales.threshold_reached, with small payloads (never full customer or order records). Use it when the user " +
        "asks what happened recently, or when the client does not support the MCP Events extension and cannot " +
        "subscribe or poll it. To act on an event: call list_orders with from and to set to an order.created event's " +
        "order_date and customer set to its customer to show the orders-table widget; call generate_sales_report " +
        "with from set to a sales.threshold_reached event's month and months: 1 to start a report task and show the " +
        "task-status widget. For live delivery use the Events extension (events/list, events/subscribe, events/poll).",
      inputSchema: recentEventsInput,
      outputSchema: recentEventsOutput,
      annotations: READ_ONLY,
    },
    async ({ name, limit }) => {
      const result = await safely(() => recentOutboxEvents(ctx, name ?? null, limit));
      if (!result.ok) return result.error;
      const events = result.value.map((event) => ({
        eventId: event.eventId,
        name: event.name,
        timestamp: event.occurredAt,
        data: event.payload as Record<string, unknown>,
      }));
      const text =
        events.length === 0
          ? `No${name ? ` ${name}` : ""} events yet for your company.`
          : `${events.length} recent event(s), newest first:\n` +
            events
              .map((event) => `- ${event.timestamp} ${event.name}: ${JSON.stringify(event.data)} (eventId ${event.eventId})`)
              .join("\n");
      return { content: [{ type: "text", text }], structuredContent: { events } };
    },
  );

  server.server.setRequestHandler("events/list", { params: listParams }, async () => ({
    resultType: "complete" as const,
    events: EVENT_DEFINITIONS.map((definition) => ({
      name: definition.name,
      title: definition.title,
      description: definition.description,
      delivery: [...EVENT_DELIVERY_MODES],
      inputSchema: jsonSchemaOf(definition.inputSchema),
      payloadSchema: jsonSchemaOf(definition.payloadSchema),
    })),
  }));

  server.server.setRequestHandler("events/poll", { params: pollParams }, async (params) => {
    const event = requireEvent(params.name);
    checkedArguments(event, params.arguments);
    const name = event.name as EventName;
    const maxEvents = params.maxEvents ?? DEFAULT_MAX_EVENTS;

    // No cursor (or null) means "start from now": no history, just a fresh cursor.
    if (params.cursor == null) {
      const cursor = await currentEventCursor(ctx);
      return { resultType: "complete" as const, events: [], cursor, truncated: false, hasMore: false, nextPollMs: NEXT_POLL_MS };
    }

    const after = parseCursor(params.cursor);
    // One extra row tells us whether another page exists without counting.
    const raw = await pollOutbox(ctx, name, after, maxEvents + 1);
    const floor = params.maxAgeMs === undefined ? null : Date.now() - params.maxAgeMs;
    const kept = raw.filter((item) => floor === null || Date.parse(item.occurredAt) >= floor);
    const truncated = kept.length < raw.length;
    const page = kept.slice(0, maxEvents);
    const scannedAll = raw.length <= maxEvents;
    // The cursor moves only past rows this query really read, never to the
    // stream's head from a second query: an event committed between the two
    // would be skipped for good. With more waiting, stop at the last event
    // returned; if old events were dropped, move past the rows scanned.
    const hasMore = !scannedAll;
    const cursor =
      hasMore && page.length === maxEvents ? page[maxEvents - 1].eventSeq : (raw[raw.length - 1]?.eventSeq ?? after);
    const events = page.map((item) => ({ ...occurrenceOf(item), name: item.name }));
    return {
      resultType: "complete" as const,
      events,
      cursor,
      truncated,
      hasMore,
      nextPollMs: NEXT_POLL_MS,
    };
  });

  server.server.setRequestHandler("events/subscribe", { params: subscribeParams }, async (params) => {
    const event = requireEvent(params.name);
    const name = event.name as EventName;
    const args = checkedArguments(event, params.arguments);
    const argumentsJson = canonicalJson(args);

    const mode = params.delivery.mode ?? "webhook";
    if (mode !== "webhook") {
      throw new ProtocolError(UNSUPPORTED, "Unsupported", { feature: "deliveryMode", value: mode });
    }
    const urlCheck = checkWebhookUrl(params.delivery.url);
    if (!urlCheck.ok) throw new ProtocolError(ProtocolErrorCode.InvalidParams, `InvalidParams: ${urlCheck.reason}`);
    if (!decodeWebhookSecret(params.delivery.secret)) {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        "InvalidParams: delivery.secret must be whsec_ followed by base64 of 24 to 64 random bytes.",
      );
    }

    const requestedCursor = params.cursor == null ? null : parseCursor(params.cursor);
    const url = urlCheck.url.toString();
    const id = await subscriptionIdFor(ctx, url, name, argumentsJson);
    await ensureVerified(ctx, { url, secret: params.delivery.secret, subscriptionId: id });

    // Read after the handshake, which can take seconds: "now" is when delivery starts.
    const now = Date.now();
    const watermark = await currentEventCursor(ctx);
    const refreshBefore = now + grantedWebhookTtl(params.ttlMs);

    const subscription: WebhookSubscription | null = await userStateFor(ctx).subscribeWebhook(
      ownerOf(ctx),
      {
        id,
        name,
        argumentsJson,
        url,
        secret: params.delivery.secret,
        // A null cursor starts from now. A supplied cursor replays after it;
        // a live refresh keeps the original position so nothing is skipped.
        startCursor: requestedCursor ?? watermark,
        refreshBefore,
      },
      now,
    );
    if (!subscription) throw new ProtocolError(RESOURCE_EXHAUSTED, "ResourceExhausted", { limit: MAX_WEBHOOKS_PER_PERSON, reason: "Remove a webhook subscription before adding another." });

    return {
      resultType: "complete" as const,
      id,
      refreshBefore: new Date(refreshBefore).toISOString(),
      // Conservative safe-to-persist position: never ahead of undelivered events.
      cursor: subscription.startCursor,
      truncated: false,
    };
  });

  server.server.setRequestHandler("events/unsubscribe", { params: unsubscribeParams }, async (params) => {
    const event = requireEvent(params.name);
    const name = event.name as EventName;
    const args = checkedArguments(event, params.arguments);
    const argumentsJson = canonicalJson(args);
    const urlCheck = checkWebhookUrl(params.delivery.url);
    if (!urlCheck.ok) throw new ProtocolError(ProtocolErrorCode.InvalidParams, `InvalidParams: ${urlCheck.reason}`);
    const id = await subscriptionIdFor(ctx, urlCheck.url.toString(), name, argumentsJson);
    const removed = await userStateFor(ctx).removeWebhook(ownerOf(ctx), id);
    if (!removed) throw subscriptionNotFound();
    return {};
  });
}
