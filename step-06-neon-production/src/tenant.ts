import type { Identity } from "./identity";

/**
 * The company a request may read, taken from the verified identity.
 *
 * Every sales query is filtered by this orgId, passed as a query parameter
 * ($1). It comes only from the signed token (see src/identity.ts), never from
 * a tool argument, so a caller can't ask for another company's rows.
 *
 * Sales belong to the company, not to one person, so every member of a
 * company sees the same sales. Step 6 adds row-level security, so the
 * database itself enforces this too, and step 7 grows this file into the
 * full tenant module.
 */
export function tenantOf(identity: Identity): { orgId: string } {
  return { orgId: identity.orgId };
}
