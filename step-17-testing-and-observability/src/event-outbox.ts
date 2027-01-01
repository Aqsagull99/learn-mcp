import { audit } from "./audit";
import { errorCode, log } from "./log";
import { env } from "cloudflare:workers";
import type { Client } from "pg";
import { z } from "zod";
import {
  EVENT_PAYLOAD_SCHEMAS,
  type EventName,
  ORDER_CREATED_EVENT,
  SALES_THRESHOLD_REACHED_EVENT,
} from "./event-shapes";
import { traced } from "./trace";
import { forTenant, resolveServiceTenant, tenantEnvelopeSchema, type TenantContext } from "./tenant";

/**
 * The transactional outbox (step 15).
 *
 * recordOrder() saves the order, its lines and the event rows in one Neon
 * transaction. Nothing is sent to the queue inside that transaction, so a slow
 * or failing queue never blocks or rolls back the order. After the commit the
 * Worker sends each event's id and tenant envelope to the events queue and marks
 * the row published. If that send fails, the row stays unpublished and the
 * scheduled sweep tries again; nothing is lost.
 *
 * The queue message is a reference, not the event itself: the consumer reads
 * the row from the same company's database, so a message can never carry
 * another company's data, and the payload is checked against src/event-shapes.ts.
 */

export const EVENTS_QUEUE = "learn-mcp-step-17-events";
export const EVENTS_DEAD_LETTER_QUEUE = "learn-mcp-step-17-events-dlq";

/** What goes on the events queue: the tenant envelope and the outbox row's id. */
export const eventQueueMessageSchema = z
  .object({
    v: z.literal(1),
    kind: z.literal("event"),
    tenant: tenantEnvelopeSchema,
    eventId: z.uuid(),
  })
  .strict();
export type EventQueueMessage = z.infer<typeof eventQueueMessageSchema>;

/** One row of event_outbox, as the Worker sees it. */
export interface OutboxEvent {
  orgId: string;
  eventId: string;
  /** Monotonic position in the company's stream, as a decimal string (int8). */
  eventSeq: string;
  name: EventName;
  payload: unknown;
  userId: string;
  requestId: string;
  /** ISO 8601 timestamp in UTC. */
  occurredAt: string;
}

const OUTBOX_COLUMNS = `org_id,
  event_id,
  event_seq::text as event_seq,
  name,
  payload,
  user_id,
  request_id,
  to_char(occurred_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as occurred_at`;

interface OutboxRow {
  event_id: string;
  event_seq: string;
  name: string;
  payload: unknown;
  user_id: string;
  request_id: string;
  occurred_at: string;
  org_id?: string;
}

function toEvent(row: OutboxRow, orgId = row.org_id ?? ""): OutboxEvent {
  return {
    orgId,
    eventId: row.event_id,
    eventSeq: row.event_seq,
    name: row.name as EventName,
    payload: row.payload,
    userId: row.user_id,
    requestId: row.request_id,
    occurredAt: row.occurred_at,
  };
}

const INSERT_EVENT_SQL = `
  insert into event_outbox (org_id, event_id, name, payload, dedupe_key, user_id, request_id)
  values ($1, $2, $3, $4::jsonb, $5, $6, $7)
  on conflict (org_id, name, dedupe_key) do nothing
  returning ${OUTBOX_COLUMNS}`;

/** Saves one event in the current transaction. Returns null when dedupe_key was already used. */
async function insertEvent(
  client: Client,
  ctx: TenantContext,
  name: EventName,
  payload: unknown,
  dedupeKey: string | null,
): Promise<OutboxEvent | null> {
  // Validate before writing: an invalid event must never reach the outbox.
  const checked = EVENT_PAYLOAD_SCHEMAS[name].parse(payload);
  const eventId = crypto.randomUUID();
  const { rows } = await client.query<OutboxRow>(INSERT_EVENT_SQL, [
    ctx.orgId,
    eventId,
    name,
    JSON.stringify(checked),
    dedupeKey,
    ctx.userId,
    ctx.requestId,
  ]);
  return rows[0] ? toEvent(rows[0], ctx.orgId) : null;
}

/** The company's configured threshold, or null when it has no settings yet. $1 company. */
const GET_THRESHOLD_SQL = `select sales_threshold::float8 as sales_threshold from company_settings where org_id = $1`;

/**
 * Month-to-date sales after the new order, and before it. $1 company, $2 the
 * month's first day, $3 the new order's id.
 */
const MONTH_TOTALS_SQL = `
  select
    coalesce(sum(oi.quantity * oi.unit_price), 0)::float8 as total_after,
    coalesce(sum(oi.quantity * oi.unit_price) filter (where o.order_id <> $3), 0)::float8 as total_before
  from orders o
  join order_items oi on oi.org_id = o.org_id and oi.order_id = o.order_id
  where o.org_id = $1
    and o.order_date >= $2::date
    and o.order_date < ($2::date + interval '1 month')`;

/**
 * One company's events are written one transaction at a time. The lock is held
 * until the order commits, and it solves two races:
 *   - two orders at the same moment can't each miss the other's sales, which
 *     would leave a crossed threshold unannounced for the whole month, and
 *   - event_seq numbers become visible in order, so a poll cursor can't move
 *     past an event that is still being committed.
 * Other companies never wait for it. $1 company.
 */
const LOCK_COMPANY_EVENTS_SQL = `select pg_advisory_xact_lock(hashtextextended('event_outbox:' || $1::text, 0))`;

/**
 * Adds order.created and, when this order crosses the company's sales_threshold
 * for the first time this month, sales.threshold_reached. Called inside
 * recordOrder()'s transaction, so both events commit or roll back with the order.
 *
 * The threshold event's dedupe_key is the month: the unique constraint on
 * (org_id, name, dedupe_key) makes it impossible to emit two in one month, even
 * if two orders cross at the same moment. A zero threshold never "crosses"
 * (before < 0 is false); the setting is meant to be a positive sales target.
 */
export async function emitOrderEvents(
  client: Client,
  ctx: TenantContext,
  order: { order_id: number; order_date: string; customer: string; total: number },
): Promise<OutboxEvent[]> {
  const events: OutboxEvent[] = [];
  // Before the first event and the totals: each statement after this sees every order committed so far.
  await client.query(LOCK_COMPANY_EVENTS_SQL, [ctx.orgId]);

  const created = await insertEvent(client, ctx, ORDER_CREATED_EVENT, {
    order_id: order.order_id,
    order_date: order.order_date,
    customer: order.customer,
    total: order.total,
  }, null);
  if (created) events.push(created);

  const { rows: thresholdRows } = await client.query<{ sales_threshold: number }>(GET_THRESHOLD_SQL, [ctx.orgId]);
  const threshold = thresholdRows[0]?.sales_threshold;
  if (threshold !== undefined) {
    const month = order.order_date.slice(0, 7);
    const monthStart = `${month}-01`;
    const { rows: totals } = await client.query<{ total_after: number; total_before: number }>(MONTH_TOTALS_SQL, [
      ctx.orgId,
      monthStart,
      order.order_id,
    ]);
    const { total_before: before, total_after: after } = totals[0];
    if (before < threshold && after >= threshold) {
      const reached = await insertEvent(
        client,
        ctx,
        SALES_THRESHOLD_REACHED_EVENT,
        { month, total: after, threshold },
        month,
      );
      if (reached) events.push(reached);
    }
  }
  return events;
}

/** Marks one outbox row published, after its queue message was accepted. */
const MARK_PUBLISHED_SQL = `
  update event_outbox set published_at = now()
  where org_id = $1 and event_id = $2::uuid and published_at is null`;

/**
 * Sends one event's reference to the queue and marks it published. Never throws:
 * the order is already committed, and a failed send stays pending in the outbox
 * for the scheduled sweep.
 */
export async function publishOutboxEvent(ctx: TenantContext, event: OutboxEvent): Promise<void> {
  const message: EventQueueMessage = {
    v: 1,
    kind: "event",
    tenant: { orgId: event.orgId, userId: event.userId, requestId: event.requestId },
    eventId: event.eventId,
  };
  try {
    await traced("queue.send", { "messaging.destination.name": "events", "messaging.batch.message_count": 1 }, () => env.EVENTS.send(message));
  } catch (error) {
    log("event_publish_failed", { orgId: event.orgId, eventId: event.eventId, code: errorCode(error) });
    return;
  }
  try {
    await forTenant(ctx, (client) => client.query(MARK_PUBLISHED_SQL, [event.orgId, event.eventId]));
  } catch (error) {
    // The queue already has the message; only the mark failed. A later sweep
    // sends the same eventId again, which consumers deduplicate.
    log("event_mark_published_failed", { orgId: event.orgId, eventId: event.eventId, code: errorCode(error) });
  }
}

/** Publishes several events in order, after the transaction that saved them has committed. */
export async function publishOutboxEvents(ctx: TenantContext, events: OutboxEvent[]): Promise<void> {
  for (const event of events) await publishOutboxEvent(ctx, event);
}

/** Pending rows for one company, oldest first. $1 company, $2 limit. */
const PENDING_SQL = `
  select ${OUTBOX_COLUMNS}
  from event_outbox
  where org_id = $1 and published_at is null
  order by event_outbox.event_seq
  limit $2`;

/** Everything the sweep may run in a company's database. */
export const SWEEP_QUERIES = [PENDING_SQL, MARK_PUBLISHED_SQL];

/**
 * The scheduled sweep: finds events whose post-commit queue send failed and
 * sends them again. It walks every company from D1 and opens that company's own
 * database through the tenant module, so row-level security still applies.
 */
export async function sweepOutbox(db: D1Database): Promise<void> {
  const { results } = await db.prepare(`select "id" as id from "organization"`).all<{ id: string }>();
  for (const organization of results) {
    const ctx = await resolveServiceTenant(db, organization.id, `sweep_${crypto.randomUUID()}`, SWEEP_QUERIES);
    let pending: OutboxEvent[] = [];
    try {
      pending = await forTenant(
        ctx,
        async (client) => (await client.query<OutboxRow>(PENDING_SQL, [organization.id, 100])).rows.map((row) => toEvent(row, organization.id)),
        { readOnly: true },
      );
    } catch (error) {
      log("event_sweep_read_failed", { orgId: organization.id, code: errorCode(error) });
      continue;
    }
    for (const event of pending) await publishOutboxEvent(ctx, event);
    // No person is behind this: the line carries the sweep's own identity.
    if (pending.length > 0) {
      audit({ orgId: ctx.orgId, userId: ctx.userId, via: "background", action: "republish_events", result: "ok", requestId: ctx.requestId, details: { events: pending.length } });
    }
  }
}

/** Reads one event from the company's outbox, validating its stored payload. $1 company, $2 event id. */
const READ_EVENT_SQL = `
  select ${OUTBOX_COLUMNS}
  from event_outbox
  where org_id = $1 and event_id = $2::uuid`;

export async function readOutboxEvent(ctx: TenantContext, eventId: string): Promise<OutboxEvent | null> {
  if (!z.uuid().safeParse(eventId).success) return null;
  const row = await forTenant(
    ctx,
    async (client) => (await client.query<OutboxRow>(READ_EVENT_SQL, [ctx.orgId, eventId])).rows[0],
    { readOnly: true },
  );
  if (!row) return null;
  const event = toEvent(row, ctx.orgId);
  const schema = EVENT_PAYLOAD_SCHEMAS[event.name];
  if (!schema) return null;
  const payload = schema.safeParse(event.payload);
  if (!payload.success) return null;
  return { ...event, payload: payload.data };
}

/** Current end of a company's event stream, as a cursor string. $1 company. */
const WATERMARK_SQL = `select coalesce(max(event_seq), 0)::text as watermark from event_outbox where org_id = $1`;

export async function currentEventCursor(ctx: TenantContext): Promise<string> {
  return forTenant(
    ctx,
    async (client) => (await client.query<{ watermark: string }>(WATERMARK_SQL, [ctx.orgId])).rows[0].watermark,
    { readOnly: true },
  );
}

/** Extracts a list of events for polling. $1 company, $2 name, $3 after seq, $4 limit. */
export const POLL_EVENTS_SQL = `
  select ${OUTBOX_COLUMNS}
  from event_outbox
  where org_id = $1 and name = $2 and event_seq > $3::bigint
  order by event_outbox.event_seq
  limit $4`;

export async function pollOutbox(ctx: TenantContext, name: EventName, afterSeq: string, limit: number): Promise<OutboxEvent[]> {
  const rows = await forTenant(
    ctx,
    async (client) => (await client.query<OutboxRow>(POLL_EVENTS_SQL, [ctx.orgId, name, afterSeq, limit])).rows,
    { readOnly: true },
  );
  return rows.flatMap((row) => {
    const event = toEvent(row, ctx.orgId);
    const payload = EVENT_PAYLOAD_SCHEMAS[event.name].safeParse(event.payload);
    return payload.success ? [{ ...event, payload: payload.data }] : [];
  });
}

/** Recent events for the fallback tool: newest first, optionally one event name. $1 company, $2 name (null = any), $3 limit. */
export const RECENT_EVENTS_SQL = `
  select ${OUTBOX_COLUMNS}
  from event_outbox
  where org_id = $1 and ($2::text is null or name = $2)
  order by event_outbox.event_seq desc
  limit $3`;

export async function recentOutboxEvents(ctx: TenantContext, name: EventName | null, limit: number): Promise<OutboxEvent[]> {
  const rows = await forTenant(
    ctx,
    async (client) => (await client.query<OutboxRow>(RECENT_EVENTS_SQL, [ctx.orgId, name, limit])).rows,
    { readOnly: true },
  );
  return rows.flatMap((row) => {
    const event = toEvent(row, ctx.orgId);
    const schema = EVENT_PAYLOAD_SCHEMAS[event.name];
    const payload = schema?.safeParse(event.payload);
    return payload?.success ? [{ ...event, payload: payload.data }] : [];
  });
}

/** Logs only ids and codes: never payloads, URLs, secrets or SQL. */
