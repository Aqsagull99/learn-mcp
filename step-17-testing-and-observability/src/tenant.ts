import { log } from "./log";
import { env } from "cloudflare:workers";
import type { Client } from "pg";
import { z } from "zod";
import { withClient } from "./db";
import { traced } from "./trace";

/**
 * The tenant module: the one place that knows which company a request acts
 * for (TENANCY.md). It
 *   - resolves one TenantContext per request from the verified token plus one
 *     D1 query (membership, current role, tier),
 *   - is the only code that opens a transaction or sets the company in Postgres,
 *   - builds every name that must carry the company: KV keys, Durable Object
 *     names and the envelope for background work.
 * Tools receive a TenantContext and nothing else about who is calling. No
 * tool, resource or prompt takes a company or user id as input.
 */

/** Shared tables with row-level security, or a dedicated Neon database (TENANCY.md, section 3). */
export type Tier = "shared" | "enterprise";
export type Role = "admin" | "member";

/** Who a request acts for. Built once per request, frozen, and passed to every handler. */
export interface TenantContext {
  /** The company, from the signed token. Decides which company's data a call may touch. */
  readonly orgId: string;
  /** The person, from the signed token. */
  readonly userId: string;
  /** Read from the membership table on this request. Decides what the call may do there. */
  readonly role: Role;
  /** Where the company's data lives. */
  readonly tier: Tier;
  /** One id per request, for logs and for background work started by this request. */
  readonly requestId: string;
}

/** The parts of a verified access token this server reads. */
export interface TokenClaims {
  sub?: string;
  [claim: string]: unknown;
}

/** A refused request: 401 when the token doesn't say who and which company, 403 when the person may not act there. */
export class TenantError extends Error {
  constructor(
    message: string,
    readonly status: 401 | 403,
  ) {
    super(message);
  }
}

/**
 * Turns a verified access token into a TenantContext.
 *
 * The user and company come only from the signed token: the user picks the
 * company when they connect, and a token speaks for that one company for its
 * whole life. Membership and role are read from D1 on every request, so a
 * removed member or a demoted admin loses access on their very next call,
 * without waiting for the token to expire (book lesson 18.14).
 */
export async function resolveTenant(db: D1Database, claims: TokenClaims, requestId: string): Promise<TenantContext> {
  const userId = typeof claims.sub === "string" && claims.sub ? claims.sub : undefined;
  const orgId = typeof claims.org_id === "string" && claims.org_id ? claims.org_id : undefined;
  if (!userId || !orgId) throw new TenantError("This token is not tied to a user and a company. Connect again.", 401);

  // One query: is this person still in this company, with which role, and on which tier?
  const row = await db
    .prepare(
      `select m."role" as role, t."tier" as tier, t."database_binding" as binding
       from "member" m left join "tenants" t on t."org_id" = m."organizationId"
       where m."userId" = ? and m."organizationId" = ?`,
    )
    .bind(userId, orgId)
    .first<{ role: string; tier: string | null; binding: string | null }>();
  if (!row) throw new TenantError("You are no longer a member of this company.", 403);

  // A user may hold several roles ("member,admin"). Admin wins if any of them is admin.
  const role: Role = row.role.split(",").some((r) => r.trim() === "admin") ? "admin" : "member";
  // No tenants row means the shared tier.
  const tier: Tier = row.tier === "enterprise" ? "enterprise" : "shared";
  const ctx: TenantContext = Object.freeze({ orgId, userId, role, tier, requestId });
  // The binding stays inside this module: tools get the context, never where its data lives.
  if (tier === "enterprise") dedicatedBinding.set(ctx, row.binding ?? "");
  return ctx;
}

// ---------------------------------------------------------------------------
// The tenant router: the one place that turns a tenant context into a
// database connection (TENANCY.md, section 3).

/**
 * Where each enterprise context's data lives, by the Hyperdrive binding name
 * from the tenants table. A WeakMap keyed by the context itself, so the name
 * lives only as long as the request, and no tool can read it or change it.
 */
const dedicatedBinding = new WeakMap<TenantContext, string>();

/** A dedicated database's binding must look like HYPERDRIVE_ACME. Never the shared one, never anything else on env. */
const DEDICATED_BINDING = /^HYPERDRIVE_[A-Z0-9_]+$/;

/** For tests only: a context that routes to a given dedicated binding, as resolveTenant() would. */
export function withDedicatedDatabase(ctx: TenantContext, binding: string): TenantContext {
  if (ctx.tier !== "enterprise") throw new Error("Only an enterprise company has a dedicated database.");
  dedicatedBinding.set(ctx, binding);
  return ctx;
}

/**
 * The connection string for a company's own database.
 *
 * Shared tier: the shared Hyperdrive config, where row-level security keeps
 * the companies apart. Enterprise tier: the company's own Hyperdrive config,
 * pointing at its own Neon database (with the same migrations and policies).
 *
 * It fails closed: an enterprise company whose binding is missing, malformed
 * or not configured on this Worker gets an error, never the shared database.
 */
export function databaseFor(ctx: TenantContext): string {
  if (ctx.tier === "shared") return env.HYPERDRIVE.connectionString;

  const name = dedicatedBinding.get(ctx);
  if (!name || !DEDICATED_BINDING.test(name)) {
    throw new Error(`Company ${ctx.orgId} is on the enterprise tier but has no valid database binding.`);
  }
  // `env` has no index signature for binding names that come from the database.
  const binding = (env as unknown as Record<string, unknown>)[name] as Hyperdrive | undefined;
  if (!binding || typeof binding.connectionString !== "string") {
    throw new Error(`The database binding ${name} for company ${ctx.orgId} is not configured on this Worker.`);
  }
  return binding.connectionString;
}

/**
 * Runs a tool's queries for the caller's company, in one transaction, on the
 * company's own database (shared or dedicated: the tools can't tell). Tools
 * call this; they never see a connection string or a tier.
 */
export function forTenant<T>(
  ctx: TenantContext,
  work: (client: Client) => Promise<T>,
  options: { readOnly?: boolean } = {},
): Promise<T> {
  if (!ctx.userId.startsWith(SERVICE_PREFIX)) return inTenantTransaction(ctx.orgId, databaseFor(ctx), work, options);

  // A service may run only the queries it was made for. One made any other way has none, so it can do nothing.
  const allowed = serviceQueries.get(ctx) ?? new Set<string>();
  return inTenantTransaction(
    ctx.orgId,
    databaseFor(ctx),
    (client) => {
      const query = (sql: unknown, values?: unknown[]) => {
        if (typeof sql !== "string" || !allowed.has(sql)) throw new Error(`${ctx.userId} may not run this query.`);
        return client.query(sql, values);
      };
      // Only query() is offered. The cast is for TypeScript: the work is written for a whole client.
      return work({ query } as unknown as Client);
    },
    options,
  );
}

/** Scheduled work with no person behind it signs in as "service:<name>". A person's id never has a colon. */
const SERVICE_PREFIX = "service:";
/** The exact queries each service context may run. */
const serviceQueries = new WeakMap<TenantContext, ReadonlySet<string>>();

/**
 * The transaction itself, for a known company and connection. Only forTenant()
 * and test fixtures (which act as the owner role) call it:
 *
 *   BEGIN (READ ONLY for read tools)
 *   select set_config('app.tenant_id', $1, true)    the company, as a parameter
 *   ...the work...
 *   COMMIT     (or ROLLBACK if anything threw: a write is all or nothing)
 *
 * The row-level security policies (migration 0007) compare every row's org_id
 * with app.tenant_id, so even a query that forgot its own "org_id = $1" filter
 * sees only this company's rows, and can write only this company's rows.
 *
 * The third argument of set_config, true, makes the setting local to this
 * transaction. Hyperdrive pools connections by transaction, so the next request
 * on this connection starts with no company at all, and sees nothing until it
 * sets its own (book lesson 19.9). A plain SET would stay on the connection.
 */
export async function inTenantTransaction<T>(
  orgId: string,
  connectionString: string,
  work: (client: Client) => Promise<T>,
  options: { readOnly?: boolean } = {},
): Promise<T> {
  // Fail closed in our code too: no company, no query.
  if (!orgId) throw new Error("A tenant transaction needs a company.");

  const attributes = { "db.system.name": "postgresql", "app.org_id": orgId, "db.read_only": options.readOnly ?? false };
  return traced("db.transaction", attributes, () => withClient(connectionString, async (client) => {
    await client.query(options.readOnly ? "begin read only" : "begin");
    try {
      await client.query("select set_config('app.tenant_id', $1, true)", [orgId]);
      const result = await work(client);
      await client.query("commit");
      return result;
    } catch (error) {
      // If the connection itself broke, Postgres rolls back on its own; only log a failed ROLLBACK.
      await client.query("rollback").catch((rollbackError: Error) => {
        log("db_rollback_error", { code: (rollbackError as Error & { code?: string }).code }, "error");
      });
      throw error;
    }
  }));
}

// ---------------------------------------------------------------------------
// Names that carry the company. Every KV key, Durable Object name and
// background message is built here, from the verified context, never from
// tool input, so two companies can never share an entry (book lesson 18.12).

/** One part of a name: no empty parts and no ":", so a part can't pretend to be another level of the key. */
function checkPart(part: string, what: string): string {
  if (typeof part !== "string" || part.length === 0) throw new Error(`${what} must be a non-empty string.`);
  if (part.includes(":")) throw new Error(`${what} must not contain ':'.`);
  return part;
}

// Workers KV refuses keys longer than 512 bytes.
const MAX_KV_KEY_BYTES = 512;

/**
 * A Workers KV key for this company: tenantKey(ctx, "settings") is
 * "org:<orgId>:settings". Every KV read and write uses it.
 */
export function tenantKey(ctx: TenantContext, ...parts: string[]): string {
  if (parts.length === 0) throw new Error("tenantKey needs at least one part after the company.");
  const key = ["org", checkPart(ctx.orgId, "orgId"), ...parts.map((p, i) => checkPart(p, `part ${i + 1}`))].join(":");
  if (new TextEncoder().encode(key).length > MAX_KV_KEY_BYTES) throw new Error("The KV key is longer than 512 bytes.");
  return key;
}

/**
 * The name of a Durable Object: "org:<orgId>:user:<userId>" for one person's
 * state (drafts, rate limits), or "org:<orgId>" for company-wide state.
 */
export function tenantObjectName(ctx: TenantContext, scope: "user" | "company" = "user"): string {
  const company = `org:${checkPart(ctx.orgId, "orgId")}`;
  return scope === "company" ? company : `${company}:user:${checkPart(ctx.userId, "userId")}`;
}

/**
 * What every queue message, Workflow run, task and event carries, so the code
 * that handles it later knows whose work it is. The handler re-checks the
 * user's membership and role before each consequential action, because they
 * may have been removed or demoted since (AGENTS.md, "Authority at run time").
 */
export const tenantEnvelopeSchema = z
  .object({
    orgId: z.string().min(1).max(200),
    userId: z.string().min(1).max(200),
    requestId: z.string().min(1).max(200),
  })
  .strict();
export type TenantEnvelope = z.infer<typeof tenantEnvelopeSchema>;

/** The envelope for background work started by this request. Holds ids only: no role, no tier, no data. */
export function envelopeOf(ctx: TenantContext): TenantEnvelope {
  return { orgId: ctx.orgId, userId: ctx.userId, requestId: ctx.requestId };
}

/** Background work's view of the person it acts for, read now, not when the work began. */
export interface BackgroundTenant {
  /**
   * The context to route the work's database calls (shared or dedicated, by the
   * company's tier now). Its role is the person's current role, or "member" if
   * they are no longer in the company: use `authority` to decide what it may do.
   */
  ctx: TenantContext;
  /** Whether the person is still in the company, and with which role (null if not). */
  authority: { member: boolean; role: Role | null };
}

/**
 * Turns a message's envelope back into a tenant context, for a queue consumer
 * (and later Workflows and tasks). Like resolveTenant(), it reads the person's
 * membership, role and the company's tier from D1 now, because the user may
 * have been removed or demoted since the work began (AGENTS.md, "Authority at
 * run time"). Unlike resolveTenant(), it doesn't refuse a removed person: the
 * consumer still needs the company's database to record that the work was
 * refused. The caller checks `authority` before any consequential write.
 */
export async function resolveBackgroundTenant(db: D1Database, envelope: TenantEnvelope): Promise<BackgroundTenant> {
  const { orgId, userId, requestId } = tenantEnvelopeSchema.parse(envelope);
  const row = await db
    .prepare(
      `select (select m."role" from "member" m where m."userId" = ? and m."organizationId" = ?) as role,
              (select t."tier" from "tenants" t where t."org_id" = ?) as tier,
              (select t."database_binding" from "tenants" t where t."org_id" = ?) as binding`,
    )
    .bind(userId, orgId, orgId, orgId)
    .first<{ role: string | null; tier: string | null; binding: string | null }>();

  const member = typeof row?.role === "string";
  const role: Role | null = member ? (row!.role!.split(",").some((r) => r.trim() === "admin") ? "admin" : "member") : null;
  const tier: Tier = row?.tier === "enterprise" ? "enterprise" : "shared";
  const ctx: TenantContext = Object.freeze({ orgId, userId, role: role ?? "member", tier, requestId });
  if (tier === "enterprise") dedicatedBinding.set(ctx, row?.binding ?? "");
  return { ctx, authority: { member, role } };
}

/**
 * A context for scheduled work that has no person behind it (the event outbox
 * sweep), under its own identity and with the least scope it needs: forTenant()
 * runs only the queries listed here for it, so it can't read or write orders,
 * though its database role could. It still opens only that company's database, with row-level security
 * set to that company; its service userId is never used as the author of an
 * event (the outbox row keeps the original user's envelope).
 */
export async function resolveServiceTenant(db: D1Database, orgId: string, requestId: string, queries: readonly string[]): Promise<TenantContext> {
  const row = await db
    .prepare(`select "tier" as tier, "database_binding" as binding from "tenants" where "org_id" = ?`)
    .bind(orgId)
    .first<{ tier: string | null; binding: string | null }>();
  const tier: Tier = row?.tier === "enterprise" ? "enterprise" : "shared";
  const ctx: TenantContext = Object.freeze({ orgId, userId: `${SERVICE_PREFIX}events`, role: "member", tier, requestId });
  serviceQueries.set(ctx, new Set(queries));
  if (tier === "enterprise") dedicatedBinding.set(ctx, row?.binding ?? "");
  return ctx;
}
