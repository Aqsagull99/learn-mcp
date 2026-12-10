// Runs the same numbered migrations on every tenant database: the shared one
// and each enterprise company's dedicated one (TENANCY.md, section 3).
//
// Usage:
//   npm run db:migrate:all                         dev branch (.secrets.db-dev)
//   npm run db:migrate:all -- .secrets.db-prod     production branch (step-10)
//
// The databases are listed in the secrets file (see scripts/tenant-databases.mjs).
// It stops at the first database that fails, so you never get some tenants
// ahead of others without knowing, and prints the version each one is on.

import pg from "pg";
import { listMigrations, migrate } from "./migrate-lib.mjs";
import { describe, tenantDatabases } from "./tenant-databases.mjs";

const DIR = "db/migrations";
const envFile = process.argv[2] ?? ".secrets.db-dev";

/** The last migration recorded on one database. */
async function versionOf(connectionString) {
  const client = new pg.Client({ connectionString, connectionTimeoutMillis: 10_000 });
  client.on("error", () => {});
  await client.connect();
  try {
    const { rows } = await client.query("select max(name) as name from public.schema_migrations");
    return rows[0].name ?? "(none)";
  } finally {
    await client.end().catch(() => {});
  }
}

let databases;
try {
  databases = tenantDatabases(envFile);
} catch (error) {
  console.error(error.message);
  process.exit(1);
}

const latest = (await listMigrations(DIR)).at(-1);
console.log(`${databases.length} tenant database(s) in ${envFile}; latest migration ${latest}.`);

for (const db of databases) {
  console.log(`\n[${db.name}] ${describe(db.ownerUrl)}`);
  try {
    await migrate({ connectionString: db.ownerUrl, dir: DIR, log: (line) => console.log(`  ${line}`) });
    const version = await versionOf(db.ownerUrl);
    console.log(`  Now at ${version}.`);
    if (version !== latest) throw new Error(`expected ${latest}`);
  } catch (error) {
    console.error(`  Failed: ${error.message}`);
    console.error(`Stopped. Databases after ${db.name} were not migrated.`);
    process.exit(1);
  }
}
console.log("\nEvery tenant database is on the latest migration.");
