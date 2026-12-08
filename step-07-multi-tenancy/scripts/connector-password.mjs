// Sets a new random password for the connector role on one Neon branch, and
// writes the connector's connection string back into the same git-ignored file.
//
// Usage:
//   npm run db:connector-password                      dev branch (.secrets.db-dev), and .env for wrangler dev
//   npm run db:connector-password -- .secrets.db-prod  production branch (then update Hyperdrive, see NOTES.md)
//
// The file must hold OWNER_DATABASE_URL (the owner role, direct host). Roles
// and their passwords belong to a branch, so each branch needs its own run.
// Running it again rotates the password: the old one stops working at once.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { parseEnv } from "node:util";
import pg from "pg";

const ROLE = "stockroom_connector";
const envFile = process.argv[2] ?? ".secrets.db-dev";
if (!existsSync(envFile)) {
  console.error(`${envFile} not found. See .dev.vars.example for the files this step uses.`);
  process.exit(1);
}
const ownerUrl = parseEnv(readFileSync(envFile, "utf8")).OWNER_DATABASE_URL;
if (!ownerUrl) {
  console.error(`OWNER_DATABASE_URL is missing in ${envFile}.`);
  process.exit(1);
}

// 32 random bytes, well above Neon's 60-bit minimum, and URL-safe.
const password = randomBytes(32).toString("base64url");

const client = new pg.Client({ connectionString: ownerUrl });
client.on("error", () => {});
await client.connect();
try {
  const { rows } = await client.query("select rolbypassrls from pg_roles where rolname = $1", [ROLE]);
  if (rows.length === 0) throw new Error(`Role ${ROLE} doesn't exist yet. Run the migrations first.`);
  if (rows[0].rolbypassrls) throw new Error(`Role ${ROLE} has BYPASSRLS. Refusing to give it a password.`);
  // ALTER ROLE can't take $1 parameters, so the value is quoted by pg itself.
  await client.query(`alter role ${ROLE} with password ${client.escapeLiteral(password)}`);
} finally {
  await client.end();
}

const connectorUrl = new URL(ownerUrl);
connectorUrl.username = ROLE;
connectorUrl.password = password;

/** Replaces (or adds) one KEY=value line, leaving the rest of the file alone. */
function setLine(file, key, value) {
  const lines = existsSync(file) ? readFileSync(file, "utf8").split(/\r?\n/).filter((l) => !l.startsWith(`${key}=`)) : [];
  while (lines.length && lines.at(-1) === "") lines.pop();
  writeFileSync(file, [...lines, `${key}=${value}`, ""].join("\n"));
}

setLine(envFile, "CONNECTOR_DATABASE_URL", connectorUrl.toString());
console.log(`New password set for ${ROLE} on ${connectorUrl.hostname}; CONNECTOR_DATABASE_URL updated in ${envFile}.`);

// wrangler dev reads the local Hyperdrive connection from this variable in .env.
if (envFile === ".secrets.db-dev") {
  setLine(".env", "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE", connectorUrl.toString());
  console.log("Updated .env for wrangler dev.");
}
