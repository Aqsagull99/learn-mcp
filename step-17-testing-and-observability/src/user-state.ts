import { log } from "./log";
import { DurableObject, exports } from "cloudflare:workers";
import { MAX_LINES, MAX_QUANTITY } from "./order-tools";
import { type TenantContext, tenantObjectName } from "./tenant";

/**
 * UserState: one Durable Object per signed-in person, in one company.
 *
 * The /mcp handler stays stateless (a new McpServer for every request). The
 * few things that must last between calls and stay strongly consistent for
 * one person, such as a draft order and a rate-limit count, live here, in the
 * object's own SQLite storage. Memory inside the object is never trusted: the
 * object is evicted when idle, so everything is written to storage before a
 * method returns.
 *
 * This object never opens Neon. Business records stay in Neon, written only
 * through the tenant module (TENANCY.md); this is small per-person state.
 */

/** Who an object belongs to. Built from the verified TenantContext, never from tool input. */
export interface StateOwner {
  readonly orgId: string;
  readonly userId: string;
}

/** Thrown when a caller reaches an object that belongs to someone else. */
export class WrongOwnerError extends Error {}

/** One line of the draft: a product as the user named it, and how many. */
export interface DraftLine {
  product: string;
  quantity: number;
}

/** The draft order as the tools show it. Prices are not kept: they are read when the order is submitted. */
export interface Draft {
  customer: string | null;
  items: DraftLine[];
  /** When the draft last changed (ISO time), or null when there is no draft. */
  updatedAt: string | null;
}

/**
 * An expected refusal (a full draft, a submit already running) comes back as
 * a value with a message for the model, not as a thrown error: only bugs throw.
 */
export type DraftResult = { ok: true; draft: Draft } | { ok: false; message: string };

/** What beginSubmit hands to submit_draft: the draft to record and its version. */
export type SubmitStart = { ok: true; customer: string; items: DraftLine[]; version: number } | { ok: false; message: string };

/**
 * How long a submit holds the draft. Long enough for the order to be saved in
 * Neon; short enough that a crash between saving and clearing doesn't lock the
 * draft for long. (If that crash happens, the order is saved but the draft
 * remains, so submitting it again after the hold would record it twice.
 * During the hold, a second submit is told to check list_orders first.)
 */
const SUBMIT_LOCK_MS = 2 * 60 * 1000;

/** A draft nobody has changed for this long is deleted by the object's alarm. */
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;

/** The rate limit's window: write calls are counted over the last minute. */
export const WRITE_WINDOW_MS = 60 * 1000;
/** Write calls one person may make per window, unless WRITE_CALLS_PER_MINUTE in cloudflare.config.ts says otherwise. */
export const DEFAULT_WRITE_CALLS_PER_MINUTE = 20;

/** MCP requests of any kind one person may make per minute, unless CALLS_PER_MINUTE says otherwise (step 16). */
export const DEFAULT_CALLS_PER_MINUTE = 120;

/** The answer to "may this person make one more write call now?" */
export type WriteSlot = { ok: true; limit: number; remaining: number } | { ok: false; limit: number; retryAfterSeconds: number; retryAt: string };

/** One webhook subscription kept in the person's own UserState (step 15). */
export interface WebhookSubscription {
  /** Server-derived id: stable for (company, person, url, event name, arguments). */
  id: string;
  name: string;
  argumentsJson: string;
  url: string;
  /** Client-supplied whsec_ signing secret. Kept only in this tenant's object. */
  secret: string;
  /** Event stream position when this subscription started; older events are not delivered. */
  startCursor: string;
  createdAt: number;
  /** Epoch ms after which the subscription expires, or null when it does not. */
  refreshBefore: number | null;
}

/** How many live webhook subscriptions one person may have in a company (step 16). */
export const MAX_WEBHOOKS_PER_PERSON = 5;

/** What subscribeWebhook writes. */
export type WebhookSubscriptionInput = Omit<WebhookSubscription, "createdAt">;

/** Whether an event still needs to be sent to one subscription, and its stable webhook-id. */
export type DeliveryStart = { state: "delivered" } | { state: "abandoned" } | { state: "pending"; webhookId: string };

/** How long a passed verification counts for one person's URL. After that, the next subscribe asks the endpoint again. */
export const WEBHOOK_VERIFICATION_TTL_MS = 24 * 60 * 60 * 1000;

/** What happened to one webhook attempt: accepted, retry later, or a permanent failure. */
export type DeliveryOutcome = "delivered" | "retry" | "abandoned";

export class UserState extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // SQL on a Durable Object is synchronous, so the table exists before the
    // first call runs, with no need for blockConcurrencyWhile.
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS owner (
        id      INTEGER PRIMARY KEY CHECK (id = 1),
        org_id  TEXT NOT NULL,
        user_id TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS draft (
        id               INTEGER PRIMARY KEY CHECK (id = 1),
        customer         TEXT,
        version          INTEGER NOT NULL,
        updated_at       INTEGER NOT NULL,
        submitting_until INTEGER
      );
      CREATE TABLE IF NOT EXISTS draft_items (
        product_key TEXT PRIMARY KEY,
        product     TEXT NOT NULL,
        quantity    INTEGER NOT NULL,
        position    INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS write_calls (
        at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS call_window (
        id         INTEGER PRIMARY KEY CHECK (id = 1),
        started_at INTEGER NOT NULL,
        calls      INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS event_subscriptions (
        id             TEXT PRIMARY KEY,
        name           TEXT NOT NULL,
        arguments_json TEXT NOT NULL,
        url            TEXT NOT NULL,
        secret         TEXT NOT NULL,
        start_cursor   TEXT NOT NULL,
        created_at     INTEGER NOT NULL,
        refresh_before INTEGER
      );
      CREATE TABLE IF NOT EXISTS event_deliveries (
        subscription_id TEXT NOT NULL,
        event_id        TEXT NOT NULL,
        webhook_id      TEXT NOT NULL,
        delivered_at    INTEGER,
        abandoned_at    INTEGER,
        PRIMARY KEY (subscription_id, event_id)
      );
      CREATE TABLE IF NOT EXISTS used_confirmations (
        id         TEXT PRIMARY KEY,
        expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS verified_webhook_urls (
        url         TEXT PRIMARY KEY,
        verified_at INTEGER NOT NULL
      )`);
  }

  /**
   * Records the owner on first use, then refuses anyone else. The object's
   * name already comes from the company and user, so a mismatch means a bug
   * in how the name was built: a second lock behind the first.
   * Every method that touches this person's state calls it first.
   */
  private checkOwner(caller: StateOwner): StateOwner {
    const sql = this.ctx.storage.sql;
    const stored = sql.exec<{ org_id: string; user_id: string }>("SELECT org_id, user_id FROM owner WHERE id = 1").toArray()[0];
    if (!stored) {
      sql.exec("INSERT INTO owner (id, org_id, user_id) VALUES (1, ?, ?)", caller.orgId, caller.userId);
      return caller;
    }
    if (stored.org_id !== caller.orgId || stored.user_id !== caller.userId) {
      throw new WrongOwnerError("This state belongs to another person or company.");
    }
    return { orgId: stored.org_id, userId: stored.user_id };
  }

  /** Who this object belongs to, checked against the caller. */
  owner(caller: StateOwner): StateOwner {
    return this.checkOwner(caller);
  }

  // ---------- the draft order ----------
  //
  // Every draft method below is synchronous: it reads and writes SQLite with no
  // await in between, so no other call to this object can run in the middle of
  // it. Two add_to_draft calls at the same moment therefore apply one after the
  // other, and neither loses the other's lines.

  private draftRow() {
    return this.ctx.storage.sql
      .exec<{ customer: string | null; version: number; updated_at: number; submitting_until: number | null }>(
        "SELECT customer, version, updated_at, submitting_until FROM draft WHERE id = 1",
      )
      .toArray()[0];
  }

  private draftLines(): DraftLine[] {
    return this.ctx.storage.sql
      .exec<{ product: string; quantity: number }>("SELECT product, quantity FROM draft_items ORDER BY position")
      .toArray()
      .map((row) => ({ product: row.product, quantity: row.quantity }));
  }

  private currentDraft(): Draft {
    const row = this.draftRow();
    return { customer: row?.customer ?? null, items: this.draftLines(), updatedAt: row ? new Date(row.updated_at).toISOString() : null };
  }

  private submitting(now: number): boolean {
    const until = this.draftRow()?.submitting_until;
    return until != null && until > now;
  }

  /** The draft, or an empty one. */
  viewDraft(caller: StateOwner): Draft {
    this.checkOwner(caller);
    return this.currentDraft();
  }

  /**
   * Sets the customer (when given) and adds the lines. A product already in
   * the draft (same name, ignoring case) gets the new quantity added to it.
   */
  async addToDraft(caller: StateOwner, change: { customer?: string; items: DraftLine[] }, now = Date.now()): Promise<DraftResult> {
    this.checkOwner(caller);
    if (this.submitting(now)) return { ok: false, message: "This draft is being submitted right now. Wait for that to finish, then add to the new draft." };

    const lines = new Map(this.draftLines().map((line) => [line.product.toLowerCase(), { ...line }]));
    for (const item of change.items) {
      const key = item.product.toLowerCase();
      const line = lines.get(key);
      if (line) line.quantity += item.quantity;
      else lines.set(key, { ...item });
    }
    const tooMany = [...lines.values()].find((line) => line.quantity > MAX_QUANTITY);
    if (tooMany) return { ok: false, message: `${tooMany.product} would reach ${tooMany.quantity} units; one order takes at most ${MAX_QUANTITY}. Nothing was added.` };
    if (lines.size > MAX_LINES) return { ok: false, message: `A draft holds at most ${MAX_LINES} products. Nothing was added; submit or clear the draft first.` };

    const sql = this.ctx.storage.sql;
    const row = this.draftRow();
    const customer = change.customer ?? row?.customer ?? null;
    sql.exec(
      `INSERT INTO draft (id, customer, version, updated_at, submitting_until) VALUES (1, ?, 1, ?, NULL)
       ON CONFLICT (id) DO UPDATE SET customer = excluded.customer, version = draft.version + 1, updated_at = excluded.updated_at`,
      customer,
      now,
    );
    sql.exec("DELETE FROM draft_items");
    [...lines.entries()].forEach(([key, line], position) =>
      sql.exec("INSERT INTO draft_items (product_key, product, quantity, position) VALUES (?, ?, ?, ?)", key, line.product, line.quantity, position),
    );
    // Every change moves the clean-up 24 hours on. An object has one alarm, and
    // setting it again replaces it. Viewing the draft doesn't count as a change.
    // (The SQL above has run already, so this await can't split it.)
    await this.ctx.storage.setAlarm(now + DRAFT_TTL_MS);
    return { ok: true, draft: this.currentDraft() };
  }

  /** Deletes the draft. Says whether there was one. */
  clearDraft(caller: StateOwner, now = Date.now()): { ok: true; cleared: boolean } | { ok: false; message: string } {
    this.checkOwner(caller);
    if (this.submitting(now)) return { ok: false, message: "This draft is being submitted right now, so it wasn't cleared." };
    const cleared = this.draftRow() !== undefined || this.draftLines().length > 0;
    this.deleteDraft();
    return { ok: true, cleared };
  }

  private deleteDraft() {
    this.ctx.storage.sql.exec("DELETE FROM draft_items");
    this.ctx.storage.sql.exec("DELETE FROM draft");
  }

  /**
   * Checks the draft can be submitted and holds it while the order is saved:
   * until finishSubmit, a second submit and any change to the draft are refused,
   * so one draft can't become two orders.
   */
  beginSubmit(caller: StateOwner, now = Date.now()): SubmitStart {
    this.checkOwner(caller);
    const row = this.draftRow();
    const items = this.draftLines();
    if (!row || items.length === 0) return { ok: false, message: "The draft is empty. Add products with add_to_draft first." };
    if (!row.customer) return { ok: false, message: "The draft has no customer yet. Ask the user which customer, and set it with add_to_draft." };
    if (row.submitting_until != null && row.submitting_until > now) {
      return { ok: false, message: "This draft is already being submitted. Check list_orders in a moment before trying again." };
    }
    this.ctx.storage.sql.exec("UPDATE draft SET submitting_until = ? WHERE id = 1", now + SUBMIT_LOCK_MS);
    return { ok: true, customer: row.customer, items, version: row.version };
  }

  /**
   * Ends a submit. Only after the order is saved in Neon (saved = true) is the
   * draft deleted, and only the version that was submitted. If saving failed,
   * the draft stays as it was so the user can fix it and try again.
   */
  finishSubmit(caller: StateOwner, version: number, saved: boolean): void {
    this.checkOwner(caller);
    const row = this.draftRow();
    if (!row) return;
    if (saved && row.version === version) this.deleteDraft();
    else this.ctx.storage.sql.exec("UPDATE draft SET submitting_until = NULL WHERE id = 1");
  }

  // ---------- event webhook subscriptions (step 15) ----------
  //
  // Subscriptions and the per-subscription delivery ledger live in the person's
  // own UserState: one place per (company, person), named by the tenant module
  // from the verified token. A company-wide event finds subscribers by listing
  // the company's current members from D1 and asking each member's object.

  /**
   * Whether this person's URL passed the verification handshake recently. Kept
   * per person, so one person's proof never waives the check for another.
   */
  /**
   * Marks a confirmation as used (src/confirm.ts). False if it was used before.
   * This object handles one call at a time, so two copies sent at the same
   * moment can't both get true. A used id is kept until its seal has expired.
   */
  useConfirmation(caller: StateOwner, id: string, keepMs: number, now = Date.now()): boolean {
    this.checkOwner(caller);
    const sql = this.ctx.storage.sql;
    sql.exec("DELETE FROM used_confirmations WHERE expires_at <= ?", now);
    if (sql.exec("SELECT id FROM used_confirmations WHERE id = ?", id).toArray().length > 0) return false;
    sql.exec("INSERT INTO used_confirmations (id, expires_at) VALUES (?, ?)", id, now + keepMs + 1000);
    return true;
  }

  isWebhookVerified(caller: StateOwner, url: string, now = Date.now()): boolean {
    this.checkOwner(caller);
    return (
      this.ctx.storage.sql
        .exec("SELECT url FROM verified_webhook_urls WHERE url = ? AND verified_at > ?", url, now - WEBHOOK_VERIFICATION_TTL_MS)
        .toArray().length > 0
    );
  }

  /** Records a passed handshake, and drops the ones that have expired. */
  markWebhookVerified(caller: StateOwner, url: string, now = Date.now()): void {
    this.checkOwner(caller);
    const sql = this.ctx.storage.sql;
    sql.exec("DELETE FROM verified_webhook_urls WHERE verified_at <= ?", now - WEBHOOK_VERIFICATION_TTL_MS);
    sql.exec(
      "INSERT INTO verified_webhook_urls (url, verified_at) VALUES (?, ?) ON CONFLICT (url) DO UPDATE SET verified_at = excluded.verified_at",
      url,
      now,
    );
  }

  /**
   * Adds or refreshes a webhook subscription. Idempotent on the derived id:
   * a refresh updates the URL/secret/TTL and keeps the original start cursor
   * while the subscription is still live. An expired subscription starts fresh.
   * Null when the person already has the most they may have; renewing one always works.
   */
  subscribeWebhook(caller: StateOwner, input: WebhookSubscriptionInput, now = Date.now()): WebhookSubscription | null {
    this.checkOwner(caller);
    const sql = this.ctx.storage.sql;
    const existing = sql
      .exec<{ start_cursor: string; created_at: number; refresh_before: number | null }>(
        "SELECT start_cursor, created_at, refresh_before FROM event_subscriptions WHERE id = ?",
        input.id,
      )
      .toArray()[0];
    const live = existing != null && (existing.refresh_before == null || existing.refresh_before > now);
    const { others } = sql
      .exec<{ others: number }>("SELECT count(*) AS others FROM event_subscriptions WHERE id <> ? AND (refresh_before IS NULL OR refresh_before > ?)", input.id, now)
      .one();
    if (others >= MAX_WEBHOOKS_PER_PERSON) return null;
    const startCursor = live ? existing.start_cursor : input.startCursor;
    const createdAt = live ? existing.created_at : now;
    sql.exec(
      `INSERT INTO event_subscriptions (id, name, arguments_json, url, secret, start_cursor, created_at, refresh_before)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET
         name = excluded.name,
         arguments_json = excluded.arguments_json,
         url = excluded.url,
         secret = excluded.secret,
         start_cursor = excluded.start_cursor,
         refresh_before = excluded.refresh_before`,
      input.id,
      input.name,
      input.argumentsJson,
      input.url,
      input.secret,
      startCursor,
      createdAt,
      input.refreshBefore,
    );
    return { ...input, startCursor, createdAt };
  }

  /** Active webhook subscriptions for one event name. Expired ones are removed (and their ledger). */
  subscriptionsFor(caller: StateOwner, name: string, now = Date.now()): WebhookSubscription[] {
    this.checkOwner(caller);
    const sql = this.ctx.storage.sql;
    const expired = sql
      .exec<{ id: string }>("SELECT id FROM event_subscriptions WHERE refresh_before IS NOT NULL AND refresh_before <= ?", now)
      .toArray();
    for (const row of expired) {
      sql.exec("DELETE FROM event_deliveries WHERE subscription_id = ?", row.id);
      sql.exec("DELETE FROM event_subscriptions WHERE id = ?", row.id);
    }
    return sql
      .exec<{
        id: string;
        name: string;
        arguments_json: string;
        url: string;
        secret: string;
        start_cursor: string;
        created_at: number;
        refresh_before: number | null;
      }>("SELECT id, name, arguments_json, url, secret, start_cursor, created_at, refresh_before FROM event_subscriptions WHERE name = ? ORDER BY id", name)
      .toArray()
      .map((row) => ({
        id: row.id,
        name: row.name,
        argumentsJson: row.arguments_json,
        url: row.url,
        secret: row.secret,
        startCursor: row.start_cursor,
        createdAt: row.created_at,
        refreshBefore: row.refresh_before,
      }));
  }

  /** Removes one subscription (and its ledger). Says whether it existed. */
  removeWebhook(caller: StateOwner, id: string): boolean {
    this.checkOwner(caller);
    const sql = this.ctx.storage.sql;
    const existed = sql.exec("SELECT id FROM event_subscriptions WHERE id = ?", id).toArray().length > 0;
    sql.exec("DELETE FROM event_deliveries WHERE subscription_id = ?", id);
    sql.exec("DELETE FROM event_subscriptions WHERE id = ?", id);
    return existed;
  }

  /**
   * Reserves a webhook-id for (subscription, event). The first attempt creates
   * a random id; a retry reuses it, so a receiver can deduplicate. Once marked
   * delivered, later duplicate deliveries return "delivered" and are skipped.
   */
  beginDelivery(caller: StateOwner, subscriptionId: string, eventId: string): DeliveryStart {
    this.checkOwner(caller);
    const sql = this.ctx.storage.sql;
    const row = sql
      .exec<{ webhook_id: string; delivered_at: number | null; abandoned_at: number | null }>(
        "SELECT webhook_id, delivered_at, abandoned_at FROM event_deliveries WHERE subscription_id = ? AND event_id = ?",
        subscriptionId,
        eventId,
      )
      .toArray()[0];
    if (row) {
      if (row.delivered_at != null) return { state: "delivered" };
      if (row.abandoned_at != null) return { state: "abandoned" };
      return { state: "pending", webhookId: row.webhook_id };
    }
    const webhookId = `msg_${crypto.randomUUID().replaceAll("-", "")}`;
    sql.exec(
      "INSERT INTO event_deliveries (subscription_id, event_id, webhook_id, delivered_at, abandoned_at) VALUES (?, ?, ?, NULL, NULL)",
      subscriptionId,
      eventId,
      webhookId,
    );
    return { state: "pending", webhookId };
  }

  /**
   * Records an attempt's outcome. A retry leaves the row pending, so the next
   * attempt reuses the same webhook-id; delivered and abandoned are final.
   */
  finishDelivery(caller: StateOwner, subscriptionId: string, eventId: string, outcome: DeliveryOutcome, now = Date.now()): void {
    this.checkOwner(caller);
    if (outcome === "retry") return;
    const column = outcome === "delivered" ? "delivered_at" : "abandoned_at";
    this.ctx.storage.sql.exec(
      `UPDATE event_deliveries SET ${column} = ? WHERE subscription_id = ? AND event_id = ? AND delivered_at IS NULL AND abandoned_at IS NULL`,
      now,
      subscriptionId,
      eventId,
    );
  }

  // ---------- clean-up ----------

  /**
   * Runs when the alarm set by addToDraft comes due, even if no request has
   * reached this object for a day: Cloudflare wakes it, runs this, and lets it
   * sleep again. It runs at least once and is retried if it throws, so it is
   * written to be safe to run twice: it looks at the draft as it is now.
   */
  async alarm(): Promise<void> {
    const now = Date.now();
    const sql = this.ctx.storage.sql;
    // Old rate-limit rows are useless once they leave the window.
    sql.exec("DELETE FROM write_calls WHERE at <= ?", now - WRITE_WINDOW_MS);

    const row = this.draftRow();
    if (!row) return; // Cleared or submitted since the alarm was set.
    if (row.submitting_until != null && row.submitting_until > now) {
      // Being submitted right now: look again when that hold ends.
      await this.ctx.storage.setAlarm(row.submitting_until);
      return;
    }
    const expiresAt = row.updated_at + DRAFT_TTL_MS;
    if (expiresAt <= now) {
      this.deleteDraft();
      const owner = this.ctx.storage.sql.exec<{ org_id: string }>("SELECT org_id FROM owner WHERE id = 1").toArray()[0];
      log("draft_expired", { orgId: owner?.org_id });
    } else {
      // Changed since this alarm was set: wait for the new 24 hours.
      await this.ctx.storage.setAlarm(expiresAt);
    }
  }

  // ---------- the rate limit ----------

  /** A limit from the Worker's config, read here so no caller can choose its own. */
  private limitFrom(value: string, otherwise: number): number {
    const configured = Number(value);
    return Number.isInteger(configured) && configured > 0 ? configured : otherwise;
  }

  /**
   * Counts one MCP request of any kind (step 16). Returns 0 when it may go on,
   * or the seconds to wait. A window starts at the first request and lasts a
   * minute. Reads are frequent, so this keeps one row with a count, not one
   * row per call, and a refused request writes nothing.
   */
  takeCallSlot(caller: StateOwner, now = Date.now()): number {
    this.checkOwner(caller);
    const sql = this.ctx.storage.sql;
    const window = sql.exec<{ started_at: number; calls: number }>("SELECT started_at, calls FROM call_window WHERE id = 1").toArray()[0];
    if (!window || now >= window.started_at + WRITE_WINDOW_MS) {
      sql.exec("INSERT INTO call_window (id, started_at, calls) VALUES (1, ?, 1) ON CONFLICT (id) DO UPDATE SET started_at = excluded.started_at, calls = 1", now);
      return 0;
    }
    if (window.calls >= this.limitFrom(this.env.CALLS_PER_MINUTE, DEFAULT_CALLS_PER_MINUTE)) {
      return Math.max(1, Math.ceil((window.started_at + WRITE_WINDOW_MS - now) / 1000));
    }
    sql.exec("UPDATE call_window SET calls = calls + 1 WHERE id = 1");
    return 0;
  }

  /**
   * A sliding window: the write calls of the last 60 seconds, one row each.
   * Counts this call and says yes while fewer than the limit are in the
   * window; otherwise says no and when the oldest one leaves it. A refused
   * call is not counted, so retrying too early doesn't push the wait further.
   * Synchronous, so two calls at the same moment can't both take the last slot.
   */
  takeWriteSlot(caller: StateOwner, now = Date.now()): WriteSlot {
    this.checkOwner(caller);
    const sql = this.ctx.storage.sql;
    const limit = this.limitFrom(this.env.WRITE_CALLS_PER_MINUTE, DEFAULT_WRITE_CALLS_PER_MINUTE);
    sql.exec("DELETE FROM write_calls WHERE at <= ?", now - WRITE_WINDOW_MS);
    const { n, oldest } = sql.exec<{ n: number; oldest: number | null }>("SELECT count(*) AS n, min(at) AS oldest FROM write_calls").one();
    if (n >= limit) {
      const retryAtMs = (oldest ?? now) + WRITE_WINDOW_MS;
      return { ok: false, limit, retryAfterSeconds: Math.max(1, Math.ceil((retryAtMs - now) / 1000)), retryAt: new Date(retryAtMs).toISOString() };
    }
    sql.exec("INSERT INTO write_calls (at) VALUES (?)", now);
    return { ok: true, limit, remaining: limit - n - 1 };
  }
}

/** The owner to pass to every UserState method: ids only, from the verified context. */
export function ownerOf(ctx: TenantContext): StateOwner {
  return { orgId: ctx.orgId, userId: ctx.userId };
}

/**
 * The signed-in person's UserState object, named "org:<orgId>:user:<userId>"
 * by the tenant module. The same user id in two companies gives two names, so
 * two objects that never share state. It is this Worker's own Durable Object,
 * so it is reached through `exports` rather than an env binding.
 */
export function userStateFor(ctx: TenantContext) {
  return exports.UserState.getByName(tenantObjectName(ctx));
}

/**
 * Another member's UserState in the same company, only for background fan-out
 * (the event consumer). The company still comes from the verified context; the
 * member id comes from the company's own D1 membership list, never from input.
 */
export function userStateForMember(ctx: TenantContext, userId: string) {
  return exports.UserState.getByName(tenantObjectName({ ...ctx, userId }));
}
