/** The parts of a verified access token this server reads. */
export interface TokenClaims {
  sub?: string;
  [claim: string]: unknown;
}

/** Who is calling, worked out on the server for every request. Tools only ever read this. */
export interface Identity {
  userId: string;
  orgId: string;
  role: "admin" | "member";
}

export class IdentityError extends Error {}

/**
 * Turns a verified access token into an Identity.
 *
 * The user and company come only from the signed token. The role is looked up
 * in D1 on every request, so removing or demoting someone takes effect on
 * their very next call, without waiting for their token to expire.
 */
export async function resolveIdentity(db: D1Database, claims: TokenClaims): Promise<Identity> {
  const userId = claims.sub;
  const orgId = typeof claims.org_id === "string" ? claims.org_id : undefined;
  if (!userId || !orgId) throw new IdentityError("This token is not tied to a user and a company. Connect again.");

  const row = await db
    .prepare('select "role" from "member" where "userId" = ? and "organizationId" = ?')
    .bind(userId, orgId)
    .first<{ role: string }>();
  if (!row) throw new IdentityError("You are no longer a member of this company.");

  // A user may hold several roles ("member,admin"). Admin wins if any of them is admin.
  const role = row.role.split(",").some((r) => r.trim() === "admin") ? "admin" : "member";
  return { userId, orgId, role };
}
