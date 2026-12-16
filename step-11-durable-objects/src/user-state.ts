import { DurableObject, exports } from "cloudflare:workers";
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

  /** Who this object belongs to, checked against the caller. The draft and rate-limit methods come next. */
  owner(caller: StateOwner): StateOwner {
    return this.checkOwner(caller);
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
