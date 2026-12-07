// Usage:
//   npm run db:migrate                       uses DATABASE_URL from .dev.vars (your dev branch)
//   npm run db:migrate -- .secrets.step-06   uses DATABASE_URL from another git-ignored file
//
// The connection string is read from a file, never typed on the command line,
// so it doesn't end up in your shell history.

import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { migrate } from "./migrate-lib.mjs";

const envFile = process.argv[2] ?? ".dev.vars";
if (!existsSync(envFile)) {
  console.error(`${envFile} not found. Copy .dev.vars.example to .dev.vars and add your DATABASE_URL.`);
  process.exit(1);
}

const connectionString = parseEnv(readFileSync(envFile, "utf8")).DATABASE_URL;
if (!connectionString || connectionString.includes("your-endpoint")) {
  console.error(`DATABASE_URL is missing in ${envFile}. Copy it from Connect in the Neon console.`);
  process.exit(1);
}

// Show where we are migrating, but never the password.
const url = new URL(connectionString);
console.log(`Migrating ${url.hostname}${url.pathname} (from ${envFile})`);

try {
  await migrate({ connectionString, dir: "db/migrations" });
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
