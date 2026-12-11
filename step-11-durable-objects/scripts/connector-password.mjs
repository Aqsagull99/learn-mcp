// Sets a new random password for the connector role, and writes the
// connector's connection strings back into the same git-ignored file.
//
// Usage:
//   npm run db:connector-password                      dev branch (.secrets.db-dev), and .env for cf dev
//   npm run db:connector-password -- .secrets.db-prod  production branch (then update every Hyperdrive config, see NOTES.md)
//
// The file holds OWNER_DATABASE_URL (the shared database) and one
// OWNER_DATABASE_URL_<NAME> per dedicated database (scripts/tenant-databases.mjs).
// For each one it writes CONNECTOR_DATABASE_URL or CONNECTOR_DATABASE_URL_<NAME>.
//
// Roles and their passwords belong to a Neon branch, not to one database, so
// databases on the same branch share the new password, and the role gets it
// once per branch (host). Running it again rotates the password: the old one
// stops working at once, for every database on that branch.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import pg from "pg";
import { tenantDatabases } from "./tenant-databases.mjs";

const ROLE = "stockroom_connector";
const envFile = process.argv[2] ?? ".secrets.db-dev";

let databases;
try {
  databases = tenantDatabases(envFile);
} catch (error) {
  console.error(error.message);
  process.exit(1);
}

// 32 random bytes, well above Neon's 60-bit minimum, and URL-safe.
const password = randomBytes(32).toString("base64url");

/** Sets the password on one branch, after checking the role is safe to log in as. */
async function setPassword(ownerUrl) {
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
}

/** Replaces (or adds) one KEY=value line, leaving the rest of the file alone. */
function setLine(file, key, value) {
  const lines = existsSync(file) ? readFileSync(file, "utf8").split(/\r?\n/).filter((l) => !l.startsWith(`${key}=`)) : [];
  while (lines.length && lines.at(-1) === "") lines.pop();
  writeFileSync(file, [...lines, `${key}=${value}`, ""].join("\n"));
}

const doneHosts = new Set();
for (const db of databases) {
  const host = new URL(db.ownerUrl).hostname;
  if (!doneHosts.has(host)) {
    await setPassword(db.ownerUrl);
    doneHosts.add(host);
    console.log(`New password set for ${ROLE} on ${host}.`);
  }

  const connectorUrl = new URL(db.ownerUrl);
  connectorUrl.username = ROLE;
  connectorUrl.password = password;
  const suffix = db.suffix ? `_${db.suffix}` : "";
  setLine(envFile, `CONNECTOR_DATABASE_URL${suffix}`, connectorUrl.toString());
  console.log(`[${db.name}] CONNECTOR_DATABASE_URL${suffix} updated in ${envFile}.`);

  // cf dev reads each local Hyperdrive connection from .env, by binding name (cloudflare.config.ts).
  if (envFile === ".secrets.db-dev") {
    setLine(".env", `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE${suffix}`, connectorUrl.toString());
    console.log(`[${db.name}] .env updated for cf dev (HYPERDRIVE${suffix}).`);
  }
}
