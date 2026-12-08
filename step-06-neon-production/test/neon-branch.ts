// A Neon branch of its own for each test run. This file runs in Node (from
// vitest.config.ts and test/global-setup.ts), not inside the Workers runtime.
//
// Why: tests should run against real Postgres, because a mock can't catch a
// wrong SQL statement, and they must never touch your dev branch or the
// branch a grader is using. So each run:
//   1. creates a branch "test-run-<time>" from the project's default branch
//      (production, which has no tables), with an expiry of one hour,
//   2. runs every migration on it, which also proves they work on a fresh branch,
//   3. gives the connector role a password, and hands the tests two strings:
//      the connector one for the Worker's HYPERDRIVE binding, and the owner
//      one for fixtures that set up data, and
//   4. deletes it when the run ends (test/global-setup.ts).
// Old test-run branches left by a crashed run are deleted at the start.
//
// It needs .secrets.neon-test (git-ignored) with:
//   NEON_API_KEY=...       a Neon API key (Account settings > API keys)
//   NEON_PROJECT_ID=...    the project id (Settings in the Neon console)

import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import pg from "pg";
import { migrate } from "../scripts/migrate-lib.mjs";

const SECRETS_FILE = ".secrets.neon-test";
const API = "https://console.neon.tech/api/v2";
const PREFIX = "test-run-";

interface NeonSettings {
  apiKey: string;
  projectId: string;
}

function readSettings(): NeonSettings {
  if (!existsSync(SECRETS_FILE)) {
    throw new Error(
      `${SECRETS_FILE} is missing, so the tests have no database. Create it with NEON_API_KEY and NEON_PROJECT_ID (see test/neon-branch.ts).`,
    );
  }
  const values = parseEnv(readFileSync(SECRETS_FILE, "utf8"));
  if (!values.NEON_API_KEY || !values.NEON_PROJECT_ID) {
    throw new Error(`${SECRETS_FILE} needs both NEON_API_KEY and NEON_PROJECT_ID.`);
  }
  return { apiKey: values.NEON_API_KEY, projectId: values.NEON_PROJECT_ID };
}

async function neon<T>(settings: NeonSettings, method: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(`${API}/projects/${settings.projectId}${path}`, {
    method,
    headers: { authorization: `Bearer ${settings.apiKey}`, "content-type": "application/json", accept: "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`Neon API ${method} ${path} returned ${response.status}: ${text.slice(0, 300)}`);
  return (text ? JSON.parse(text) : {}) as T;
}

/** pg inside a Worker can't do channel binding, and verify-full is the strict TLS check. */
function forWorkers(uri: string): string {
  const url = new URL(uri);
  url.searchParams.delete("channel_binding");
  url.searchParams.set("sslmode", "verify-full");
  return url.toString();
}

/** A new compute can take a few seconds to accept connections. */
async function waitUntilReady(connectionString: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    const client = new pg.Client({ connectionString, connectionTimeoutMillis: 10_000 });
    client.on("error", () => {});
    try {
      await client.connect();
      await client.query("select 1");
      await client.end();
      return;
    } catch (error) {
      await client.end().catch(() => {});
      if (attempt >= 10) throw error;
      await new Promise((resolve) => setTimeout(resolve, 2_000));
    }
  }
}

/**
 * The owner role on the branch, and the connector role (created by migration
 * 0005) with a fresh random password, which the Worker uses as its Hyperdrive
 * connection in tests, exactly as in production.
 */
type TestDatabase = { branchId: string; ownerUrl: string; connectorUrl: string };

async function connectorOn(ownerUrl: string): Promise<string> {
  const password = randomBytes(24).toString("base64url");
  const client = new pg.Client({ connectionString: ownerUrl });
  client.on("error", () => {});
  await client.connect();
  try {
    await client.query(`alter role stockroom_connector with password ${client.escapeLiteral(password)}`);
  } finally {
    await client.end();
  }
  const url = new URL(ownerUrl);
  url.username = "stockroom_connector";
  url.password = password;
  return url.toString();
}

/**
 * A test-only role for the data matrix (test/data-matrix.test.ts), made on the
 * throwaway test branch and never in a migration. It may read and write every
 * company table, but has no BYPASSRLS, so row-level security is the only thing
 * between it and another company's rows: exactly what the matrix must test.
 * (Neon's owner role has BYPASSRLS, and the connector role may only insert
 * orders, so neither can probe every table.) The owner may SET ROLE to it.
 */
async function createMatrixProbe(ownerUrl: string): Promise<void> {
  const client = new pg.Client({ connectionString: ownerUrl });
  client.on("error", () => {});
  await client.connect();
  try {
    await client.query(`
      do $$ begin
        if not exists (select 1 from pg_roles where rolname = 'matrix_probe') then
          create role matrix_probe nologin nobypassrls;
        end if;
      end $$;
      grant usage on schema public, staging to matrix_probe;
      grant select, insert, update, delete on all tables in schema public, staging to matrix_probe;
      grant matrix_probe to current_user;`);
  } finally {
    await client.end();
  }
}

// Vitest may load this file more than once in one run (once per test pool),
// and each copy of the module has its own variables. globalThis is shared by
// all of them, so the branch is still created only once.
const shared = globalThis as typeof globalThis & { __learnMcpTestDatabase?: Promise<TestDatabase> };

/**
 * Creates (once per run) the test branch with every migration applied, and
 * returns its owner and connector connection strings. Set TEST_DATABASE_URL
 * (an owner string) yourself to skip the branch and use a database you made.
 */
export function testDatabase(): Promise<TestDatabase> {
  if (process.env.TEST_DATABASE_URL) {
    const ownerUrl = process.env.TEST_DATABASE_URL;
    shared.__learnMcpTestDatabase ??= (async () => {
      await migrate({ connectionString: ownerUrl, dir: "db/migrations", log: () => {} });
      await createMatrixProbe(ownerUrl);
      return { branchId: "", ownerUrl, connectorUrl: await connectorOn(ownerUrl) };
    })();
    return shared.__learnMcpTestDatabase;
  }
  shared.__learnMcpTestDatabase ??= (async () => {
    const settings = readSettings();
    await deleteOldTestBranches(settings);

    const name = `${PREFIX}${new Date().toISOString().replace(/[^0-9]/g, "").slice(0, 14)}`;
    const result = await neon<{ branch: { id: string }; connection_uris?: { connection_uri: string }[] }>(
      settings,
      "POST",
      "/branches",
      {
        // No parent: Neon branches from the project's default branch (production).
        branch: { name, expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString() },
        endpoints: [{ type: "read_write" }],
      },
    );
    const uri = result.connection_uris?.[0]?.connection_uri;
    if (!uri) throw new Error("Neon created the branch but returned no connection string.");

    // Remembered for test/global-setup.ts, which deletes the branch at the end.
    process.env.TEST_NEON_BRANCH_ID = result.branch.id;
    const ownerUrl = forWorkers(uri);
    await waitUntilReady(ownerUrl);
    const applied = await migrate({ connectionString: ownerUrl, dir: "db/migrations", log: () => {} });
    console.log(`Test database: Neon branch ${name}, ${applied.length} migration(s) applied.`);
    await createMatrixProbe(ownerUrl);
    return { branchId: result.branch.id, ownerUrl, connectorUrl: await connectorOn(ownerUrl) };
  })();
  return shared.__learnMcpTestDatabase;
}

export async function deleteTestBranch(branchId: string): Promise<void> {
  await neon(readSettings(), "DELETE", `/branches/${branchId}`);
}

/**
 * Deletes test branches left by a run that crashed before its teardown. Only
 * ones older than 15 minutes: a younger one may belong to a run that is still
 * going (in another terminal, say), and deleting it would break that run.
 */
async function deleteOldTestBranches(settings: NeonSettings): Promise<void> {
  const { branches } = await neon<{ branches: { id: string; name: string; created_at: string }[] }>(
    settings,
    "GET",
    "/branches",
  );
  const cutoff = Date.now() - 15 * 60 * 1000;
  const leftovers = branches.filter((b) => b.name.startsWith(PREFIX) && Date.parse(b.created_at) < cutoff);
  for (const branch of leftovers) {
    await neon(settings, "DELETE", `/branches/${branch.id}`).catch(() => {});
  }
}
