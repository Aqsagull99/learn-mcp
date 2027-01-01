import { audit } from "./audit";
import { log } from "./log";
import { traced } from "./trace";
import {
  EVENTS_DEAD_LETTER_QUEUE,
  EVENTS_QUEUE,
  eventQueueMessageSchema,
  type EventQueueMessage,
  readOutboxEvent,
  type OutboxEvent,
} from "./event-outbox";
import { retryDelay } from "./import-consumer";
import { resolveBackgroundTenant, type TenantContext } from "./tenant";
import { userStateForMember, type DeliveryOutcome, type WebhookSubscription } from "./user-state";
import { checkWebhookUrl, decodeWebhookSecret, postSignedWebhook } from "./webhook";

/**
 * The events queue consumer and webhook delivery (step 15).
 *
 * A message is only a reference: the tenant envelope plus an outbox event id.
 * The consumer reads the event from that company's own database through the
 * tenant router, so row-level security still applies and a forged message can
 * never pull another company's event. It then fans out to webhook subscribers
 * in the same company only: each company member's UserState is asked for its
 * live subscriptions, and a subscription is reached only through the verified
 * company and a member id read from D1 now.
 *
 * Delivery is at least once. The UserState delivery ledger is keyed by
 * (subscription, event): a delivered event is skipped when the queue repeats a
 * message, and a failed attempt keeps its webhook-id so the receiver can
 * deduplicate a retry. A 2xx is done; 410 and 413 are permanent failures for
 * that delivery (as the Events spec asks), and a redirect is refused rather
 * than followed. Anything else throws, so the queue retries the message and
 * then moves it to the dead-letter queue.
 */

/** Logs only ids and codes: never payloads, URLs, secrets or response bodies. */

/** One delivery attempt for one subscription. Returns whether to retry. */
async function deliverWebhook(event: OutboxEvent, subscription: WebhookSubscription, webhookId: string): Promise<DeliveryOutcome> {
  // Check again right before sending: DNS and the host may have changed since subscribe time.
  const checked = checkWebhookUrl(subscription.url);
  if (!checked.ok) {
    log("event_webhook_url_refused", { orgId: event.orgId, eventId: event.eventId, subscriptionId: subscription.id });
    return "abandoned";
  }

  if (!decodeWebhookSecret(subscription.secret)) {
    log("event_webhook_secret_invalid", { orgId: event.orgId, eventId: event.eventId, subscriptionId: subscription.id });
    return "abandoned";
  }

  // The occurrence's timestamp is when the event happened; the signature header
  // uses the delivery time, regenerated on every attempt.
  const body = JSON.stringify({
    eventId: event.eventId,
    name: event.name,
    timestamp: event.occurredAt,
    data: event.payload,
    // Conservative safe-to-persist watermark: never ahead of undelivered events.
    cursor: subscription.startCursor,
  });

  let response: Response;
  try {
    response = await postSignedWebhook(
      { url: checked.url.toString(), secret: subscription.secret, subscriptionId: subscription.id },
      webhookId,
      body,
    );
  } catch (error) {
    log("event_webhook_unreachable", {
      orgId: event.orgId,
      eventId: event.eventId,
      subscriptionId: subscription.id,
      reason: (error as Error).name === "TimeoutError" ? "timeout" : "connection",
    });
    return "retry";
  }

  if (response.status >= 200 && response.status < 300) {
    await response.body?.cancel().catch(() => {});
    return "delivered";
  }
  await response.body?.cancel().catch(() => {});

  if (response.status === 410 || response.status === 413) {
    log("event_webhook_rejected", {
      orgId: event.orgId,
      eventId: event.eventId,
      subscriptionId: subscription.id,
      status: response.status,
    });
    return "abandoned";
  }
  if (response.status >= 300 && response.status < 400) {
    log("event_webhook_redirect_refused", {
      orgId: event.orgId,
      eventId: event.eventId,
      subscriptionId: subscription.id,
      status: response.status,
    });
    return "abandoned";
  }
  log("event_webhook_failed", {
    orgId: event.orgId,
    eventId: event.eventId,
    subscriptionId: subscription.id,
    status: response.status,
  });
  return "retry";
}

/** Current members of a company, from D1, so removed people get no more deliveries. */
async function currentMembers(db: D1Database, orgId: string): Promise<string[]> {
  const { results } = await db
    .prepare(`select "userId" as userId from "member" where "organizationId" = ? order by "userId"`)
    .bind(orgId)
    .all<{ userId: string }>();
  return results.map((row) => row.userId);
}

/** Whether one person is in the company at this moment. */
async function isMemberNow(db: D1Database, orgId: string, userId: string): Promise<boolean> {
  return (await db.prepare(`select 1 as here from "member" where "organizationId" = ? and "userId" = ?`).bind(orgId, userId).first()) !== null;
}

/** Reads the outbox event and files it in every matching subscriber's UserState, in this company only. */
async function dispatchEvent(db: D1Database, ctx: TenantContext, event: OutboxEvent): Promise<{ delivered: number; retry: boolean }> {
  const now = Date.now();
  let delivered = 0;
  let retry = false;
  for (const memberId of await currentMembers(db, ctx.orgId)) {
    const owner = { orgId: ctx.orgId, userId: memberId };
    const stub = userStateForMember(ctx, memberId);
    const subscriptions = await stub.subscriptionsFor(owner, event.name, now);
    for (const subscription of subscriptions) {
      // A subscription starts at a stream position; older events belong before it.
      if (BigInt(event.eventSeq) <= BigInt(subscription.startCursor)) continue;
      // Authority at run time: each send can take seconds, so the list of members read above may
      // already be old. Someone removed meanwhile gets nothing more.
      if (!(await isMemberNow(db, ctx.orgId, memberId))) break;
      const start = await stub.beginDelivery(owner, subscription.id, event.eventId);
      if (start.state !== "pending") continue;
      const outcome = await deliverWebhook(event, subscription, start.webhookId);
      await stub.finishDelivery(owner, subscription.id, event.eventId, outcome);
      // Company data left for an outside address, on this member's behalf. The host only: a URL's path can hold a key.
      audit({
        orgId: ctx.orgId,
        userId: memberId,
        via: "background",
        action: "webhook_delivery",
        result: outcome,
        requestId: event.requestId,
        details: { host: new URL(subscription.url).hostname, subscriptionId: subscription.id, eventId: event.eventId },
      });
      if (outcome === "delivered") delivered += 1;
      if (outcome === "retry") retry = true;
    }
  }
  return { delivered, retry };
}

/** Handles one events-queue message. Throws only for errors worth retrying. */
async function handleEventMessage(db: D1Database, body: unknown, messageId: string): Promise<void> {
  const parsed = eventQueueMessageSchema.safeParse(body);
  if (!parsed.success) {
    log("event_message_invalid", { messageId });
    return;
  }
  const message: EventQueueMessage = parsed.data;
  const { ctx } = await resolveBackgroundTenant(db, message.tenant);
  const event = await readOutboxEvent(ctx, message.eventId);
  if (!event) {
    log("event_not_found", { orgId: ctx.orgId, eventId: message.eventId, messageId });
    return;
  }
  // The outbox row is authoritative: the message must carry the same company,
  // person and request id that caused the event.
  if (event.userId !== message.tenant.userId || event.requestId !== message.tenant.requestId) {
    log("event_envelope_mismatch", { orgId: ctx.orgId, eventId: message.eventId, messageId });
    return;
  }

  const { delivered, retry } = await dispatchEvent(db, ctx, event);
  log("event_dispatched", { orgId: ctx.orgId, eventId: event.eventId, name: event.name, delivered, retry });
  if (retry) throw new Error("One or more webhook deliveries failed; retry the event message.");
}

/** Dead-lettered event messages: the event stays in the outbox for poll or cursor replay. */
async function handleEventDeadLetter(body: unknown, messageId: string): Promise<void> {
  const parsed = eventQueueMessageSchema.safeParse(body);
  if (!parsed.success) {
    log("event_dead_letter_invalid", { messageId });
    return;
  }
  log("event_dead_letter", {
    orgId: parsed.data.tenant.orgId,
    eventId: parsed.data.eventId,
    messageId,
  });
}

/**
 * The Worker's queue() handler for the events queue and its dead-letter queue.
 * One message at a time, each acknowledged or retried on its own.
 */
export async function consumeEventQueue(batch: MessageBatch<unknown>, env: Env): Promise<void> {
  if (batch.queue === EVENTS_DEAD_LETTER_QUEUE) {
    for (const message of batch.messages) {
      try {
        await traced("queue.process", { "messaging.destination.name": batch.queue, "messaging.message.id": message.id, "app.attempts": message.attempts }, async () => handleEventDeadLetter(message.body, message.id));
        message.ack();
      } catch (error) {
        log("event_dead_letter_retry", { messageId: message.id, attempts: message.attempts, name: (error as Error).name });
        message.retry({ delaySeconds: retryDelay(message.attempts) });
      }
    }
    return;
  }
  if (batch.queue !== EVENTS_QUEUE) {
    log("queue_unknown", { queue: batch.queue });
    batch.ackAll();
    return;
  }
  for (const message of batch.messages) {
    try {
      await traced("queue.process", { "messaging.destination.name": batch.queue, "messaging.message.id": message.id, "app.attempts": message.attempts }, () => handleEventMessage(env.DB, message.body, message.id));
      message.ack();
    } catch (error) {
      log("event_message_retry", {
        messageId: message.id,
        attempts: message.attempts,
        name: (error as Error).name,
        code: (error as { code?: string }).code,
      });
      message.retry({ delaySeconds: retryDelay(message.attempts) });
    }
  }
}
