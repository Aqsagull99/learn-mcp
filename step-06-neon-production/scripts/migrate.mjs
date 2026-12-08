// Usage:
//   npm run db:migrate                         dev branch: OWNER_DATABASE_URL from .secrets.db-dev
//   npm run db:migrate -- .secrets.db-prod     production branch (step-06)
//
// Migrations run as the owner role, on Neon's direct (non-pooler) host, as
// Neon recommends for schema changes. The Worker never runs them: its
// connector role can't change the schema.
//
// The connection string is read from a git-ignored file, never typed on the
// command line, so it doesn't end up in your shell history.

import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { migrate } from "./migrate-lib.mjs";

const envFile = process.argv[2] ?? ".secrets.db-dev";
if (!existsSync(envFile)) {
  console.error(`${envFile} not found. See .dev.vars.example for the files this step uses.`);
  process.exit(1);
}

const connectionString = parseEnv(readFileSync(envFile, "utf8")).OWNER_DATABASE_URL;
if (!connectionString || connectionString.includes("your-endpoint")) {
  console.error(`OWNER_DATABASE_URL is missing in ${envFile}. Copy the owner role's direct string from Connect in the Neon console.`);
  process.exit(1);
}

// Show where we are migrating, but never the password.
const url = new URL(connectionString);
console.log(`Migrating ${url.hostname}${url.pathname} as ${url.username} (from ${envFile})`);

try {
  await migrate({ connectionString, dir: "db/migrations" });
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
