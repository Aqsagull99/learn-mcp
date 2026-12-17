import { env } from "cloudflare:workers";
import type { Client } from "pg";
import { inTenantTransaction } from "../src/tenant";

// Bindings that exist only in tests (see vitest.config.ts), so they aren't in Env.
const testEnv = env as typeof env & { TEST_OWNER_DATABASE_URL: string; TEST_DEDICATED_OWNER_DATABASE_URL: string };

/** The test branch's owner role: for fixtures and role checks, never for tools. */
export const ownerUrl = testEnv.TEST_OWNER_DATABASE_URL;

/** The owner role on the enterprise test company's own database (HYPERDRIVE_ACME). */
export const dedicatedOwnerUrl = testEnv.TEST_DEDICATED_OWNER_DATABASE_URL;

/** The test branch's connector role, exactly what the Worker's tools use. */
export const connectorUrl = env.HYPERDRIVE.connectionString;

/**
 * Runs work as the owner role for one company, the same way the tools do
 * (inTenantTransaction: a transaction with app.tenant_id set). Fixtures and checks use
 * it, so they follow the row-level security rules even though Neon's owner
 * role could skip them.
 */
export const asOwnerFor = <T>(orgId: string, work: (client: Client) => Promise<T>) =>
  inTenantTransaction(orgId, ownerUrl, work);

/** The same, on the enterprise test company's own database. */
export const asDedicatedOwnerFor = <T>(orgId: string, work: (client: Client) => Promise<T>) =>
  inTenantTransaction(orgId, dedicatedOwnerUrl, work);
