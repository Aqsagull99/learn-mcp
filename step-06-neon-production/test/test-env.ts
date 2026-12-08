import { env } from "cloudflare:workers";

// Bindings that exist only in tests (see vitest.config.ts), so they aren't in Env.
const testEnv = env as typeof env & { TEST_OWNER_DATABASE_URL: string };

/** The test branch's owner role: for fixtures and role checks, never for tools. */
export const ownerUrl = testEnv.TEST_OWNER_DATABASE_URL;

/** The test branch's connector role, exactly what the Worker's tools use. */
export const connectorUrl = env.HYPERDRIVE.connectionString;
