import { env } from "cloudflare:workers";
import type { Client } from "pg";
import { z } from "zod";
import { withClient } from "./db";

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
      `select m."role" as role, t."tier" as tier
       from "member" m left join "tenants" t on t."org_id" = m."organizationId"
       where m."userId" = ? and m."organizationId" = ?`,
    )
    .bind(userId, orgId)
    .first<{ role: string; tier: string | null }>();
  if (!row) throw new TenantError("You are no longer a member of this company.", 403);

  // A user may hold several roles ("member,admin"). Admin wins if any of them is admin.
  const role: Role = row.role.split(",").some((r) => r.trim() === "admin") ? "admin" : "member";
  // No tenants row means the shared tier.
  const tier: Tier = row.tier === "enterprise" ? "enterprise" : "shared";
  return Object.freeze({ orgId, userId, role, tier, requestId });
}

/**
 * The database a company's data lives in. Shared-tier companies use the shared
 * Hyperdrive config, with row-level security. The router for enterprise
 * companies (their own Hyperdrive binding) comes in step 7, instruction 4;
 * until then an enterprise company is refused rather than sent to the shared
 * database by mistake.
 */
function connectionFor(ctx: TenantContext): string {
  if (ctx.tier === "shared") return env.HYPERDRIVE.connectionString;
  throw new Error("Dedicated databases are not connected yet.");
}

/**
 * Runs a tool's queries for the caller's company, in one transaction, on the
 * company's own database. Tools call this; they never see a connection string.
 */
export function forTenant<T>(
  ctx: TenantContext,
  work: (client: Client) => Promise<T>,
  options: { readOnly?: boolean } = {},
): Promise<T> {
  return inTenantTransaction(ctx.orgId, connectionFor(ctx), work, options);
}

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

  return withClient(connectionString, async (client) => {
    await client.query(options.readOnly ? "begin read only" : "begin");
    try {
      await client.query("select set_config('app.tenant_id', $1, true)", [orgId]);
      const result = await work(client);
      await client.query("commit");
      return result;
    } catch (error) {
      // If the connection itself broke, Postgres rolls back on its own; only log a failed ROLLBACK.
      await client.query("rollback").catch((rollbackError: Error) => {
        console.error(JSON.stringify({ event: "db_rollback_error", code: (rollbackError as Error & { code?: string }).code }));
      });
      throw error;
    }
  });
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
