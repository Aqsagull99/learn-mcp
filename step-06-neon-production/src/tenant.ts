import type { Client } from "pg";
import { withClient } from "./db";
import type { Identity } from "./identity";

/**
 * The tenant module: the one place that knows which company a request acts
 * for, and the only code that opens a transaction or sets the company in
 * Postgres. Tools never call withClient() or run BEGIN themselves.
 *
 * Sales belong to the company, not to one person, so every member of a
 * company sees the same sales. Step 7 grows this file into the full tenant
 * module (tiers, dedicated databases).
 */

/** Who a tool acts for and where its data lives. Built from the verified token, never from tool input. */
export interface TenantContext {
  orgId: string;
  connectionString: string;
}

export function tenantOf(identity: Identity): { orgId: string } {
  return { orgId: identity.orgId };
}

export function tenantContext(identity: Identity, connectionString: string): TenantContext {
  return { ...tenantOf(identity), connectionString };
}

/**
 * Runs a tool's queries for one company, in one transaction:
 *
 *   BEGIN (READ ONLY for read tools)
 *   select set_config('app.tenant_id', $1, true)    the company, as a parameter
 *   ...the tool's queries...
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
export async function forTenant<T>(
  ctx: TenantContext,
  work: (client: Client) => Promise<T>,
  options: { readOnly?: boolean } = {},
): Promise<T> {
  // Fail closed in our code too: no company, no query.
  if (!ctx.orgId) throw new Error("forTenant needs a company.");

  return withClient(ctx.connectionString, async (client) => {
    await client.query(options.readOnly ? "begin read only" : "begin");
    try {
      await client.query("select set_config('app.tenant_id', $1, true)", [ctx.orgId]);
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
